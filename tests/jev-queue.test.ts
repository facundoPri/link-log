// FAC-193: lens, auto-tag and query jobs run from the Jev queue's consumer, with no Workflow and no lease. The
// queue's max_batch_size × max_concurrency caps simultaneous Jev calls, delivery is at-least-once, and the
// `jev_call` claim keeps every job to one call and one usage row.
import { afterEach, expect, spyOn, test } from "bun:test";
import { dispatch, fakes, jevConsumer, resetClock, setup, tick } from "./worker-harness";
import { runCron } from "./support/env";
import { GIVE_UP_MS, recover } from "../worker/jobs";
import { ABANDONED_MS } from "../worker/jev-queue";
import { JEV_FAILURE_MESSAGES } from "../src/failures";
import type { OpenFailures } from "../src/types";

afterEach(resetClock);
const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

type S = Awaited<ReturnType<typeof setup>>;
// TypeSafe behind a scripted fetch that answers after `ms` and tracks how many calls are in flight at once.
function provider(ms = 2, during?: () => void) {
  const calls = { n: 0, inFlight: 0, peak: 0 };
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls.n++;
    calls.peak = Math.max(calls.peak, ++calls.inFlight);
    during?.();
    await Bun.sleep(ms);
    calls.inFlight--;
    const questions = JSON.parse(String(init?.body)).questions as Record<string, unknown>;
    return Response.json({
      model: "jev-test",
      answers: Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul", noul: 0.9 }])),
      usage: { input_tokens: 100, output_tokens: 5 },
    });
  }) as typeof fetch;
  return calls;
}
async function ready(n: number) {
  const s = await setup();
  const res = await s.api("/import", "POST", { urls: Array.from({ length: n }, (_, i) => `https://jq.example/${i}`) });
  const ids = (res.data.links as { id: string }[]).map((l) => l.id);
  await s.runQueued();
  await s.api("/tags", "POST", { name: "topic" });
  Object.assign(s.env as any, { JEV_PROVIDER: "typesafe", TYPESAFE_API_KEY: "test-only" });
  return { s, ids };
}
const lensOf = async (s: S) =>
  (await s.api("/lenses", "POST", { name: "Useful", type: "noul", question: "Is it useful?", threshold: 0.8 })).data.lenses[0] as { id: string };
const statuses = (s: S, batch: string) =>
  (s.db.query("SELECT status FROM jobs WHERE batch_id=?").all(batch) as { status: string }[]).map((j) => j.status);
const usage = (s: S, batch?: string) =>
  (s.db.query(`SELECT count(*) n FROM usage_events WHERE service='jev'${batch ? " AND batch_id=?" : ""}`).get(...(batch ? [batch] : [])) as { n: number }).n;
// Links with more than one job running at this moment.
const doubled = (s: S) => s.db.query("SELECT link_id FROM jobs WHERE status='running' GROUP BY link_id HAVING count(*)>1").all();

test("a large batch completes with every result, within the queue's ceiling on simultaneous Jev calls", async () => {
  const { s, ids } = await ready(100);
  const ceiling = jevConsumer.max_batch_size * jevConsumer.max_concurrency;
  const lens = await lensOf(s);
  const overlaps: unknown[] = [];
  const calls = provider(2, () => overlaps.push(...doubled(s)));
  s.steps.splice(0);
  const tag = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  // A lens over the same links waits behind the auto-tag on each link.
  const ask = (await s.api("/batches", "POST", { kind: "lens", ids, lensId: lens.id })).data.batchId as string;
  expect(s.sent).toEqual([]);
  await s.runQueued();
  expect(statuses(s, tag)).toEqual(Array(100).fill("done"));
  expect(statuses(s, ask)).toEqual(Array(100).fill("done"));
  expect(s.db.query("SELECT count(*) n FROM tag_evaluations").get()).toEqual({ n: 100 });
  expect(s.db.query("SELECT count(*) n FROM lens_results").get()).toEqual({ n: 100 });
  // Messages run in parallel within an invocation and across invocations: the whole ceiling is used, never more.
  expect(calls.peak).toBe(ceiling);
  expect(overlaps).toEqual([]);
  // Usage per batch matches the Jev calls made.
  expect(calls.n).toBe(200);
  expect([usage(s, tag), usage(s, ask)]).toEqual([100, 100]);
  // No Workflow step and no lease for any of them.
  expect(s.steps).toEqual([]);
  expect(s.db.query("SELECT count(*) n FROM provider_leases").get()).toEqual({ n: 0 });
});

