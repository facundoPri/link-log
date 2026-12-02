// FAC-600 slice 2: what the Worker answers to a poll. While work runs the page asks `GET /api/batches?active` (the
// active batches, plus the ones it already knew were active, so it sees them finish) and, when a job settles,
// `GET /api/links?ids=` for just those links. The reads that stay big (library, counts, the jobs of a batch) carry an
// ETag, and a request that sends it back gets a 304 with no body.
import { beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import type { Batch, LibraryPatch } from "../src/types";

let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: { userId: string; cookie: string }, B: { userId: string; cookie: string };

const get = async (path: string, who: { cookie: string }, headers: Record<string, string> = {}) => {
  const res = await call(`/api${path}`, { cookie: who.cookie, headers });
  const text = await res.text();
  return { res, status: res.status, text, bytes: new TextEncoder().encode(text).length, data: text ? JSON.parse(text) : null };
};
const post = async (path: string, who: { cookie: string }, body: unknown = {}) =>
  (await call(`/api${path}`, { method: "POST", body, cookie: who.cookie, headers: { "x-linklog-patch": "1" } })).json() as Promise<any>;
const sql = (q: string, ...p: unknown[]) => db.sqlite.query(q).run(...(p as never[]));

beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" }));
  call = client(env);
  A = await testSession(env, "poll-a@example.test");
  B = await testSession(env, "poll-b@example.test");
});

/** Saves links as the owner, which starts one batch of queued jobs. Returns the batch and the link ids. */
async function save(who: typeof A, urls: string[]) {
  const r = await post("/import", who, { urls });
  return { batchId: r.batches[0].id as string, ids: r.links.map((l: { id: string }) => l.id) as string[] };
}

describe("GET /api/batches?active", () => {
  test("lists the owner's batches with active jobs, in the library's shape, in under 1 KB per batch", async () => {
    const one = await save(A, ["https://a.example/1", "https://a.example/2"]);
    const r = await get("/batches?active", A);
    expect(r.status).toBe(200);
    const batches = r.data.batches as Batch[];
    expect(batches.map((b) => b.id)).toEqual([one.batchId]);
    expect(batches[0]).toMatchObject({ kind: expect.any(String), total: 2, active: 2, done: 0, failed: 0, cancelled: 0, waiting: 0 });
    const full = (await get("/library", A)).data.batches as Batch[];
    expect(batches[0]).toEqual(full.find((b) => b.id === one.batchId)!);
    expect(r.bytes).toBeLessThan(1500);
  });

  test("leaves out a batch whose jobs all settled, unless the page names it in ids", async () => {
    const one = await save(A, ["https://a.example/1"]);
    const other = await save(A, ["https://a.example/2"]);
    sql("UPDATE jobs SET status='done',completed_at='now' WHERE batch_id=?", one.batchId);
    expect((await get("/batches?active", A)).data.batches.map((b: Batch) => b.id)).toEqual([other.batchId]);
    const named = (await get(`/batches?active&ids=${one.batchId}`, A)).data.batches as Batch[];
    expect(named.map((b) => b.id).sort()).toEqual([one.batchId, other.batchId].sort());
    expect(named.find((b) => b.id === one.batchId)).toMatchObject({ active: 0, done: 1 });
  });

  test("never lists another owner's batch, named or active", async () => {
    const mine = await save(A, ["https://a.example/1"]);
    const theirs = await save(B, ["https://b.example/1"]);
    sql("UPDATE jobs SET status='done',completed_at='now' WHERE batch_id=?", theirs.batchId);
    const r = await get(`/batches?active&ids=${theirs.batchId}`, A);
    expect(r.data.batches.map((b: Batch) => b.id)).toEqual([mine.batchId]);
    expect((await get("/batches?active", B)).data.batches).toEqual([]);
  });

  test("answers an empty list when nothing runs and needs a session", async () => {
    expect((await get("/batches?active", A)).data).toEqual({ batches: [] });
    const anonymous = await call("/api/batches?active");
    expect(anonymous.status).toBe(401);
  });

  test("ignores more than 30 named ids instead of failing", async () => {
    const ids = Array.from({ length: 80 }, (_, i) => `nope-${i}`).join();
    const r = await get(`/batches?active&ids=${ids}`, A);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ batches: [] });
  });
});

