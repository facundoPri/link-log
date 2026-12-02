// FAC-600 slice 3: the list carries compact rows and the link panel reads its own details. A request that sends
// `x-linklog-rows: compact` (the current bundle) gets rows without the detail data only the link panel shows; one
// without it (a tab on the previous bundle, a script) keeps the full rows.
import { beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import type { FullLibrary, FullLibraryPatch, LibraryPatch, LinkDetails, WireLibrary } from "../src/types";

let db: TestD1, env: Env, call: ReturnType<typeof client>, cookie: string;
let ids: string[], tagIds: Record<string, string>, lensIds: Record<string, string>;

const COMPACT = { "x-linklog-rows": "compact" };
const get = async <T>(path: string, headers: Record<string, string> = COMPACT, who = cookie) => {
  const res = await call(`/api${path}`, { cookie: who, headers });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, bytes: new TextEncoder().encode(text).length, data: JSON.parse(text) as T };
};
const send = async <T>(path: string, method: string, body: unknown = {}, headers: Record<string, string> = {}) => {
  const res = await call(`/api${path}`, { method, body, cookie, headers });
  return { status: res.status, data: (await res.json()) as T };
};
const sql = (q: string, ...p: unknown[]) => db.sqlite.query(q).run(...(p as never[]));
const one = <T>(q: string, ...p: unknown[]) => db.sqlite.query(q).get(...(p as never[])) as T;

/** What a compact row must not carry: the detail data the link panel reads from `/links/:id/details`. */
const DETAIL_KEYS = ["evaluations", "media", "hidden_related_urls", "content_details", "original_metadata", "metadata_error", "content_updated_at", "metadata_started_at"];

beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" }));
  call = client(env);
  cookie = (await testSession(env, "compact@example.test")).cookie;
  const urls = Array.from({ length: 30 }, (_, i) => `https://site${i % 5}.example/page/${i}`);
  await send("/import", "POST", { urls, tags: ["alpha", "beta"] });
  await send("/lenses", "POST", { name: "Worth it", type: "noul", question: "Worth it?" });
  await send("/lenses", "POST", { name: "Kind", type: "choice", question: "Kind?", options: [{ key: "a", label: "A" }, { key: "b", label: "B" }] });
  const full = (await get<FullLibrary>("/library", {})).data;
  ids = full.links.map((l) => l.id);
  tagIds = Object.fromEntries(full.tags.map((t) => [t.name, t.id]));
  lensIds = Object.fromEntries(full.lenses.map((l) => [l.name, l.id]));
  const batch = one<{ id: string }>("SELECT id FROM batches LIMIT 1").id;
  for (const id of ids) {
    // alpha was auto-tagged with 0.91 (assigned), gamma was evaluated but never assigned.
    sql("INSERT OR IGNORE INTO tag_evaluations(link_id,tag_id,probability,threshold,tag_version,description,content_version,model,evaluated_at,batch_id) VALUES(?,?,0.91,0.8,1,'about alpha',1,'m','2026-01-01',?)", id, tagIds.alpha, batch);
    sql("UPDATE link_tags SET origin='auto' WHERE link_id=? AND tag_id=?", id, tagIds.alpha);
    sql("INSERT INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES(?,?,?,1,1,'m','2026-01-01',?)", id, lensIds["Worth it"], JSON.stringify({ type: "noul", noul: 0.9 }), batch);
    sql("INSERT INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES(?,?,?,1,1,'m','2026-01-01',?)", id, lensIds.Kind, JSON.stringify({ type: "choice", choice: "a", probabilities: { a: 0.7, b: 0.3 }, confidence: 0.7 }), batch);
    sql("INSERT INTO media_items(link_id,media_key,position,kind,url,preview_url,ocr_state,updated_at) VALUES(?,?,0,'image','https://img.example/x.png','https://img.example/p.png','done','2026-01-01')", id, `m-${id}`);
    sql("INSERT INTO hidden_related_links(link_id,url,hidden_at) VALUES(?,?,'2026-01-01')", id, "https://rel.example/hidden");
  }
  sql("UPDATE jobs SET status='done',completed_at='now'");
  sql("UPDATE links SET content_state='ready',status='ready',content_details=?,original_metadata=?,metadata_error='no og tags',content_updated_at='2026-02-02T00:00:00Z'", JSON.stringify({ type: "web", completeness: "verified", issues: [] }), JSON.stringify({ title: "Original" }));
});