test("a redelivered message never sends a second call or writes a second usage row", async () => {
  const { s, ids } = await ready(2);
  const calls = provider(5);
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  const [first, second] = s.jevSent.splice(0);
  // The same message delivered twice at once (in two invocations), then again after its job settled.
  await Promise.all([s.deliver([first!]), s.deliver([{ ...first!, attempts: 2 }])]);
  await s.deliver([{ ...first!, attempts: 3 }]);
  // A resent copy of the other job's message, in the same invocation as the original.
  await s.deliver([second!, { ...second!, id: "resent" }]);
  expect(statuses(s, batch)).toEqual(["done", "done"]);
  expect(calls.n).toBe(2);
  expect(usage(s, batch)).toBe(2);
  expect(s.db.query("SELECT count(*) n FROM tag_evaluations").get()).toEqual({ n: 2 });
});

test("a batch cancelled before its jobs start makes no call; the queued messages are skipped", async () => {
  const { s, ids } = await ready(3);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  expect(s.jevSent).toHaveLength(3);
  expect((await s.api(`/batches/${batch}`, "DELETE")).data.cancelled).toBe(3);
  await s.runQueued();
  expect(calls.n).toBe(0);
  expect(usage(s)).toBe(0);
  expect(s.deliveries.map((d) => d.outcome)).toEqual(["ack", "ack", "ack"]);
  expect(statuses(s, batch)).toEqual(["failed", "failed", "failed"]);
});

test("periodic recovery resends lost Jev jobs to the Jev queue", async () => {
  const { s, ids } = await ready(2);
  const calls = provider();
  const send = s.env.JEV_JOBS.sendBatch;
  (s.env.JEV_JOBS as any).sendBatch = async () => { throw new Error("Queue send failed"); };
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  expect(statuses(s, batch)).toEqual(["queued", "queued"]);
  expect(s.jevSent).toEqual([]);
  (s.env.JEV_JOBS as any).sendBatch = send;
  await recover(s.env);
  expect(s.sent).toEqual([]);
  expect(s.jevSent).toHaveLength(2);
  await s.runQueued();
  expect(statuses(s, batch)).toEqual(["done", "done"]);
  expect(calls.n).toBe(2);
});

test("recovery skips and logs a job whose batch kind is unknown, and still resends the rest", async () => {
  const { s, ids } = await ready(2);
  provider();
  const send = s.env.JEV_JOBS.sendBatch;
  (s.env.JEV_JOBS as any).sendBatch = async () => { throw new Error("Queue send failed"); };
  const good = (await s.api("/batches", "POST", { kind: "autotag", ids: [ids[0]] })).data.batchId as string;
  const bad = (await s.api("/batches", "POST", { kind: "autotag", ids: [ids[1]] })).data.batchId as string;
  (s.env.JEV_JOBS as any).sendBatch = send;
  // A batch written by a newer (or rolled-back) deploy with a kind this code does not know.
  s.db.query("UPDATE batches SET kind='retired-kind' WHERE id=?").run(bad);
  const badJob = (s.db.query("SELECT id FROM jobs WHERE batch_id=?").get(bad) as { id: string }).id;
  const lines: Record<string, unknown>[] = [];
  const spy = spyOn(console, "error").mockImplementation((line: unknown) => {
    try { lines.push(JSON.parse(String(line))); } catch { /* not a structured event */ }
  });
  try {
    await recover(s.env);
  } finally {
    spy.mockRestore();
  }
  expect(lines.filter((e) => e.event === "recover_unknown_kind")).toEqual([{ event: "recover_unknown_kind", job_id: badJob, kind: "retired-kind" }]);
  expect(s.jevSent).toHaveLength(1);
  await s.runQueued();
  expect(statuses(s, good)).toEqual(["done"]);
});

