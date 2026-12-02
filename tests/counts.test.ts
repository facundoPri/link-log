// FAC-600 slice 1: GET /api/counts answers the sidebar's numbers for the whole library in under 5 KB. Each number is
// compared with what the client used to count from the full library, and one owner's counts never see another's.
import { beforeEach, expect, test } from "bun:test";
import { lensBucket, lensSelectedKeys } from "@linklog/browser-protocol";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import type { Counts, FullLibrary } from "../src/types";

let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: { userId: string; cookie: string }, B: { userId: string; cookie: string };

const get = async (path: string, who: { cookie: string }) => {
  const res = await call(`/api${path}`, { cookie: who.cookie });
  const text = await res.text();
  return { status: res.status, bytes: text.length, data: JSON.parse(text) };
};
const write = async (path: string, who: { cookie: string }, body: unknown = {}, method = "POST") =>
  (await call(`/api${path}`, { method, body, cookie: who.cookie, headers: { "x-linklog-patch": "1" } })).json() as Promise<any>;

/** What the sidebar counted on the client before this endpoint (libraryCounts, tagCounts, LensHeader). */
function expected(lib: FullLibrary): Counts {
  const tags: Counts["tags"] = {};
  for (const l of lib.links) for (const t of l.tags) tags[t.id] = (tags[t.id] ?? 0) + 1;
  const lenses: Counts["lenses"] = {};
  for (const lens of lib.lenses) {
    const results = lib.links.flatMap((l) => l.lens_results.filter((r) => r.lens_id === lens.id));
    if (!results.length) continue;
    const buckets: Record<string, number> = {};
    const add = (k: string) => (buckets[k] = (buckets[k] ?? 0) + 1);
    for (const r of results) {
      if (lens.type === "noul" || lens.type === "choice") add(lensBucket(lens, r));
      else if (lens.type === "multi") {
        const keys = lensSelectedKeys(lens, r);
        if (!keys.length) add("none");
        for (const k of keys) add(k);
      }
    }
    lenses[lens.id] = { total: results.length, buckets };
  }
  return {
    all: lib.links.length,
    untagged: lib.links.filter((l) => !l.tags.length).length,
    attention: lib.links.filter((l) => l.attention_kind !== null).length,
    tags,
    lenses,
  };
}

async function seed(who: typeof A, prefix: string, n: number) {
  const urls = Array.from({ length: n }, (_, i) => `https://${prefix}${i % 5}.example/p/${i}`);
  await write("/import", who, { urls: urls.slice(0, Math.ceil(n / 2)), tags: ["red", "blue"] });
  await write("/import", who, { urls: urls.slice(Math.ceil(n / 2)), tags: ["red"] });
  await write("/import", who, { urls: [`https://${prefix}-bare.example/x`] });
  const mk = (name: string, type: string, extra: object = {}) => write("/lenses", who, { name, type, question: `${name}?`, ...extra });
  await mk("Worth", "noul");
  await mk("Kind", "choice", { options: [{ key: "a", label: "A" }, { key: "b", label: "B" }] });
  await mk("Topics", "multi", { options: [{ key: "x", label: "X" }, { key: "y", label: "Y" }] });
  await mk("Depth", "score", { levels: [{ label: "low" }, { label: "mid" }, { label: "high" }] });
  const lib = (await get("/library", who)).data as FullLibrary;
  const batch = db.sqlite.query("SELECT id FROM batches WHERE user_id=? LIMIT 1").get(who.userId) as { id: string };
  const byName = Object.fromEntries(lib.lenses.map((l) => [l.name, l.id]));
  lib.links.forEach((l, i) => {
    const put = (lens: string, answer: object) =>
      db.sqlite.query("INSERT INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES(?,?,?,1,1,'m','now',?)")
        .run(l.id, byName[lens]!, JSON.stringify(answer), batch.id);
    if (i % 2 === 0) put("Worth", { type: "noul", noul: [0.95, 0.6, 0.1][i % 3]! });
    if (i % 3 === 0) put("Kind", { type: "choice", choice: i % 6 === 0 ? "a" : "other", probabilities: {}, confidence: 1 });
    if (i % 4 === 0) put("Topics", { type: "multi", probabilities: { x: i % 8 === 0 ? 0.9 : 0.1, y: i % 12 === 0 ? 0.9 : 0.2 } });
    if (i % 5 === 0) put("Depth", { type: "score", score: 1, confidence: 1, probabilities: {}, legend: {} });
  });
  db.sqlite.query("UPDATE links SET attention_kind='content',attention_reason='x',attention_at='now' WHERE user_id=? AND rowid%7=0").run(who.userId);
}

beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" }));
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
});

test("each count equals what the full library gives, in under 5 KB", async () => {
  await seed(A, "a", 60);
  const lib = (await get("/library", A)).data as FullLibrary;
  const counts = await get("/counts", A);
  expect(counts.status).toBe(200);
  expect(counts.bytes).toBeLessThan(5000);
  expect(counts.data).toEqual(expected(lib));
  expect(counts.data.all).toBe(61);
  expect(counts.data.untagged).toBe(1);
  expect(counts.data.attention).toBeGreaterThan(0);
  expect(Object.keys(counts.data.lenses)).toHaveLength(4);
  expect(counts.data.lenses[lib.lenses.find((l) => l.name === "Topics")!.id].buckets.none).toBeGreaterThan(0);
});

test("an empty library counts zero", async () => {
  expect((await get("/counts", A)).data).toEqual({ all: 0, untagged: 0, attention: 0, tags: {}, lenses: {} });
});

test("one owner's counts never include another's links, tags or lens results", async () => {
  await seed(A, "a", 30);
  await seed(B, "b", 12);
  const libA = (await get("/library", A)).data as FullLibrary;
  const libB = (await get("/library", B)).data as FullLibrary;
  const a = (await get("/counts", A)).data as Counts, b = (await get("/counts", B)).data as Counts;
  expect(a).toEqual(expected(libA));
  expect(b).toEqual(expected(libB));
  expect(a.all).toBe(31);
  expect(b.all).toBe(13);
  const text = JSON.stringify(a);
  for (const id of [...libB.tags.map((t) => t.id), ...libB.lenses.map((l) => l.id)]) expect(text).not.toContain(id);
});

test("counts follow a write: dismissing, tagging and deleting move them", async () => {
  await seed(A, "a", 20);
  const before = (await get("/counts", A)).data as Counts;
  const lib = (await get("/library", A)).data as FullLibrary;
  const flagged = lib.links.find((l) => l.attention_kind)!;
  await write(`/links/${flagged.id}/dismiss`, A);
  const bare = lib.links.find((l) => !l.tags.length)!;
  await write(`/links/${bare.id}`, A, { tags: ["red"] }, "PATCH");
  await write(`/links/${lib.links[0]!.id}`, A, {}, "DELETE");
  const after = (await get("/counts", A)).data as Counts;
  expect(after.attention).toBeLessThan(before.attention + 1);
  expect(after.untagged).toBe(before.untagged - 1);
  expect(after.all).toBe(before.all - 1);
  expect(after).toEqual(expected((await get("/library", A)).data));
});

test("without a session the counts are refused", async () => {
  const res = await call("/api/counts");
  expect(res.status).toBe(401);
});