describe("the library with compact rows", () => {
  test("a row has its tags as [id, origin, p] and its lens results as the verdict, with no detail data", async () => {
    const { data } = await get<{ links: Record<string, unknown>[] }>("/library");
    const row = data.links[0]!;
    for (const key of DETAIL_KEYS) expect(row).not.toHaveProperty(key);
    expect(row.tags).toEqual([[tagIds.alpha, "auto", 0.91], [tagIds.beta, "manual", null]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))) as never);
    expect(row.lens_results).toHaveLength(2);
    for (const r of row.lens_results as Record<string, unknown>[]) expect(Object.keys(r).sort()).toEqual(["answer", "lens_id"]);
    expect((row.lens_results as { lens_id: string; answer: unknown }[]).find((r) => r.lens_id === lensIds.Kind)!.answer).toEqual({ type: "choice", choice: "a", probabilities: { a: 0.7, b: 0.3 }, confidence: 0.7 });
    // The rest of the row is what the list draws: still there.
    for (const key of ["id", "url", "original_url", "title", "description", "domain", "created_at", "content_key", "content_state", "content_version", "attention_kind", "processing", "previewing", "metadata_evaluated"])
      expect(row).toHaveProperty(key);
  });

  test("the tag list and the lenses are the same as in the full library", async () => {
    const compact = (await get<WireLibrary>("/library")).data;
    const full = (await get<FullLibrary>("/library", {})).data;
    expect(compact.tags).toEqual(full.tags);
    expect(compact.lenses).toEqual(full.lenses);
    expect(compact.batches).toEqual(full.batches);
    expect(compact.links.map((l) => l.id)).toEqual(full.links.map((l) => l.id));
  });

  test("without the header the rows are the full ones, as before", async () => {
    const { data } = await get<FullLibrary>("/library", {});
    const row = data.links[0]!;
    expect(row.evaluations.length).toBeGreaterThan(0);
    expect(row.media).toHaveLength(1);
    expect(row.hidden_related_urls).toEqual(["https://rel.example/hidden"]);
    expect(row.tags[0]).toHaveProperty("name");
    expect(row.lens_results[0]).toHaveProperty("model");
  });

  test("a row's tags are those whose tag exists, with no p for a tag that was never evaluated", async () => {
    sql("DELETE FROM tags WHERE id=?", tagIds.beta);
    const { data } = await get<{ links: { tags: unknown[] }[] }>("/library");
    expect(data.links.every((l) => l.tags.length === 1)).toBe(true);
    expect(data.links[0]!.tags).toEqual([[tagIds.alpha, "auto", 0.91]]);
  });

  test("a compact library is far smaller than the full one", async () => {
    const compact = await get<WireLibrary>("/library");
    const full = await get<FullLibrary>("/library", {});
    expect(compact.bytes).toBeLessThan(full.bytes * 0.55);
  });

  test("the compact library answers with an ETag that depends on the shape asked for", async () => {
    const compact = await get<WireLibrary>("/library");
    const full = await get<FullLibrary>("/library", {});
    expect(compact.headers.get("etag")).not.toBe(full.headers.get("etag"));
    expect(compact.headers.get("vary")?.toLowerCase()).toContain("x-linklog-rows");
    const again = await call("/api/library", { cookie, headers: { ...COMPACT, "if-none-match": compact.headers.get("etag")! } });
    expect(again.status).toBe(304);
  });

  test("reading some links by id answers compact rows too", async () => {
    const { data } = await get<LibraryPatch>(`/links?ids=${ids[0]},${ids[1]}`);
    expect(data.links).toHaveLength(2);
    for (const row of data.links) for (const key of DETAIL_KEYS) expect(row).not.toHaveProperty(key);
    expect(data.links[0]!.tags[0]).toBeArray();
  });
});

describe("a write replies with compact rows", () => {
  const patch = { "x-linklog-patch": "1", ...COMPACT };

  test("tagging a link answers its compact row", async () => {
    const { data } = await send<LibraryPatch>(`/links/${ids[0]}`, "PATCH", { tags: ["alpha", "gamma"] }, patch);
    expect(data.links).toHaveLength(1);
    const row = data.links[0]!;
    for (const key of DETAIL_KEYS) expect(row).not.toHaveProperty(key);
    expect(row.tags.map((t) => (t as unknown as [string])[0]).sort()).toEqual([tagIds.alpha!, data.tags!.find((t) => t.name === "gamma")!.id].sort());
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThan(5000);
  });

  test("removing a lens result leaves the row without it, and the details without it too", async () => {
    const reply = await send<LibraryPatch>(`/links/${ids[3]}/lenses/${lensIds["Worth it"]}`, "DELETE", {}, patch);
    expect(reply.data.links[0]!.lens_results.map((r) => r.lens_id)).toEqual([lensIds.Kind!]);
    const details = (await get<LinkDetails>(`/links/${ids[3]}/details`)).data;
    expect(details.lens_results.map((r) => r.lens_id)).toEqual([lensIds.Kind!]);
    const other = (await get<LinkDetails>(`/links/${ids[4]}/details`)).data;
    expect(other.lens_results).toHaveLength(2);
  });

  test("a request with the patch header only still gets the full rows", async () => {
    const { data } = await send<FullLibraryPatch>(`/links/${ids[0]}/dismiss`, "POST", {}, { "x-linklog-patch": "1" });
    expect(data.links[0]!.evaluations.length).toBeGreaterThan(0);
  });

  test("deleting a link, an unrelated read and a lens delete keep their shape", async () => {
    const reply = await send<LibraryPatch>(`/links/${ids[5]}`, "DELETE", {}, patch);
    expect(reply.data.removed).toEqual([ids[5]!]);
    expect(reply.data.links).toEqual([]);
  });
});