test("a full recovery window of jobs with an unknown kind never keeps a known job from being resent", async () => {
  const { s, ids } = await ready(100);
  await s.api("/import", "POST", { urls: ["https://jq.example/extra"] });
  ids.push((s.db.query("SELECT id FROM links WHERE url=?").get("https://jq.example/extra") as { id: string }).id);
  await s.runQueued();
  provider();
  const send = s.env.JEV_JOBS.sendBatch;
  (s.env.JEV_JOBS as any).sendBatch = async () => { throw new Error("Queue send failed"); };
  const good = (await s.api("/batches", "POST", { kind: "autotag", ids: [ids[100]] })).data.batchId as string;
  const bad = (await s.api("/batches", "POST", { kind: "autotag", ids: ids.slice(0, 100) })).data.batchId as string;
  (s.env.JEV_JOBS as any).sendBatch = send;
  // Left by another deploy: the 100 oldest open jobs belong to a kind this code does not know.
  s.db.query("UPDATE batches SET kind='retired-kind' WHERE id=?").run(bad);
  s.db.query("UPDATE jobs SET status='queued',created_at='2000-01-01T00:00:00.000Z' WHERE batch_id=?").run(bad);
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    await recover(s.env);
  } finally {
    spy.mockRestore();
  }
  expect(s.jevSent).toHaveLength(1);
  await s.runQueued();
  expect(statuses(s, good)).toEqual(["done"]);
});

test("a failure after the settlement commits is logged as such, not as a failed settlement; recovery starts the next job", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const lens = await lensOf(s);
  const tag = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  const ask = (await s.api("/batches", "POST", { kind: "lens", ids, lensId: lens.id })).data.batchId as string;
  // Reading the link's next queued job, after the auto-tag's settlement committed, fails once.
  const prepare = s.env.DB.prepare;
  let broken = true;
  (s.env.DB as any).prepare = (sql: string) => {
    if (broken && sql.startsWith("SELECT j.id,b.kind FROM jobs j")) {
      broken = false;
      throw new Error("D1_ERROR: read failed for https://private.example.test/?token=s3cr3t-synthetic");
    }
    return prepare(sql);
  };
  const lines: Record<string, unknown>[] = [];
  const spy = spyOn(console, "error").mockImplementation((line: unknown) => {
    try { lines.push(JSON.parse(String(line))); } catch { /* not a structured event */ }
  });
  try {
    await s.drainJev();
  } finally {
    spy.mockRestore();
    (s.env.DB as any).prepare = prepare;
  }
  expect(statuses(s, tag)).toEqual(["done"]);
  expect(statuses(s, ask)).toEqual(["queued"]);
  const job = (s.db.query("SELECT id FROM jobs WHERE batch_id=?").get(tag) as { id: string }).id;
  expect(lines.map((e) => e.event)).toEqual(["jev_start_next_failed"]);
  // The line says what failed, never what the error quotes.
  expect(lines[0]).toEqual({ event: "jev_start_next_failed", job_id: job, detail: "Error: D1_ERROR" });
  await recover(s.env);
  await s.runQueued();
  expect(statuses(s, ask)).toEqual(["done"]);
  expect(calls.n).toBe(2);
});

