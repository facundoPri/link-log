// FAC-600 slice 1: a write answers with the rows it touched, not the library. Every route that used to end with
// library() is called here on a library of 200 links with tags, evaluations and lens results, and its reply must name
// what changed and stay under 5 KB. A request without the `x-linklog-patch` header (a tab still running the previous
// bundle) keeps getting the whole library.
import { beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import type { FullLibrary as Library, FullLibraryPatch as LibraryPatch } from "../src/types";

const MAX = 5000;
let db: TestD1, env: Env, call: ReturnType<typeof client>, cookie: string;
let ids: string[];

type Reply = LibraryPatch & Record<string, any>;
const send = async (path: string, method = "POST", body: unknown = {}, patch = true) => {
  const res = await call(`/api${path}`, { method, body: method === "GET" ? undefined : body, cookie, headers: patch ? { "x-linklog-patch": "1" } : {} });
  const text = await res.text();
  return { status: res.status, text, bytes: new TextEncoder().encode(text).length, data: JSON.parse(text) as Reply };
};
const ok = async (path: string, method?: string, body?: unknown) => {
  const r = await send(path, method, body);
  expect([path, r.status < 300, r.data.error]).toEqual([path, true, undefined]);
  expect([path, r.bytes < MAX, r.bytes]).toEqual([path, true, r.bytes]);
  return r.data;
};
const idsOf = (r: Reply) => r.links.map((l) => l.id);
const sql = (q: string, ...p: unknown[]) => db.sqlite.query(q).run(...(p as never[]));
const one = <T>(q: string, ...p: unknown[]) => db.sqlite.query(q).get(...(p as never[])) as T;

beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" }));
  call = client(env);
  const session = await testSession(env, "writes@example.test");
  cookie = session.cookie;
  // 200 links, each with three tags, an evaluation per tag and a result for two lenses.
  const urls = Array.from({ length: 200 }, (_, i) => `https://site${i % 20}.example/page/${i}`);
  await send("/import", "POST", { urls: urls.slice(0, 100), tags: ["alpha", "beta", "gamma"] }, false);
  await send("/import", "POST", { urls: urls.slice(100), tags: ["alpha", "beta", "gamma"] }, false);
  const lens = (name: string, type: string, extra: object = {}) => send("/lenses", "POST", { name, type, question: `${name}?`, ...extra }, false);
  await lens("Worth it", "noul");
  await lens("Kind", "choice", { options: [{ key: "a", label: "A" }, { key: "b", label: "B" }] });
  const full = (await send("/library", "GET", undefined, false)).data as unknown as Library;
  ids = full.links.map((l) => l.id);
  const batch = one<{ id: string }>("SELECT id FROM batches LIMIT 1").id;
  for (const l of full.links)
    for (const t of full.tags)
      sql("INSERT OR IGNORE INTO tag_evaluations(link_id,tag_id,probability,threshold,tag_version,description,content_version,model,evaluated_at,batch_id) VALUES(?,?,0.9,0.8,1,'',1,'m','now',?)", l.id, t.id, batch);
  for (const l of full.links) {
    sql("INSERT INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES(?,?,?,1,1,'m','now',?)", l.id, full.lenses.find((x) => x.name === "Worth it")!.id, JSON.stringify({ type: "noul", noul: 0.9 }), batch);
  }
  // Every extraction finished: links are idle and can be tagged, retried and run again.
  sql("UPDATE jobs SET status='done',completed_at='now'");
  sql("UPDATE links SET content_state='ready',status='ready',content_key=NULL");
});