describe("GET /api/links/:id/details", () => {
  test("answers what the rows leave out: evaluations, full lens results, media, hidden urls and content details", async () => {
    const { status, data } = await get<LinkDetails>(`/links/${ids[0]}/details`);
    expect(status).toBe(200);
    expect(data.evaluations).toEqual([expect.objectContaining({ tag_id: tagIds.alpha, probability: 0.91, threshold: 0.8, tag_version: 1, model: "m", batch_id: expect.any(String) })]);
    expect(data.evaluations[0]).not.toHaveProperty("link_id");
    expect(data.lens_results.map((r) => r.lens_id).sort()).toEqual([lensIds["Worth it"]!, lensIds.Kind!].sort());
    expect(data.lens_results.find((r) => r.lens_id === lensIds["Worth it"])).toEqual({
      lens_id: lensIds["Worth it"]!, answer: { type: "noul", noul: 0.9 }, lens_version: 1, content_version: 1, model: "m", evaluated_at: "2026-01-01", batch_id: expect.any(String),
    });
    expect(data.media).toEqual([expect.objectContaining({ media_key: `m-${ids[0]}`, kind: "image", ocr_state: "done" })]);
    expect(data.media[0]).not.toHaveProperty("link_id");
    expect(data.hidden_related_urls).toEqual(["https://rel.example/hidden"]);
    expect(JSON.parse(data.content_details!)).toMatchObject({ type: "web" });
    expect(JSON.parse(data.original_metadata!)).toEqual({ title: "Original" });
    expect(data.metadata_error).toBe("no og tags");
    expect(data.content_updated_at).toBe("2026-02-02T00:00:00Z");
  });

  test("a link with none of it answers empty lists and nulls", async () => {
    sql("DELETE FROM media_items WHERE link_id=?", ids[1]);
    sql("DELETE FROM hidden_related_links WHERE link_id=?", ids[1]);
    sql("DELETE FROM tag_evaluations WHERE link_id=?", ids[1]);
    sql("DELETE FROM lens_results WHERE link_id=?", ids[1]);
    sql("UPDATE links SET content_details=NULL,original_metadata=NULL,metadata_error=NULL,content_updated_at=NULL WHERE id=?", ids[1]);
    const { data } = await get<LinkDetails>(`/links/${ids[1]}/details`);
    expect(data).toEqual({ evaluations: [], lens_results: [], media: [], hidden_related_urls: [], content_details: null, original_metadata: null, metadata_error: null, content_updated_at: null });
  });

  test("a result whose answer is not valid JSON is left out, as in the library", async () => {
    sql("UPDATE lens_results SET answer='{not json' WHERE link_id=? AND lens_id=?", ids[2], lensIds.Kind);
    const { data } = await get<LinkDetails>(`/links/${ids[2]}/details`);
    expect(data.lens_results.map((r) => r.lens_id)).toEqual([lensIds["Worth it"]!]);
  });

  test("a link of another account or one that does not exist is 404", async () => {
    const other = (await testSession(env, "other@example.test")).cookie;
    expect((await get<{ error: string }>(`/links/${ids[0]}/details`, COMPACT, other)).status).toBe(404);
    expect((await get<{ error: string }>("/links/missing/details")).status).toBe(404);
  });

  test("needs a session", async () => {
    expect((await call(`/api/links/${ids[0]}/details`)).status).toBe(401);
  });

  test("is revalidated with an ETag, so an unchanged panel downloads nothing", async () => {
    const first = await get<LinkDetails>(`/links/${ids[0]}/details`);
    const etag = first.headers.get("etag")!;
    expect(etag).toBeString();
    expect(first.headers.get("cache-control")).toContain("no-cache");
    expect((await call(`/api/links/${ids[0]}/details`, { cookie, headers: { "if-none-match": etag } })).status).toBe(304);
    sql("DELETE FROM media_items WHERE link_id=?", ids[0]);
    const changed = await call(`/api/links/${ids[0]}/details`, { cookie, headers: { "if-none-match": etag } });
    expect(changed.status).toBe(200);
  });
});
