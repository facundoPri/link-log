import { TestD1 } from "./support/d1";
import { testSession } from "./support/auth.test-instance";
import { LinkFailure } from "../worker/failures";
import { afterEach, expect, test } from "bun:test";
import { fakes, resetClock, setup } from "./worker-harness";
import { stock } from "./support/plan";
import { recover } from "../worker/jobs";
import type { Batch, Job } from "../src/types";

afterEach(resetClock);

async function ready(count: number, missing = 0) {
  const s = await setup({ placeholder: true });
  Object.assign(s.env, { ALLOW_FIXTURE_JEV: "1" });
  await s.api("/tags", "POST", { name: "topic" });
  stock(s.db, s.userId, count);
  const ids = s.db
    .query<{ id: string }, []>("SELECT id FROM links")
    .all()
    .map((l) => l.id);
  s.db
    .query("UPDATE links SET content_key='text',content_state='ready' WHERE id IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(ids.slice(missing)));
  s.r2.set("text", "# Transit");
  const submit = (links = ids, extractFirst = true) =>
    s.api("/batches", "POST", { kind: "autotag", autoTagSelection: true, ids: links, extractFirst }, { "x-linklog-patch": "1" });
  const list = async (): Promise<Batch[]> => (await s.api("/library?links=0")).data.batches;
  return { ...s, ids, submit, list };
}

test("more than thirty sends remain one durable selection across a lost send and cancellation", async () => {
  const s = await ready(3101);
  const sizes: number[] = [];
  const lost = new Set<string>();
  const send = s.env.JEV_JOBS.sendBatch.bind(s.env.JEV_JOBS);
  s.env.JEV_JOBS.sendBatch = async (messages) => {
    const chunk = [...messages];
    sizes.push(chunk.length);
    if (sizes.length === 2) {
      for (const message of chunk) lost.add((message.body as { id: string }).id);
      throw new Error("offline");
    }
    return send(chunk);
  };
  const { status, data } = await s.submit();
  expect(status).toBe(200);
  expect(sizes).toEqual([...Array(31).fill(100), 1]);
  expect(await s.list()).toMatchObject([{ id: data.batchId, total: 3101, active: 3101 }]);
  // Simulate the successful sends settling. Recovery now has room for every lost id.
  s.jevSent.length = 0;
  s.db.query("UPDATE jobs SET status='done' WHERE id NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify([...lost]));
  await recover(s.env);
  expect(new Set(s.jevSent.map(m => m.body.id))).toEqual(lost);
  await s.runJob(s.jevSent[0]!.body.id);
  expect(sizes.length).toBeGreaterThan(32);
  expect(Math.max(...sizes)).toBe(100);
  expect((await s.api("/batches/" + data.batchId, "DELETE")).data.cancelled).toBe(99);
  expect(await s.list()).toMatchObject([{ total: 3101, active: 0, done: 3002, cancelled: 99 }]);
});

test("a quota refusal leaves neither extraction nor waiting jobs behind", async () => {
  const s = await ready(101, 3);
  Object.assign(s.env, { PLAN_LIMITS: "1" });
  expect(await s.submit()).toMatchObject({ status: 403, data: { limit: { meter: "autotags", needed: 101 } } });
  expect(await s.list()).toEqual([]);
  expect(s.sent.length + s.jevSent.length).toBe(0);
  expect(s.db.query("SELECT count(*) n FROM jobs").get()).toEqual({ n: 0 });
});

test("same-time selections, legacy batches and a separately requested extraction stay distinct", async () => {
  const s = await ready(4, 1);
  await s.api("/batches", "POST", { kind: "extract", ids: [s.ids[0]] });
  await s.api("/batches", "POST", { kind: "autotag", ids: [s.ids[1]] });
  const [a, b] = await Promise.all([s.submit(s.ids.slice(0, 2)), s.submit(s.ids.slice(2))]);
  expect(a.data.batchId).not.toBe(b.data.batchId);
  expect(await s.list()).toHaveLength(4);
  await s.api("/batches/" + a.data.batchId, "DELETE");
  expect(await s.list()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "extract", active: 1 }),
      expect.objectContaining({ id: a.data.batchId, cancelled: 2 }),
      expect.objectContaining({ id: b.data.batchId, active: 2 }),
    ]),
  );
});

test("cancelling the selection cancels pending prerequisites and restores content state", async () => {
  const s = await ready(4, 2);
  const { data } = await s.submit();
  expect(await s.list()).toMatchObject([{ total: 4, waiting: 2 }]);
  expect((await s.api("/batches/" + data.batchId, "DELETE")).data.cancelled).toBe(4);
  expect(s.db.query("SELECT count(*) n FROM jobs WHERE step='Cancelled'").get()).toEqual({ n: 6 });
  expect(s.db.query("SELECT count(*) n FROM links WHERE content_state='queued'").get()).toEqual({ n: 0 });
});

