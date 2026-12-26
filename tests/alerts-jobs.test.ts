// FAC-642: which failed jobs become alerts. Ours and the provider's do, grouped; what a site or the user decided
// does not. Simulated batches run through the real Workflow, dispatch and Jev queue consumer.
import { afterEach, expect, test } from "bun:test";
import type { AlertFeed } from "../src/types";
import { LinkFailure } from "../worker/failures";
import { dispatch, fakes, resetClock, setup, tick } from "./worker-harness";
import { runCron } from "./support/env";
import { OPS_VARS, opsClient } from "./support/ops";

afterEach(resetClock);
const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

type S = Awaited<ReturnType<typeof setup>>;
const start = async (options?: Parameters<typeof setup>[0]) => {
  const s = await setup(options);
  Object.assign(s.env, { ...OPS_VARS, ALLOW_FIXTURE_JEV: "1" });
  return s;
};
const alerts = async (s: S) => ((await (await opsClient(s.env)("/api/ops/alerts")).json()) as AlertFeed).alerts;
const groups = async (s: S) => (await alerts(s)).map((a) => [a.subject, a.cause, a.count]);
/** Saves `n` links. Their extraction is queued, not run. */
const save = async (s: S, n: number, base = "https://private.example/secret-path") =>
  ((await s.api("/import", "POST", { urls: Array.from({ length: n }, (_, i) => `${base}-${i}?token=hunter2`) })).data.links as { id: string }[]).map((l) => l.id);

test("a batch that our page reader fails is one alert with every occurrence, and names nothing of the user", async () => {
  const s = await start();
  fakes.content = { error: new LinkFailure("service_unavailable", { technical: "HTTP 401 https://private.example token hunter2", retryable: false }) };
  await save(s, 20);
  await s.runQueued();
  const [alert, ...rest] = await alerts(s);
  expect(rest).toEqual([]);
  expect(alert).toMatchObject({ kind: "job", subject: "extract/web", cause: "service_unavailable", count: 20, status: "open" });
  expect(s.db.query("SELECT status FROM jobs WHERE id=?").get(alert!.jobId!)).toEqual({ status: "failed" });
  const stored = JSON.stringify([s.db.query("SELECT * FROM alerts").all(), alert]);
  for (const secret of ["private.example", "secret-path", "hunter2", "lifecycle@", s.userId, "Title of"]) expect(stored).not.toContain(secret);
});

/** TypeSafe answering every call with this status. */
const jevAnswers = (s: S, status: number, body = "{}") => {
  Object.assign(s.env, { JEV_PROVIDER: "typesafe", TYPESAFE_API_KEY: "test-only" });
  globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
};
const withContent = async (s: S, n: number) => {
  const ids = await save(s, n);
  await s.runQueued();
  await s.api("/tags", "POST", { name: "private-tag" });
  return ids;
};

test("what a site or a page decided is not an alert", async () => {
  const s = await start();
  for (const reason of ["blocked", "not_found", "login_wall", "empty", "timeout", "rate_limited", "site_error"] as const) {
    fakes.content = { error: new LinkFailure(reason, { retryable: false }) };
    await save(s, 1, `https://site.example/${reason}`);
    await s.runQueued();
  }
  expect(s.db.query("SELECT count(*) n FROM jobs WHERE status='failed'").get()).toEqual({ n: 7 });
  expect(await groups(s)).toEqual([]);
});

test("a refused Jev account is one occurrence, not one per job it stopped", async () => {
  const s = await start();
  const ids = await withContent(s, 30);
  jevAnswers(s, 402, '{"error":"balance"}');
  await s.api("/batches", "POST", { kind: "autotag", ids });
  await s.deliver(s.jevSent.splice(0, 1));
  await s.drainJev();
  expect(s.db.query("SELECT count(*) n FROM jobs WHERE reason='account_stopped'").get()).toEqual({ n: 29 });
  expect(await groups(s)).toEqual([["autotag", "account", 1]]);
});

test("a batch the provider fails counts each call, apart from another kind of job's alert", async () => {
  const s = await start();
  const ids = await withContent(s, 12);
  jevAnswers(s, 500);
  await s.api("/batches", "POST", { kind: "autotag", ids });
  await s.drainJev();
  fakes.content = { error: new LinkFailure("service_unavailable", { retryable: false }) };
  await save(s, 3, "https://other.example/page");
  await s.runQueued();
  expect((await groups(s)).sort()).toEqual([["autotag", "provider_error", 12], ["extract/web", "service_unavailable", 3]]);
});

