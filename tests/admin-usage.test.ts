// FAC-638: GET /api/admin/usage, what the service used and its estimated cost, from every user's metered calls.
import { beforeEach, describe, expect, test } from "bun:test";
import type { AdminUsage } from "../src/types";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";

let db: TestD1, call: ReturnType<typeof client>;
let admin: { userId: string; cookie: string }, ana: { userId: string; cookie: string }, ben: { userId: string; cookie: string };

beforeEach(async () => {
  db = await TestD1.migrated();
  const { env } = makeEnv(db, { ADMIN_EMAILS: "admin@example.test" });
  call = client(env);
  admin = await testSession(env, "admin@example.test");
  ana = await testSession(env, "ana@example.test");
  ben = await testSession(env, "ben@example.test");
});

let n = 0;
/** One metered call, finished unless `status` says otherwise. `kind` is its batch's. */
function meter(userId: string, at: string, over: { kind?: string; service?: string; status?: string; input?: number; output?: number; browserMs?: number; usd?: number | null } = {}) {
  const batch = `batch-${++n}`;
  db.sqlite.query("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,?,'{}',?)").run(batch, userId, over.kind ?? "autotag", at);
  db.sqlite
    .query("INSERT INTO usage_events(id,user_id,batch_id,provider,service,model,operation,status,input_tokens,output_tokens,browser_ms,estimated_usd,created_at,error) VALUES(?,?,?,'typesafe',?,'jev-1.13.0','classify',?,?,?,?,?,?,'raw provider error')")
    .run(`usage-${n}`, userId, batch, over.service ?? "jev", over.status ?? "done", over.input ?? null, over.output ?? null, over.browserMs ?? null, over.usd === undefined ? 0.01 : over.usd, at);
}
const read = async (query: string) => {
  const res = await call(`/api/admin/usage${query}`, { cookie: admin.cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as AdminUsage;
};
const DAY = "?from=2026-12-01&to=2026-12-01";

describe("GET /api/admin/usage", () => {
  test("adds up every user's finished calls per day, service and feature", async () => {
    meter(ana.userId, "2026-12-01T00:00:00.000Z", { input: 1000, output: 10, usd: 0.02 });
    meter(ben.userId, "2026-12-01T23:59:59.999Z", { input: 500, output: 5, usd: 0.01, status: "failed" });
    meter(ben.userId, "2026-12-01T12:00:00.000Z", { kind: "extract", service: "browser-markdown", browserMs: 4000, usd: 0.0001 });
    expect(await read(DAY)).toMatchObject({
      from: "2026-12-01",
      to: "2026-12-01",
      rows: [
        { day: "2026-12-01", service: "browser-markdown", feature: "Content (browser)", calls: 1, failed: 0, inputTokens: 0, outputTokens: 0, browserMs: 4000, usd: 0.0001, unpricedCalls: 0 },
        { day: "2026-12-01", service: "jev", feature: "Autotag", calls: 2, failed: 1, inputTokens: 1500, outputTokens: 15, browserMs: 0, usd: 0.03, unpricedCalls: 0 },
      ],
    });
  });

  test("the days are UTC and both included; a call still under way is not counted", async () => {
    for (const at of ["2026-11-30T23:59:59.999Z", "2026-12-01T00:00:00.000Z", "2026-12-02T23:59:59.999Z", "2026-12-03T00:00:00.000Z"]) meter(ana.userId, at);
    meter(ana.userId, "2026-12-01T10:00:00.000Z", { status: "started", usd: null });
    const { rows } = await read("?from=2026-12-01&to=2026-12-02");
    expect(rows.map((r) => [r.day, r.calls])).toEqual([["2026-12-02", 1], ["2026-12-01", 1]]);
  });

  test("a finished call without a price is reported as unpriced, except an image download, which has none", async () => {
    meter(ana.userId, "2026-12-01T10:00:00.000Z", { usd: null });
    meter(ana.userId, "2026-12-01T10:00:00.000Z", { kind: "extract", service: "image-fetch", usd: null });
    const { rows, users } = await read(DAY);
    expect(rows.map((r) => [r.service, r.unpricedCalls])).toEqual([["image-fetch", 0], ["jev", 1]]);
    expect(users).toEqual([{ id: ana.userId, email: "ana@example.test", calls: 2, usd: 0, unpricedCalls: 1 }]);
  });

  test("lists the 20 users who spent the most, most first", async () => {
    const { env } = makeEnv(db);
    for (let i = 0; i < 20; i++) meter((await testSession(env, `u${i}@example.test`)).userId, "2026-12-01T10:00:00.000Z", { usd: 1 + i });
    meter(ben.userId, "2026-12-01T10:00:00.000Z", { usd: 50 });
    const { users } = await read(DAY);
    expect(users).toHaveLength(20);
    expect(users.slice(0, 2).map((u) => [u.email, u.usd])).toEqual([["ben@example.test", 50], ["u19@example.test", 20]]);
    expect(users.map((u) => u.email)).not.toContain("u0@example.test");
  });

  test("never carries what is in a library, or a raw provider error", async () => {
    expect((await call("/api/links", { cookie: ana.cookie, body: { url: "https://private.example/secret-page" } })).status).toBe(201);
    db.sqlite.query("UPDATE links SET title='Secret title'").run();
    meter(ana.userId, "2026-12-01T10:00:00.000Z", { status: "failed" });
    db.sqlite.query("UPDATE usage_events SET link_id=(SELECT id FROM links)").run();
    const text = JSON.stringify(await read(DAY));
    for (const secret of ["private.example", "Secret title", "raw provider error"]) expect(text).not.toContain(secret);
  });

  test.each([
    ["", "no days"],
    ["?from=2026-12-01", "one day missing"],
    ["?from=2026-12-02&to=2026-12-01", "from after to"],
    ["?from=2026-02-30&to=2026-03-01", "a day that does not exist"],
    ["?from=2026-12-01T00:00:00Z&to=2026-12-02", "a time"],
    ["?from=2026-09-01&to=2026-12-02", "93 days"],
  ])("refuses %j (%s)", async (query) => {
    expect((await call(`/api/admin/usage${query}`, { cookie: admin.cookie })).status).toBe(400);
  });

  test("answers for up to 92 days", async () => {
    await read("?from=2026-09-01&to=2026-12-01");
  });

  test("reads the days through an index, not the whole table", () => {
    const plan = db.sqlite.query("EXPLAIN QUERY PLAN SELECT user_id FROM usage_events WHERE created_at>=? AND created_at<?").all("a", "b") as { detail: string }[];
    expect(plan.map((p) => p.detail).join()).toContain("usage_created");
  });
});