test("the prerequisite explains a missing result once and Retry repeats only failed work", async () => {
  const s = await ready(3, 2);
  fakes.content = { error: new LinkFailure("not_found", { retryable: false }) };
  const { data } = await s.submit();
  await s.runQueued();
  expect(await s.list()).toMatchObject([{ id: data.batchId, total: 3, done: 1, failed: 2 }]);
  const open = (await s.api("/open-failures")).data;
  expect(open.batches).toHaveLength(1);
  expect(open.failures).toHaveLength(2);
  const jobs: Job[] = (await s.api("/batches/" + data.batchId)).data.jobs;
  for (const f of open.failures) {
    expect(f.error).not.toContain("Content missing");
    expect(jobs.find((j) => j.id === f.id)).toMatchObject(f);
  }
  fakes.content = { markdown: "# Recovered" };
  const retry = () => s.api("/batches/" + data.batchId + "/retry", "POST", {});
  expect((await retry()).status).toBe(200);
  expect((await retry()).status).toBe(400);
  await s.runQueued();
  expect((await s.api("/open-failures")).data.failures).toEqual([]);
  expect(await s.list()).toEqual(expect.arrayContaining([expect.objectContaining({ total: 2, done: 2 })]));
});

test("two overlapping selections get distinct jobs and only one extraction of a missing link", async () => {
  const s = await ready(1, 1);
  const [a, b] = await Promise.all([s.submit(), s.submit()]);
  expect([a.status, b.status]).toEqual([200, 200]);
  expect(s.sent).toHaveLength(1);
  expect(await s.list()).toHaveLength(2);
  await s.runQueued();
  expect(await s.list()).toMatchObject([{ done: 1 }, { done: 1 }]);
});

test("the transport opt-in does not change the legacy limit or permit another user's links", async () => {
  const s = await ready(101);
  expect((await s.api("/batches", "POST", { kind: "autotag", ids: s.ids })).status).toBe(400);
  const other = await testSession({ ...s.env, DB: new TestD1(s.db).d1 }, "other@example.test");
  stock(s.db, other.userId, 1);
  const foreign = s.db.query<{ id: string }, [string]>("SELECT id FROM links WHERE user_id=?").get(other.userId)!;
  expect((await s.submit([...s.ids, foreign.id])).status).toBe(400);
  expect(await s.list()).toEqual([]);
});

test("cancelling one waiting link leaves the other extraction in the action", async () => {
  const s = await ready(2, 2);
  const { data } = await s.submit();
  const job = (await s.api("/batches/" + data.batchId)).data.jobs[0];
  expect((await s.api("/jobs/" + job.id, "DELETE")).status).toBe(200);
  expect(s.db.query("SELECT count(*) n FROM jobs WHERE link_id=? AND step='Cancelled'").get(job.link_id)).toEqual({ n: 2 });
  await s.runQueued();
  expect(await s.list()).toMatchObject([{ total: 2, done: 1, cancelled: 1 }]);
});

test("a failed database write rolls back both stages, then the selection can start once", async () => {
  const s = await ready(3, 1);
  fakes.failSqlOnce = /UPDATE links SET content_state='queued'/;
  expect((await s.submit()).status).toBeGreaterThanOrEqual(500);
  expect(await s.list()).toEqual([]);
  expect(s.sent.length + s.jevSent.length).toBe(0);
  expect((await s.submit()).status).toBe(200);
  expect(await s.list()).toMatchObject([{ total: 3, waiting: 1 }]);
});

test("a shared extraction survives cancelling its first selection", async () => {
  const s = await ready(1, 1);
  const first = await s.submit();
  const second = await s.submit();
  await s.api("/batches/" + first.data.batchId, "DELETE");
  await s.runQueued();
  expect(await s.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.data.batchId, cancelled: 1 }),
    expect.objectContaining({ id: second.data.batchId, done: 1 }),
  ]));
});

test("the last waiter can cancel the shared extraction", async () => {
  const s = await ready(1, 1);
  const first = await s.submit();
  const second = await s.submit();
  for (const result of [first, second]) await s.api("/batches/" + result.data.batchId, "DELETE");
  await s.runQueued();
  expect(fakes.calls.content).toBe(0);
  expect(s.db.query("SELECT count(*) n FROM jobs WHERE step='Cancelled'").get()).toEqual({ n: 3 });
});

test("the newest overlapping failure explains and retries its shared extraction, never an older failure", async () => {
  const s = await ready(1, 1);
  const first = await s.submit();
  const second = await s.submit();
  fakes.content = { error: new LinkFailure("not_found", { retryable: false }) };
  await s.runQueued();
  expect((await s.api("/open-failures")).data.failures).toMatchObject([{ batch_id: second.data.batchId, reason: "not_found" }]);
  const retry = (id: string) => s.api("/batches/" + id + "/retry", "POST", {});
  expect((await retry(first.data.batchId)).status).toBe(400);
  expect((await retry(second.data.batchId)).status).toBe(200);
  await s.runQueued();
  expect((await retry(second.data.batchId)).status).toBe(400);
});