test("a lens on a link still being extracted waits for the extraction, then runs from the Jev queue", async () => {
  const s = await setup();
  Object.assign(s.env as any, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" });
  const lens = await lensOf(s);
  const id = (await s.api("/links", "POST", { url: "https://jq.example/extracting" })).data.id as string;
  const ask = (await s.api("/batches", "POST", { kind: "lens", ids: [id], lensId: lens.id })).data.batchId as string;
  expect(statuses(s, ask)).toEqual(["waiting"]);
  expect(s.jevSent).toEqual([]);
  await s.runQueued();
  expect(statuses(s, ask)).toEqual(["done"]);
  expect(s.db.query("SELECT count(*) n FROM lens_results WHERE link_id=?").get(id)).toEqual({ n: 1 });
});

test("a Jev job already inside a Workflow at deploy finishes there; its resent message runs nothing", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  const [message] = s.jevSent.splice(0);
  await s.runWorkflow(message!.body.id);
  expect(statuses(s, batch)).toEqual(["done"]);
  await s.deliver([message!]);
  expect(calls.n).toBe(1);
  expect(usage(s, batch)).toBe(1);
});

test("a Jev job running inside a Workflow that died before the deploy is settled by recovery, and its link is freed", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const tag = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  const lens = await lensOf(s);
  const ask = (await s.api("/batches", "POST", { kind: "lens", ids, lensId: lens.id })).data.batchId as string;
  s.jevSent.splice(0);
  // The auto-tag was started by a Workflow before the Jev queue existed; that Workflow has since errored.
  s.db.query("UPDATE jobs SET status='running',step='Evaluating with Jev' WHERE batch_id=?").run(tag);
  (s.env as any).PROCESS_LINK = {
    create: async () => { throw new Error("instance already exists"); },
    get: async () => ({ status: async () => ({ status: "errored" }) }),
  };
  await recover(s.env);
  await s.drainJev();
  await dispatch({ messages: s.sent.splice(0).map(({ body }) => ({ body, ack() {}, retry() {} })) } as never, s.env);
  await s.drainJev();
  expect(s.db.query("SELECT status,step FROM jobs WHERE batch_id=?").get(tag)).toEqual({ status: "failed", step: "Interrupted" });
  expect(statuses(s, ask)).toEqual(["done"]);
  expect(calls.n).toBe(1);
});

// FAC-646 (ADR 0012): what happens once a Jev message is out of retries, driven through the Worker's own cron.
const CRON_MS = 5 * 60_000;
const jobRow = (s: S, batch: string) =>
  s.db.query("SELECT id,status,step,error,reason FROM jobs WHERE batch_id=?").get(batch) as { id: string; status: string; step: string; error: string | null; reason: string | null };
const openFailures = async (s: S) => ((await s.api("/open-failures")).data as OpenFailures).failures.map((f) => [f.id, f.error]);
const jobAlerts = (s: S) => s.db.query("SELECT subject,cause,count FROM alerts WHERE kind='job'").all();
/** The consumer's read of its job, which happens before anything is started. */
const READ_JOB = /^SELECT j\.id,j\.batch_id/;

test("a Jev job whose message ran out of retries is sent again by the cron: one call, one usage row", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  fakes.failSql = READ_JOB;
  await s.drainJev();
  // Four deliveries, 15 seconds apart, and Cloudflare deletes the message. The job is still queued in D1.
  expect(s.deliveries.map((d) => [d.attempts, d.outcome, d.delaySeconds])).toEqual([1, 2, 3, 4].map((n) => [n, "retry", 15]));
  expect(s.dropped).toHaveLength(1);
  expect(statuses(s, batch)).toEqual(["queued"]);
  fakes.failSql = undefined;
  tick(CRON_MS);
  await runCron(s.env);
  // The lost message turns up late, together with the new one.
  await s.deliver([...s.dropped, ...s.jevSent.splice(0)]);
  expect(statuses(s, batch)).toEqual(["done"]);
  expect([calls.n, usage(s, batch)]).toEqual([1, 1]);
});

