// FAC-648: GET /api/open-failures, what Activity's Needs attention lists. A failed job is open while its link or tab
// still exists and no later batch of the same action took it; the read is the owner's only, and bounded.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { fakes, resetClock, setup } from "./worker-harness";
import type { OpenFailures } from "../src/types";

type Who = { userId: string; cookie: string };
type Row = [item: string, state: "done" | "failed" | "cancelled" | "queued" | "running" | "waiting", error?: string];
const START = Date.now() - 2 * 86_400_000;
let db: TestD1, call: ReturnType<typeof client>, A: Who, B: Who, clock = 0;

beforeEach(async () => {
  db = await TestD1.migrated();
  const { env } = makeEnv(db);
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  clock = 0;
  for (const [who, id] of [[A, "depth"], [A, "tone"], [B, "depth-b"]] as const)
    db.sqlite.query("INSERT INTO lenses(id,user_id,name,type,question,options,created_at,scope) VALUES(?,?,?,'noul','?','{}','t','library')").run(id, who.userId, id);
});

const link = (who: Who, id: string, attention: string | null = null) =>
  db.sqlite
    .query("INSERT OR IGNORE INTO links(id,user_id,original_url,url,domain,title,created_at,attention_kind) VALUES(?,?,?,?,'x.test',?,'2026-12-01T00:00:00.000Z',?)")
    .run(id, who.userId, `https://x.test/${id}`, `https://x.test/${id}`, `Title ${id}`, attention);