test("a settlement that had to be repeated counts once", async () => {
  const s = await start();
  fakes.content = { error: new LinkFailure("service_unavailable", { retryable: false }) };
  await save(s, 1);
  fakes.failSqlOnce = /UPDATE jobs SET status='failed'/;
  await s.runQueued();
  expect(s.steps.find((x) => x.name === "record-failure")?.attempts).toBe(2);
  expect(await groups(s)).toEqual([["extract/web", "service_unavailable", 1]]);
});

test("a workflow that died is an alert; a job the user cancelled, or that had no content to read, is not", async () => {
  const s = await start();
  const [died, cancelled] = await save(s, 2);
  const job = (link: string) => (s.db.query("SELECT id FROM jobs WHERE link_id=?").get(link) as { id: string }).id;
  await s.api(`/jobs/${job(cancelled!)}`, "DELETE");
  expect(s.db.query("SELECT step FROM jobs WHERE id=?").get(job(cancelled!))).toEqual({ step: "Cancelled" });
  s.workflows.terminate = "ended";
  Object.assign(s.env.PROCESS_LINK, { create: async () => { throw new Error("instance already exists"); } });
  await dispatch({ messages: [{ body: { id: job(died!) }, ack() {}, retry() {} }] } as never, s.env);
  expect(await groups(s)).toEqual([["extract", "interrupted", 1]]);
});

test("Jev that waited for a page with nothing to read is not an alert", async () => {
  // No genuine title or description, so the preview can't stand in for the content.
  const s = await start({ placeholder: true });
  const [id] = await save(s, 1);
  await s.api("/tags", "POST", { name: "private-tag" });
  expect((await s.api("/batches", "POST", { kind: "autotag", ids: [id] })).data.error).toBeUndefined();
  fakes.content = { error: new LinkFailure("not_found", { retryable: false }) };
  await s.runQueued(); // the extraction fails and promotes the auto-tag
  await s.runQueued();
  expect(s.db.query("SELECT reason FROM jobs WHERE status='failed' ORDER BY rowid").all()).toEqual([{ reason: "not_found" }, { reason: "before_call" }]);
  expect(await groups(s)).toEqual([]);
});

const MINUTE = 60_000;
const cron = (s: S) => runCron(s.env);
/** Without the alert that a failed Jev call also opens for having no price (tests/alerts-signals.test.ts). */
const states = async (s: S) => (await alerts(s)).filter((a) => a.kind !== "unpriced").map((a) => [a.subject, a.status, a.resolution, a.episode, a.count]);

test("alerts recover by themselves once the same work succeeds and an hour passes with no failure", async () => {
  const s = await start();
  const ids = await withContent(s, 1);
  jevAnswers(s, 500);
  await s.api("/batches", "POST", { kind: "autotag", ids });
  await s.drainJev();
  fakes.content = { error: new LinkFailure("service_unavailable", { retryable: false }) };
  await save(s, 1, "https://down.example/a");
  await s.runQueued();

  // Quiet for long enough, but nothing shows that extraction or auto-tag work again.
  tick(61 * MINUTE);
  await cron(s);
  expect((await states(s)).map((a) => a[1])).toEqual(["open", "open"]);

  // One failure and then a success: it is not over until an hour passes without failures.
  await save(s, 1, "https://down.example/b");
  await s.runQueued();
  tick(MINUTE);
  fakes.content = { markdown: "# back" };
  await save(s, 1, "https://up.example/a");
  await s.runQueued();
  Object.assign(s.env, { JEV_PROVIDER: "fixture" });
  await s.api("/batches", "POST", { kind: "autotag", ids });
  await s.drainJev();
  tick(30 * MINUTE);
  await cron(s);
  expect((await states(s)).sort()).toEqual([["autotag", "resolved", "recovered", 1, 1], ["extract/web", "open", null, 1, 2]]);

  tick(31 * MINUTE);
  await cron(s);
  expect((await states(s)).sort()).toEqual([["autotag", "resolved", "recovered", 1, 1], ["extract/web", "resolved", "recovered", 1, 2]]);
});

test("two alerts that recover in the same run both close, each with its own place in the feed", async () => {
  const s = await start();
  for (const reason of ["service_unavailable", "unknown"] as const) {
    fakes.content = { error: new LinkFailure(reason, { retryable: false }) };
    await save(s, 1, `https://down.example/${reason}`);
    await s.runQueued();
  }
  tick(MINUTE);
  fakes.content = { markdown: "# back" };
  await save(s, 1, "https://up.example/a");
  await s.runQueued();
  tick(61 * MINUTE);
  await cron(s);
  const closed = await alerts(s);
  expect(closed.map((a) => a.resolution)).toEqual(["recovered", "recovered"]);
  expect(new Set(closed.map((a) => a.seq)).size).toBe(2);
});