describe("GET /api/links?ids=", () => {
  test("answers the named links as the library has them, and the ids that no longer exist as removed", async () => {
    const { ids } = await save(A, ["https://a.example/1", "https://a.example/2", "https://a.example/3"]);
    const r = await get(`/links?ids=${ids[0]},${ids[2]},gone`, A);
    expect(r.status).toBe(200);
    const patch = r.data as LibraryPatch;
    expect(patch.links.map((l) => l.id).sort()).toEqual([ids[0]!, ids[2]!].sort());
    expect(patch.removed).toEqual(["gone"]);
    const full = (await get("/library", A)).data.links as { id: string }[];
    for (const l of patch.links) expect(l).toEqual(full.find((x) => x.id === l.id)as never);
    expect(Object.keys(patch).sort()).toEqual(["links", "removed"]);
  });

  test("never answers another owner's link: it reads as removed", async () => {
    const theirs = await save(B, ["https://b.example/1"]);
    const r = await get(`/links?ids=${theirs.ids[0]}`, A);
    expect(r.data).toEqual({ links: [], removed: [theirs.ids[0]] });
  });

  test("takes at most 100 ids and at least one", async () => {
    const many = Array.from({ length: 101 }, (_, i) => `id-${i}`).join();
    expect((await get(`/links?ids=${many}`, A)).status).toBe(400);
    expect((await get("/links?ids=", A)).status).toBe(400);
    // Without `ids` it is the paged list (FAC-599, tests/paged-links.test.ts), not a reload.
    expect((await get("/links", A)).status).toBe(200);
    const hundred = Array.from({ length: 100 }, (_, i) => `id-${i}`).join();
    expect((await get(`/links?ids=${hundred}`, A)).status).toBe(200);
  });
});

describe("ETag and 304", () => {
  const READS = ["/library", "/counts", "/batches?active"];

  test("a read answers an ETag and may be revalidated, not stored without asking", async () => {
    const { batchId } = await save(A, ["https://a.example/1"]);
    for (const path of [...READS, `/batches/${batchId}`]) {
      const r = await get(path, A);
      expect([path, r.status]).toEqual([path, 200]);
      expect([path, /^"[0-9a-f]{16,}"$/.test(r.res.headers.get("etag") ?? "")]).toEqual([path, true]);
      const control = r.res.headers.get("cache-control") ?? "";
      expect([path, control.includes("no-cache"), control.includes("private"), control.includes("no-store")]).toEqual([path, true, true, false]);
    }
  });

  test("the same state answers 304 with no body to the ETag it sent", async () => {
    const { batchId } = await save(A, ["https://a.example/1"]);
    for (const path of [...READS, `/batches/${batchId}`]) {
      const first = await get(path, A);
      const etag = first.res.headers.get("etag")!;
      const second = await get(path, A, { "if-none-match": etag });
      expect([path, second.status, second.text]).toEqual([path, 304, ""]);
      expect(second.res.headers.get("etag")).toBe(etag);
      // A weak validator (a proxy that recompressed the body) and a list of them match too.
      expect((await get(path, A, { "if-none-match": `W/${etag}` })).status).toBe(304);
      expect((await get(path, A, { "if-none-match": `"other", ${etag}` })).status).toBe(304);
      expect((await get(path, A, { "if-none-match": "*" })).status).toBe(304);
    }
  });

  test("a change answers 200 with a new ETag", async () => {
    const { batchId, ids } = await save(A, ["https://a.example/1"]);
    const reads = [...READS, `/batches/${batchId}`];
    const before = await Promise.all(reads.map((p) => get(p, A)));
    sql("UPDATE jobs SET status='done',completed_at='now' WHERE batch_id=?", batchId);
    sql("UPDATE links SET title='Renamed' WHERE id=?", ids[0]);
    sql("INSERT INTO tags(id,user_id,name,description,threshold,version) VALUES('t1',?,'t','',0.8,1)", A.userId);
    sql("INSERT INTO link_tags(link_id,tag_id,origin) VALUES(?, 't1','manual')", ids[0]);
    for (const [i, path] of reads.entries()) {
      const r = await get(path, A, { "if-none-match": before[i]!.res.headers.get("etag")! });
      // `/batches?active` loses the batch that settled; the counts and the library change too.
      expect([path, r.status, r.res.headers.get("etag") !== before[i]!.res.headers.get("etag")]).toEqual([path, 200, true]);
    }
  });

  // The ETag names a body, so two owners whose answers are the same bytes would match; here theirs differ.
  test("another owner's ETag never matches", async () => {
    await save(A, ["https://a.example/1"]);
    await save(B, ["https://b.example/1", "https://b.example/2"]);
    for (const path of READS) {
      const a = await get(path, A);
      const b = await get(path, B, { "if-none-match": a.res.headers.get("etag")! });
      expect([path, b.status]).toEqual([path, 200]);
    }
  });

  test("a 304 still needs a session", async () => {
    const first = await get("/library", A);
    const res = await call("/api/library", { headers: { "if-none-match": first.res.headers.get("etag")! } });
    expect(res.status).toBe(401);
  });
});