test("a Jev job that can't start for a day ends as an open failure with a retry, and its late message calls nothing", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  const late = s.jevSent[0]!;
  fakes.failSql = READ_JOB;
  for (let waited = 0; waited < GIVE_UP_MS; waited += 60 * 60_000) {
    await s.drainJev();
    expect(jobRow(s, batch).status).toBe("queued");
    tick(60 * 60_000);
    await runCron(s.env);
  }
  await s.drainJev();
  fakes.failSql = undefined;
  tick(CRON_MS);
  await runCron(s.env);
  const { id } = jobRow(s, batch);
  const error = "This could not start for 24 hours. Try again.";
  expect(jobRow(s, batch)).toEqual({ id, status: "failed", step: "Interrupted", error, reason: "before_call" });
  expect(await openFailures(s)).toEqual([[id, error]]);
  expect(await s.view(ids[0]!)).toMatchObject({ processing: false, attention: false });
  expect(jobAlerts(s)).toEqual([{ subject: "autotag", cause: "before_call", count: 1 }]);
  await s.deliver([late]);
  expect([calls.n, usage(s)]).toEqual([0, 0]);
  // Retrying from Activity runs it once and closes the failure.
  expect((await s.api(`/batches/${batch}/retry`, "POST")).status).toBe(200);
  await s.runQueued();
  expect([calls.n, usage(s)]).toEqual([1, 1]);
  expect(await openFailures(s)).toEqual([]);
});

test("a paid answer that can't be saved is saved later without a second call, or given up after a day", async () => {
  const { s, ids } = await ready(2);
  const calls = provider();
  const saved = (await s.api("/batches", "POST", { kind: "autotag", ids: [ids[0]] })).data.batchId as string;
  const never = (await s.api("/batches", "POST", { kind: "autotag", ids: [ids[1]] })).data.batchId as string;
  const pass = async () => { await runCron(s.env); await s.drainJev(); };
  fakes.failSql = /INTO tag_evaluations/;
  await s.drainJev();
  expect([jobRow(s, saved).status, jobRow(s, never).status]).toEqual(["running", "running"]);
  // The first link's save works again once its run counts as abandoned.
  const [, blocked] = s.jevSent.splice(0), started = Date.now();
  expect(blocked).toBeUndefined();
  tick(ABANDONED_MS + 1);
  fakes.failSql = undefined;
  await s.deliver([{ id: "again", body: { id: jobRow(s, saved).id }, attempts: 1 }]);
  expect(jobRow(s, saved).status).toBe("done");
  // The second link's never does.
  fakes.failSql = /INTO tag_evaluations/;
  while (Date.now() - started <= GIVE_UP_MS) {
    await pass();
    expect(jobRow(s, never).status).toBe("running");
    tick(ABANDONED_MS + 1);
  }
  await pass();
  expect(jobRow(s, never)).toMatchObject({ status: "failed", step: "Interrupted", error: JEV_FAILURE_MESSAGES.interrupted, reason: "interrupted" });
  expect(await openFailures(s)).toEqual([[jobRow(s, never).id, JEV_FAILURE_MESSAGES.interrupted]]);
  // One call and one usage row each, however many times the save was tried.
  expect([calls.n, usage(s, saved), usage(s, never)]).toEqual([2, 1, 1]);
  expect(s.db.query("SELECT count(*) n FROM usage_events WHERE status='started'").get()).toEqual({ n: 0 });
});

test("a paid answer from a job that started late is saved, not given up for the job's age", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  // Its messages were lost for almost a day. Then Jev answers, and saving the answer fails once.
  tick(GIVE_UP_MS - 5 * 60_000);
  fakes.failSqlOnce = /INTO tag_evaluations/;
  await s.drainJev();
  expect(statuses(s, batch)).toEqual(["running"]);
  tick(ABANDONED_MS + 1);
  await runCron(s.env);
  await s.drainJev();
  expect(statuses(s, batch)).toEqual(["done"]);
  expect([calls.n, usage(s)]).toEqual([1, 1]);
});

test("a Jev job that fails before its call, and whose failure can't be saved, ends after a day too", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  s.db.query("UPDATE batches SET config='[]' WHERE id=?").run(batch);
  fakes.failSql = /step='Failed'/;
  const started = Date.now();
  while (Date.now() - started <= GIVE_UP_MS) {
    await s.drainJev();
    expect(jobRow(s, batch).status).toBe("running");
    tick(ABANDONED_MS + 1);
    await runCron(s.env);
  }
  expect(jobRow(s, batch)).toMatchObject({ status: "failed", step: "Interrupted", reason: "before_call" });
  expect([calls.n, usage(s)]).toEqual([0, 0]);
});