test("work that waits while nothing finishes opens one alert, and it closes when a job ends", async () => {
  const s = await start();
  await save(s, 3);
  tick(19 * MINUTE);
  await cron(s);
  expect(await states(s)).toEqual([]);
  tick(2 * MINUTE);
  await cron(s);
  tick(5 * MINUTE);
  await cron(s);
  // Every check of the same stall is one occurrence.
  expect(await states(s)).toEqual([["jobs", "open", null, 1, 1]]);
  s.sent.splice(3);
  await s.runQueued();
  await cron(s);
  expect(await states(s)).toEqual([["jobs", "resolved", "recovered", 1, 1]]);
});

test("a cron task that fails is an alert, and the others still run", async () => {
  const s = await start();
  fakes.failSql = /DELETE FROM app_rate_limits/;
  expect(await cron(s)).toBe(1);
  fakes.failSql = undefined;
  expect((await alerts(s)).map((a) => [a.kind, a.subject, a.cause])).toEqual([["background", "cron/recover", "Error D1_ERROR"]]);
});

test("queue work that could not be saved or started is an alert", async () => {
  const s = await start();
  const ids = await withContent(s, 1);
  Object.assign(s.env, { JEV_PROVIDER: "fixture" });
  await s.api("/batches", "POST", { kind: "autotag", ids });
  fakes.failSqlOnce = /UPDATE jobs SET status='done'/;
  await s.drainJev();
  fakes.failSqlOnce = /SELECT \* FROM jobs WHERE id=/;
  await dispatch({ messages: [{ body: { id: "any" }, ack() {}, retry() {} }] } as never, s.env);
  expect((await alerts(s)).map((a) => [a.kind, a.subject, a.cause]).sort()).toEqual([
    ["background", "queue/dispatch", "Error D1_ERROR"],
    ["background", "queue/jev_settle_failed", "Error D1_ERROR"],
  ]);
});

/** The Slack notices this Worker sends, into a local sink. Jev calls keep answering `status`. */
const slackSink = (s: S, jevStatus = 500) => {
  const sent: string[] = [];
  Object.assign(s.env, { ALERT_SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/synthetic", JEV_PROVIDER: "typesafe", TYPESAFE_API_KEY: "test-only" });
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (!String(url).startsWith("https://hooks.slack.com/")) return new Response("{}", { status: jevStatus });
    sent.push(JSON.parse(String(init?.body)).text as string);
    return new Response("ok");
  }) as typeof fetch;
  return sent;
};

test("a batch that keeps failing is told once, from its fifth failure on", async () => {
  const s = await start();
  const sent = slackSink(s);
  fakes.content = { error: new LinkFailure("service_unavailable", { retryable: false }) };
  await save(s, 4);
  await s.runQueued();
  expect(sent).toEqual([]);
  await save(s, 10, "https://more.example/page");
  await s.runQueued();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Reading pages is failing (web)");
  expect(sent[0]).toContain("Times: 5.");
});

test("a refused Jev account is told at once, and Jev's queue tells too", async () => {
  const s = await start();
  const ids = await withContent(s, 6);
  const sent = slackSink(s, 402);
  await s.api("/batches", "POST", { kind: "autotag", ids });
  await s.deliver(s.jevSent.splice(0, 1));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Auto-tag is failing");
});

test("the same dead workflow settled by two deliveries at the same instant counts once", async () => {
  const s = await start();
  const [link] = await save(s, 1);
  const { id } = s.db.query("SELECT id FROM jobs WHERE link_id=?").get(link!) as { id: string };
  s.workflows.terminate = "ended";
  Object.assign(s.env.PROCESS_LINK, { create: async () => { throw new Error("instance already exists"); } });
  const deliver = () => dispatch({ messages: [{ body: { id }, ack() {}, retry() {} }] } as never, s.env);
  await Promise.all([deliver(), deliver()]); // the clock does not move in between
  expect(await groups(s)).toEqual([["extract", "interrupted", 1]]);
});

test("one source working again does not close another source's alert", async () => {
  const s = await start();
  fakes.discoverError = "The post reader broke";
  await save(s, 1, "https://x.example/post");
  await s.runQueued();
  expect(await groups(s)).toEqual([["extract/x", "unknown", 1]]);
  tick(MINUTE);
  fakes.discoverError = undefined;
  await save(s, 1, "https://web.example/page");
  await s.runQueued();
  tick(61 * MINUTE);
  await cron(s);
  expect((await states(s)).map((a) => a[1])).toEqual(["open"]);
});