/** A simulated batch, later than every one before it. `lens` names the lens it ran; a browser batch's items are tab URLs. */
function batch(who: Who, kind: string, rows: Row[], lens?: string) {
  // Within the last days, as a tab's record is kept for 7.
  const id = `b${++clock}`, at = new Date(START + clock * 60_000).toISOString();
  const browser = kind.startsWith("browser");
  db.sqlite.query("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,?,?,?)").run(id, who.userId, kind, JSON.stringify(lens ? { lens: { id: lens, name: lens } } : {}), at);
  if (browser) db.sqlite.query("INSERT INTO browser_requests(request_id,user_id,payload_hash,kind,batch_id,library_id,session_id,created_at) VALUES(?,?,'h',?,?,'l','s',?)").run(id, who.userId, kind === "browser-lens" ? "lens" : "autogroup", id, at);
  rows.forEach(([item, state, error], i) => {
    const target = browser ? `${id}-t${i}` : null;
    if (target) db.sqlite.query("INSERT INTO browser_targets(id,request_id,target_key,url,title,capture_meta,created_at) VALUES(?,?,?,?,?,'{}',?)").run(target, id, `k${i}`, item, item, at);
    const failed = state === "failed" || state === "cancelled";
    db.sqlite
      .query("INSERT INTO jobs(id,batch_id,link_id,target_id,status,step,error,reason,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(`${id}-j${i}`, id, browser ? null : item, target, failed ? "failed" : state, state === "cancelled" ? "Cancelled" : state === "failed" ? "Failed" : "Done", failed ? (error ?? "It broke.") : null, state === "failed" ? "unknown" : null, at, at);
  });
  return id;
}
const read = async (who: Who) => {
  const response = await call("/api/open-failures", { cookie: who.cookie });
  expect(response.status).toBe(200);
  return (await response.json()) as OpenFailures;
};
/** The open jobs, newest batch first. */
const open = async (who: Who) => (await read(who)).failures.map((f) => f.id);

describe("open failures", () => {
  test("lists each failed job with its reason, and the batches they belong to, for their owner only", async () => {
    link(A, "l1"); link(A, "l2"); link(B, "m1");
    const mine = batch(A, "autotag", [["l1", "failed", "Jev did not answer in time."], ["l2", "done"]]);
    batch(B, "autotag", [["m1", "failed"]]);
    const answer = await read(A);
    expect(answer.failures).toEqual([{ id: `${mine}-j0`, batch_id: mine, error: "Jev did not answer in time.", reason: "unknown" }]);
    expect(answer.batches).toMatchObject([{ id: mine, kind: "autotag", total: 2, done: 1, failed: 1, retryable_failed: 1, active: 0 }]);
    expect(JSON.stringify(answer)).not.toMatch(/b2|m1/);
    expect((await call("/api/open-failures")).status).toBe(401);
  });

  test("a run whose last job fails while it is being read answers with that failure, not only with its final counters", async () => {
    link(A, "l1"); link(A, "l2");
    const run = batch(A, "autotag", [["l1", "failed"], ["l2", "running"]]);
    // The job ends right after the failures were read and before the counters are.
    const prepare = db.prepare.bind(db);
    let ended = false;
    db.prepare = ((sql: string) => {
      if (!ended && /FROM batches/.test(sql) && !/WITH recent/.test(sql) && passed) {
        ended = true;
        db.sqlite.query("UPDATE jobs SET status='failed',step='Failed',error='Late.' WHERE id=?").run(`${run}-j1`);
      }
      if (/WITH recent/.test(sql)) passed = true;
      return prepare(sql);
    }) as typeof db.prepare;
    let passed = false;
    const answer = await read(A);
    expect(ended).toBe(true);
    expect(answer.batches).toMatchObject([{ id: run, failed: 2, active: 0 }]);
    expect(answer.failures.map((f) => f.id)).toEqual([`${run}-j0`, `${run}-j1`]);
  });

  test("a cancelled job is not a failure", async () => {
    link(A, "l1");
    batch(A, "autotag", [["l1", "cancelled"]]);
    expect(await read(A)).toEqual({ batches: [], failures: [] });
  });

  test.each(["done", "queued", "running", "waiting"] as const)("a later batch of the same action that has the link %s takes it", async (state) => {
    link(A, "l1"); link(A, "l2");
    const first = batch(A, "autotag", [["l1", "failed"], ["l2", "failed"]]);
    batch(A, "autotag", [["l1", state]]);
    expect(await open(A)).toEqual([`${first}-j1`]);
  });

  test("a later batch that failed too is the one listed; one that was cancelled leaves the first open", async () => {
    link(A, "l1"); link(A, "l2");
    const first = batch(A, "autotag", [["l1", "failed"], ["l2", "failed"]]);
    const second = batch(A, "autotag", [["l1", "failed"], ["l2", "cancelled"]]);
    expect(await open(A)).toEqual([`${second}-j0`, `${first}-j1`]);
  });

  test("another action, or another lens, on the same link recovers nothing", async () => {
    link(A, "l1");
    const depth = batch(A, "lens", [["l1", "failed"]], "depth");
    batch(A, "lens", [["l1", "done"]], "tone");
    batch(A, "autotag", [["l1", "done"]]);
    expect(await open(A)).toEqual([`${depth}-j0`]);
    batch(A, "lens", [["l1", "done"]], "depth");
    expect(await open(A)).toEqual([]);
  });

  test("a failure with nothing left to run it on closes: its lens or its link was deleted", async () => {
    link(A, "l1"); link(A, "l2");
    batch(A, "lens", [["l1", "failed"]], "depth");
    batch(A, "autotag", [["l2", "failed"]]);
    expect((await call("/api/lenses/depth", { cookie: A.cookie, method: "DELETE", body: {} })).status).toBe(200);
    expect((await call("/api/links/l2", { cookie: A.cookie, method: "DELETE", body: {} })).status).toBe(200);
    expect(await open(A)).toEqual([]);
  });

  test("an extraction is open while its link needs attention, so what closes it in the library closes it here", async () => {
    link(A, "l1", "content"); link(A, "l2");
    // l2 kept the content it had: its failed re-extraction never asked for attention.
    const extract = batch(A, "extract", [["l1", "failed"], ["l2", "failed"]]);
    expect(await open(A)).toEqual([`${extract}-j0`]);
    expect((await call("/api/links/l1/dismiss", { cookie: A.cookie, body: {} })).status).toBe(200);
    expect(await open(A)).toEqual([]);
  });

  test("a tab's failure closes when a later run reads the same page, or when its record is forgotten", async () => {
    const first = batch(A, "browser-lens", [["https://a.dev/", "failed"], ["https://b.dev/", "failed"], ["https://a.dev/", "failed"]], "depth");
    expect(await open(A)).toEqual([`${first}-j0`, `${first}-j1`, `${first}-j2`]);
    batch(A, "browser-lens", [["https://a.dev/", "done"]], "depth");
    expect(await open(A)).toEqual([`${first}-j1`]);
    db.sqlite.query("UPDATE browser_targets SET url='' WHERE request_id=?").run(first);
    expect(await open(A)).toEqual([]);
  });

  test("a tab's failure closes after the days its record is kept, even while the sweep is behind", async () => {
    const run = batch(A, "browser-lens", [["https://a.dev/", "failed"]], "depth");
    const created = (days: number) => db.sqlite.query("UPDATE browser_targets SET created_at=? WHERE request_id=?").run(new Date(Date.now() - days * 86_400_000).toISOString(), run);
    created(6);
    expect(await open(A)).toEqual([`${run}-j0`]);
    created(8);
    expect(await open(A)).toEqual([]);
  });

  test("an autogroup run follows the same rule, and a legacy Ask, which nothing can run again, is never open", async () => {
    link(A, "l1");
    const group = batch(A, "browser-autogroup", [["https://a.dev/", "failed"]], "autogroup");
    batch(A, "query", [["l1", "failed"]]);
    expect(await open(A)).toEqual([`${group}-j0`]);
  });

  test("what another user ran on their own rows never closes mine", async () => {
    link(A, "l1");
    const mine = batch(A, "browser-autogroup", [["https://a.dev/", "failed"]], "autogroup");
    batch(B, "browser-autogroup", [["https://a.dev/", "done"]], "autogroup");
    expect(await open(A)).toEqual([`${mine}-j0`]);
    expect(await open(B)).toEqual([]);
  });
});

describe("the read is bounded", () => {
  test("a failure is listed after 30 newer batches pushed its batch out of the library, and up to 30 batches are", async () => {
    link(A, "old");
    const old = batch(A, "autotag", [["old", "failed"]]);
    for (let i = 0; i < 31; i++) { link(A, `n${i}`); batch(A, "autotag", [[`n${i}`, "done"]]); }
    expect(((await (await call("/api/library", { cookie: A.cookie })).json()) as { batches: { id: string }[] }).batches.map((b) => b.id)).not.toContain(old);
    expect(await open(A)).toEqual([`${old}-j0`]);
    for (let i = 0; i < 30; i++) { link(A, `f${i}`); batch(A, "autotag", [[`f${i}`, "failed"]]); }
    const { batches, failures } = await read(A);
    expect(batches).toHaveLength(30);
    expect(failures).toHaveLength(30);
    expect(failures.map((f) => f.id)).not.toContain(`${old}-j0`);
  });

  test("it looks at the 500 newest batches", async () => {
    link(A, "old"); link(A, "x");
    const old = batch(A, "autotag", [["old", "failed"]]);
    db.sqlite.transaction(() => { for (let i = 0; i < 499; i++) batch(A, "extract", [["x", "done"]]); })();
    expect(await open(A)).toEqual([`${old}-j0`]);
    batch(A, "extract", [["x", "done"]]);
    expect(await open(A)).toEqual([]);
  });
});

describe("through the real jobs", () => {
  afterEach(resetClock);
  const save = async (s: Awaited<ReturnType<typeof setup>>) => {
    const id = (await s.api("/links", "POST", { url: "https://fails.example/a" })).data.id as string;
    await s.runQueued();
    return id;
  };

  test("a failed extraction opens, and a retry that works closes it", async () => {
    const s = await setup();
    Object.assign(fakes, { meta: { http: 404 }, content: { throws: "boom" } });
    const id = await save(s);
    expect((await s.view(id)).attention_kind).toBe("content");
    expect((await s.api("/open-failures")).data.failures).toHaveLength(1);
    Object.assign(fakes, { meta: { status: "ready" }, content: { markdown: "# fine" } });
    await s.api(`/links/${id}/retry`, "POST", { step: "content" });
    await s.runQueued();
    expect((await s.view(id)).content).toBe("ready");
    expect((await s.api("/open-failures")).data).toEqual({ batches: [], failures: [] });
  });

  test("an extraction that used the preview instead left nothing to do", async () => {
    const s = await setup();
    fakes.content = { throws: "boom" };
    expect((await s.view(await save(s))).job).toBe("failed/Used the preview");
    expect((await s.api("/open-failures")).data).toEqual({ batches: [], failures: [] });
  });
});