for (const [name, state] of [["starts", "queued"], ["takes over", "running"]] as const) {
  test(`a delivery that ${name} an old job while the cron is giving it up keeps it, and its answer`, async () => {
    const { s, ids } = await ready(1);
    const calls = provider();
    const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
    const { id } = jobRow(s, batch);
    if (state === "running") {
      // Paid, but its answer was not saved.
      fakes.failSqlOnce = /INTO tag_evaluations/;
      await s.drainJev();
    }
    s.jevSent.splice(0);
    expect(jobRow(s, batch).status).toBe(state);
    tick(GIVE_UP_MS + 1);
    // The delivery comes right after the cron chose the job, and saves its answer only once the cron is over.
    let delivery: Promise<void> | undefined;
    const reached = Promise.withResolvers<void>(), cronOver = Promise.withResolvers<void>();
    fakes.onSql = async (sql, phase) => {
      if (phase === "read" && sql.startsWith("SELECT j.id,j.link_id,j.status,j.started_at") && !delivery) {
        delivery = s.deliver([{ id: "late", body: { id }, attempts: 1 }]);
        await reached.promise;
      } else if (phase === "write" && sql.includes("INTO tag_evaluations")) {
        reached.resolve();
        await cronOver.promise;
      }
    };
    await runCron(s.env);
    expect(jobRow(s, batch).status).toBe("running");
    cronOver.resolve();
    await delivery;
    expect(jobRow(s, batch)).toMatchObject({ status: "done", error: null });
    expect([calls.n, usage(s)]).toEqual([1, 1]);
    expect(jobAlerts(s)).toEqual([]);
  });
}

test("giving up on jobs is not progress: the stalled alert stays open while others wait", async () => {
  const { s, ids } = await ready(3);
  Object.assign(s.env.JEV_JOBS, { sendBatch: async () => { throw new Error("Queue send failed"); } });
  for (const id of ids) {
    await s.api("/batches", "POST", { kind: "autotag", ids: [id] });
    tick(3 * 60 * 60_000);
  }
  const stalled = () => s.db.query("SELECT status,episode FROM alerts WHERE kind='stalled'").all();
  await runCron(s.env);
  expect(stalled()).toEqual([{ status: "open", episode: 1 }]);
  tick(GIVE_UP_MS - 9 * 60 * 60_000 + 1);
  await runCron(s.env);
  tick(CRON_MS);
  await runCron(s.env);
  expect(s.db.query("SELECT status,count(*) n FROM jobs WHERE batch_id IN (SELECT id FROM batches WHERE kind='autotag') GROUP BY status").all()).toEqual([{ status: "failed", n: 1 }, { status: "queued", n: 2 }]);
  expect(stalled()).toEqual([{ status: "open", episode: 1 }]);
});

test("a Jev job that has just started is not given up for its age", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  tick(GIVE_UP_MS + 1);
  // The cron runs while the call is on its way.
  let cron: Promise<number> | undefined;
  fakes.onSql = async (sql) => {
    if (cron || !sql.startsWith("UPDATE jobs SET jev_call=")) return;
    await (cron = runCron(s.env));
  };
  await s.drainJev();
  expect(cron).toBeDefined();
  expect(statuses(s, batch)).toEqual(["done"]);
  expect([calls.n, usage(s)]).toEqual([1, 1]);
});