describe("a write replies with what it touched", () => {
  test("saving a link: that link, its new tags and its batch", async () => {
    const r = await ok("/links", "POST", { url: "https://new.example/a", tags: ["delta"] });
    expect(idsOf(r)).toEqual([r.id]);
    expect(r.duplicate).toBe(false);
    expect(r.removed).toEqual([]);
    expect(r.tags!.map((t) => t.name)).toContain("delta");
    expect(r.batches).toHaveLength(1);
    expect(r.lenses).toBeUndefined();
    expect(r.links[0]!.tags.map((t) => t.name)).toEqual(["delta"]);
  });

  test("saving a link already saved moves it and reports the duplicate", async () => {
    const before = one<{ url: string; id: string }>("SELECT id,url FROM links WHERE id=?", ids[5]);
    const r = await ok("/links", "POST", { url: before.url });
    expect(r.duplicate).toBe(true);
    expect(idsOf(r)).toEqual([before.id]);
    expect(r.batches).toBeUndefined();
  });

  test("importing: every link in the request, with the counts the client reads", async () => {
    const existing = one<{ url: string }>("SELECT url FROM links LIMIT 1").url;
    const r = await ok("/import", "POST", { urls: [existing, "https://new.example/b"], tags: ["alpha", "omega"] });
    expect(r.imported).toBe(1);
    expect(r.duplicates).toBe(1);
    expect(r.links).toHaveLength(2);
    expect(r.batches).toHaveLength(1);
    expect(r.tags!.map((t) => t.name)).toContain("omega");
    expect(r.links.every((l) => l.tags.some((t) => t.name === "omega"))).toBe(true);
    const again = await ok("/import", "POST", { urls: ["https://new.example/d"], tags: ["alpha", "omega"] });
    expect(again.tags).toBeUndefined();
  });

  test("tagging a link: that link and the tag list", async () => {
    const r = await ok(`/links/${ids[0]}`, "PATCH", { tags: ["alpha", "epsilon"] });
    expect(idsOf(r)).toEqual([ids[0]!]);
    expect(r.tags!.map((t) => t.name)).toContain("epsilon");
    expect(r.links[0]!.tags.map((t) => t.name).sort()).toEqual(["alpha", "epsilon"]);
    expect(r.batches).toBeUndefined();
    expect(r.lenses).toBeUndefined();
  });

  test("tagging with tags that already exist leaves the tag list out", async () => {
    const r = await ok(`/links/${ids[0]}`, "PATCH", { tags: ["alpha", "beta"] });
    expect(Object.keys(r).sort()).toEqual(["links", "removed"]);
    expect(r.links[0]!.tags.map((t) => t.name).sort()).toEqual(["alpha", "beta"]);
    const saved = await ok("/links", "POST", { url: "https://new.example/known", tags: ["alpha"] });
    expect(saved.tags).toBeUndefined();
  });

  test("dismissing: that link only", async () => {
    sql("UPDATE links SET attention_kind='content',attention_reason='x',attention_at='now' WHERE id=?", ids[1]);
    const r = await ok(`/links/${ids[1]}/dismiss`);
    expect(Object.keys(r).sort()).toEqual(["links", "removed"]);
    expect(r.links[0]!.attention_kind).toBeNull();
    expect(r.removed).toEqual([]);
  });

  test("retrying: the link and the batch it started", async () => {
    const r = await ok(`/links/${ids[2]}/retry`);
    expect(idsOf(r)).toEqual([ids[2]!]);
    expect(r.batchId).toBeString();
    expect(r.batches!.map((b) => b.id)).toEqual([r.batchId]);
    expect(r.links[0]!.processing).toBe(true);
  });

  test("replacing the content, hiding a related link, removing a lens result: that link", async () => {
    const content = await ok(`/links/${ids[3]}/content`, "PUT", { markdown: "# text" });
    expect(idsOf(content)).toEqual([ids[3]!]);
    expect(content.links[0]!.content_state).toBe("ready");
    const hidden = await ok(`/links/${ids[3]}/related-links`, "PUT", { url: "https://rel.example/x", hidden: true });
    expect(idsOf(hidden)).toEqual([ids[3]!]);
    expect(hidden.links[0]!.hidden_related_urls).toEqual(["https://rel.example/x"]);
    const lensId = one<{ id: string }>("SELECT id FROM lenses WHERE name='Worth it'").id;
    const removed = await ok(`/links/${ids[3]}/lenses/${lensId}`, "DELETE");
    expect(idsOf(removed)).toEqual([ids[3]!]);
    expect(removed.links[0]!.lens_results).toEqual([]);
  });

  test("using the preview: that link", async () => {
    sql("UPDATE links SET content_state='failed',content_key=NULL,title='A title',title_source='metadata',description='About it' WHERE id=?", ids[4]);
    const r = await ok(`/links/${ids[4]}/use-preview`);
    expect(idsOf(r)).toEqual([ids[4]!]);
    expect(r.links[0]!.content_key).toBeString();
  });

  test("choosing a transcript language: the link and the batch", async () => {
    sql("UPDATE links SET content_details=? WHERE id=?", JSON.stringify({ transcript: { tracks: [{ languageCode: "en" }] } }), ids[6]);
    const r = await ok(`/links/${ids[6]}/transcript`, "POST", { language: "en" });
    expect(idsOf(r)).toEqual([ids[6]!]);
    expect(r.batches!.map((b) => b.id)).toEqual([r.batchId]);
  });

  test("deleting a link: its id as removed, the cancelled count, and the batches it cancelled jobs in", async () => {
    sql("UPDATE jobs SET status='running' WHERE link_id=?", ids[7]);
    const batch = one<{ batch_id: string }>("SELECT batch_id FROM jobs WHERE link_id=?", ids[7]).batch_id;
    const r = await ok(`/links/${ids[7]}`, "DELETE");
    expect(r.links).toEqual([]);
    expect(r.removed).toEqual([ids[7]!]);
    expect(r.cancelled).toBe(1);
    expect(r.batches!.map((b) => b.id)).toEqual([batch]);
    expect(r.batches![0]!.cancelled).toBe(1);
  });

  test("deleting links in bulk: every deleted id", async () => {
    const r = await ok("/links/delete", "POST", { ids: [ids[8], ids[9], "missing"] });
    expect(r.links).toEqual([]);
    expect(r.removed.sort()).toEqual([ids[8]!, ids[9]!].sort());
    expect(r.deleted.sort()).toEqual([ids[8]!, ids[9]!].sort());
  });

  test("creating, editing and deleting a tag: the tag list, no links", async () => {
    const created = await ok("/tags", "POST", { name: "zeta" });
    expect(created.links).toEqual([]);
    expect(created.tags!.map((t) => t.name)).toContain("zeta");
    const id = created.tags!.find((t) => t.name === "zeta")!.id;
    const edited = await ok(`/tags/${id}`, "PATCH", { name: "zeta2", description: "d", threshold: 0.7 });
    expect(edited.links).toEqual([]);
    expect(edited.tags!.find((t) => t.id === id)).toMatchObject({ name: "zeta2", description: "d", threshold: 0.7, version: 2 });
    const deleted = await ok(`/tags/${id}`, "DELETE");
    expect(deleted.tags!.some((t) => t.id === id)).toBe(false);
    expect(Object.keys(deleted).sort()).toEqual(["links", "removed", "tags"]);
  });

  test("creating, editing and deleting a lens: the lens list, no links", async () => {
    const created = await ok("/lenses", "POST", { name: "Fresh", type: "noul", question: "Fresh?" });
    expect(created.links).toEqual([]);
    const id = created.lenses!.find((l) => l.name === "Fresh")!.id;
    const edited = await ok(`/lenses/${id}`, "PATCH", { name: "Fresher", type: "noul", question: "Fresher?", threshold: 0.6 });
    expect(edited.lenses!.find((l) => l.id === id)).toMatchObject({ name: "Fresher", threshold: 0.6, version: 2 });
    const deleted = await ok(`/lenses/${id}`, "DELETE");
    expect(deleted.lenses!.some((l) => l.id === id)).toBe(false);
    expect(deleted.tags).toBeUndefined();
  });

  test("starting a batch: the links in it and the batch, with what was skipped", async () => {
    sql("UPDATE links SET content_key='k',content_state='ready' WHERE id=?", ids[10]);
    const r = await ok("/batches", "POST", { kind: "autotag", ids: [ids[10], ids[12]] });
    expect(idsOf(r)).toEqual([ids[10]!]);
    expect(r.skipped).toEqual([ids[12]!]);
    expect(r.batches!.map((b) => b.id)).toEqual([r.batchId]);
    expect(r.batches![0]!.total).toBe(1);
  });

  test("retrying a batch, cancelling a job and cancelling a batch", async () => {
    sql("UPDATE links SET content_key='k' WHERE id=?", ids[13]);
    const started = await ok("/batches", "POST", { kind: "autotag", ids: [ids[13]] });
    sql("UPDATE jobs SET status='failed',step='Jev failed',error='x' WHERE batch_id=?", started.batchId);
    const retried = await ok(`/batches/${started.batchId}/retry`, "POST", {});
    expect(idsOf(retried)).toEqual([ids[13]!]);
    expect(retried.batches!.map((b) => b.id)).toEqual([retried.batchId]);

    const job = one<{ id: string; batch_id: string }>("SELECT id,batch_id FROM jobs WHERE batch_id=? AND status='queued' LIMIT 1", retried.batchId);
    const cancelledJob = await ok(`/jobs/${job.id}`, "DELETE");
    expect(idsOf(cancelledJob)).toEqual([ids[13]!]);
    expect(cancelledJob.batches!.map((b) => b.id)).toContain(job.batch_id);
    expect(cancelledJob.from).toBe("queued");

    const again = await ok("/batches", "POST", { kind: "autotag", ids: [ids[13]] });
    const cancelled = await ok(`/batches/${again.batchId}`, "DELETE");
    expect(cancelled.batches!.map((b) => b.id)).toContain(again.batchId);
    expect(cancelled.cancelled).toBe(1);
    expect(idsOf(cancelled)).toEqual([ids[13]!]);
  });

  test("saving tabs from Browser: the results, the links and the batch", async () => {
    const r = await ok("/browser/save", "POST", { urls: ["https://tab.example/1", "https://tab.example/2"] });
    expect(r.results).toHaveLength(2);
    expect(r.links).toHaveLength(2);
    expect(r.batches).toHaveLength(1);
  });
});

describe("the previous bundle", () => {
  test("a write without the header still answers with the whole library", async () => {
    const r = await send(`/links/${ids[0]}`, "PATCH", { tags: ["alpha"] }, false);
    expect(r.status).toBe(200);
    expect(r.data.links).toHaveLength(200);
    expect(r.data.capabilities).toBeDefined();
    expect(r.data.removed).toBeUndefined();
  });

  test("GET /library is always the whole library", async () => {
    const r = await send("/library", "GET");
    expect(r.data.links).toHaveLength(200);
    expect(r.data.capabilities).toBeDefined();
  });
});