test("a job that can't even be given up is an alert, and the cron still recovers the others", async () => {
  const { s, ids } = await ready(2);
  provider();
  const old = (await s.api("/batches", "POST", { kind: "autotag", ids: [ids[0]] })).data.batchId as string;
  tick(GIVE_UP_MS + 1);
  const recent = (await s.api("/batches", "POST", { kind: "autotag", ids: [ids[1]] })).data.batchId as string;
  s.jevSent.splice(0);
  fakes.failSqlOnce = /step='Interrupted'/;
  await runCron(s.env);
  expect(s.db.query("SELECT subject,cause FROM alerts WHERE kind='background'").all()).toEqual([{ subject: "cron/give-up", cause: "Error D1_ERROR" }]);
  expect(s.jevSent.map((m) => m.body.id).toSorted()).toEqual([jobRow(s, old).id, jobRow(s, recent).id].toSorted());
  // The next run gives it up.
  s.jevSent.splice(0);
  await runCron(s.env);
  expect([jobRow(s, old).status, jobRow(s, recent).status]).toEqual(["failed", "queued"]);
});

test("a saved link reads content while the step is written, but cannot call before the write succeeds", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  fakes.onSql = async (sql) => {
    if (sql.startsWith("UPDATE jobs SET step='Evaluating with Jev'")) {
      entered.resolve();
      await resume.promise;
    }
  };
  const read = spyOn(s.env.CONTENT, "get");
  const delivery = s.drainJev();
  try {
    const reachedStep = await Promise.race([entered.promise.then(() => true), delivery.then(() => false)]);
    expect(reachedStep).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(calls.n).toBe(0);
    expect(usage(s)).toBe(0);
    expect((await s.api(`/jobs/${jobRow(s, batch).id}`, "DELETE")).status).toBe(200);
  } finally {
    resume.resolve();
    read.mockRestore();
    await delivery;
  }
  expect([calls.n, usage(s)]).toEqual([0, 0]);
  expect(statuses(s, batch)).toEqual(["failed"]);
});

test("a standalone auto-tag skips the next-job lookup when nothing was promoted", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  await s.api("/batches", "POST", { kind: "autotag", ids });
  const reads: string[] = [];
  fakes.onSql = async (sql, phase) => { if (phase === "read") reads.push(sql); };
  await s.drainJev();
  expect(calls.n).toBe(1);
  expect(reads.some(sql => sql.startsWith("SELECT j.id,b.kind FROM jobs j"))).toBe(false);
});

test("an unavailable start transaction leaves a link queued without claiming its call", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  fakes.failSqlOnce = /^SELECT \* FROM links WHERE id=\? AND user_id=\?/;
  await s.deliver(s.jevSent.splice(0));
  expect(jobRow(s, batch).status).toBe("queued");
  expect([calls.n, usage(s)]).toEqual([0, 0]);
  await s.drainJev();
  expect(jobRow(s, batch).status).toBe("done");
  expect([calls.n, usage(s)]).toEqual([1, 1]);
});

test("auto-tag saves every score across D1 parameter groups and ignores a deleted tag", async () => {
  const { s, ids } = await ready(1);
  const calls = provider();
  for (let i = 1; i < 40; i++)
    s.db.query("INSERT INTO tags(id,user_id,name,description,threshold,version) VALUES(?,?,?,?,?,?)")
      .run("t" + i, s.userId, "Topic " + i, "Description " + i, i % 2 ? 0.9 : 0.95, i);
  const batch = (await s.api("/batches", "POST", { kind: "autotag", ids })).data.batchId as string;
  s.db.query("DELETE FROM tags WHERE id='t19'").run();
  await s.drainJev();
  expect(jobRow(s, batch).status).toBe("done");
  expect([calls.n, usage(s)]).toEqual([1, 1]);
  const rows = s.db.query(`SELECT e.tag_id,e.description,e.tag_version,e.probability,lt.origin
    FROM tag_evaluations e LEFT JOIN link_tags lt USING (link_id,tag_id) WHERE e.link_id=?`).all(ids[0]!);
  expect(rows).toHaveLength(39);
  for (let i = 1; i < 40; i++) {
    if (i === 19) continue;
    expect(rows).toContainEqual({ tag_id: "t" + i, description: "Description " + i, tag_version: i, probability: 0.9, origin: i % 2 ? "auto" : null });
  }
});
