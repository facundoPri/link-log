// FAC-599 infinite scroll, PR A: the server answers the library list a page at a time (`GET /api/links`), with the ids
// for "select all" (`GET /api/links/ids`), a lens's verdicts, the domain list and a saved-URL lookup. The core check:
// on the perf seed plus edge cases, every page concatenated gives the same links in the same order as the client's
// filter (`filterLinks`, what App.tsx runs today), for each filter, search and sort.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lensBucket, lensSelectedKeys } from "@linklog/browser-protocol";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { expect429, setUsed, stayInsideWindows } from "./support/quota";
import { testSession } from "./support/auth.test-instance";
import { hydrateLibrary } from "../src/library";
import { filterLinks, type LinkFilters } from "../src/linkFilter";
import type { DomainCount, Lens, LensVerdict, WholeLibrary, LinkIds, LinkPage, SavedUrl, WireLibrary, WireLink } from "../src/types";

type Who = { userId: string; cookie: string };
type Call = ReturnType<typeof client>;
/** A combination of what the list filters by, in the user's words: tag and lens names, not ids. */
type Case = {
  q?: string;
  tags?: string[];
  domains?: string[];
  context?: "with" | "without";
  view?: "untagged" | "attention";
  lens?: { name: string; filter?: string[]; min?: number; scoreSort?: boolean };
  asc?: boolean;
  limit?: number;
};

const COMPACT = { "x-linklog-rows": "compact" };
const getJson = async <T>(call: Call, path: string, who: Who) => {
  const res = await call(path, { cookie: who.cookie, headers: COMPACT });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};
const readLibrary = async (call: Call, who: Who): Promise<WholeLibrary> => hydrateLibrary(await getJson<WireLibrary>(call, "/api/library", who));
const lensOf = (lib: WholeLibrary, name: string) => lib.lenses.find((l) => l.name === name) ?? (() => { throw new Error(`No lens ${name}`); })();
const tagIdOf = (lib: WholeLibrary, name: string) => lib.tags.find((t) => t.name === name)?.id ?? (() => { throw new Error(`No tag ${name}`); })();

/** The query string the server reads for a case (no cursor, no limit). */
function paramsOf(lib: WholeLibrary, c: Case) {
  const p = new URLSearchParams();
  if (c.q !== undefined) p.set("q", c.q);
  if (c.tags?.length) p.set("tags", c.tags.map((n) => tagIdOf(lib, n)).join(","));
  if (c.domains?.length) p.set("domain", c.domains.join(","));
  if (c.context) p.set("context", c.context);
  if (c.view) p.set("view", c.view);
  if (c.lens) p.set("view", `lens:${lensOf(lib, c.lens.name).id}`);
  if (c.asc) p.set("asc", "1");
  return p;
}

/** What the client shows today for a case: App.tsx's filter over the whole library. */
function clientIds(lib: WholeLibrary, c: Case) {
  const activeLens = c.lens ? lensOf(lib, c.lens.name) : null;
  const filters: LinkFilters = {
    query: c.q ?? "",
    domainFilter: c.domains ?? [],
    context: c.context ?? "any",
    view: activeLens ? { kind: "lens", id: activeLens.id } : (c.view ?? "all"),
    tagIds: (c.tags ?? []).map((n) => tagIdOf(lib, n)),
    ascending: !!c.asc,
    activeLens,
    lensFilter: new Set(c.lens?.filter ?? []),
    lensMinLevel: c.lens?.min ?? null,
    lensScoreSort: !!c.lens?.scoreSort,
  };
  return filterLinks(lib.links, filters).map((l) => l.id);
}

/** Every page of `GET /api/links`, followed through `next` until it is null. */
async function allPages(call: Call, who: Who, params: URLSearchParams, limit = 50) {
  const links: WireLink[] = [];
  let total: number | null = null;
  let cursor: string | null = null;
  let requests = 0;
  do {
    const p = new URLSearchParams(params);
    p.set("limit", String(limit));
    if (cursor) p.set("cursor", cursor);
    const page = await getJson<LinkPage>(call, `/api/links?${p}`, who);
    expect(page.links.length).toBeLessThanOrEqual(limit);
    // A page with a next cursor is full; an empty page only answers an empty list.
    if (page.next) expect(page.links.length).toBe(limit);
    if (!page.links.length) expect(requests).toBe(0);
    links.push(...page.links);
    // Only the first page counts the matches; a page after a cursor answers null and the client keeps the first one.
    if (requests === 0) expect(typeof page.total).toBe("number");
    else expect(page.total).toBeNull();
    if (requests === 0) total = page.total;
    cursor = page.next;
    if (++requests > 5000) throw new Error("The cursor never ended.");
  } while (cursor);
  return { links, ids: links.map((l) => l.id), total, requests };
}

/**
 * A lens view as PR B builds it: the server's list narrowed to the lens (`view=lens:<id>`), then the verdicts filter by
 * bucket, choice, option or minimum score and sort by score on the client, with the shared lensBucket/lensSelectedKeys.
 */
function lensView(ids: string[], verdicts: LensVerdict[], lens: Lens, c: NonNullable<Case["lens"]>) {
  const answers = new Map(verdicts.map((v) => [v.link_id, v.answer]));
  const filter = new Set(c.filter ?? []);
  const kept = ids.filter((id) => {
    const answer = answers.get(id);
    if (!answer) throw new Error(`${id} is in the lens view but has no verdict`);
    const r = { answer };
    if (lens.type === "noul") return !filter.size || filter.has(lensBucket(lens, r));
    if (lens.type === "choice") return !filter.size || (answer.type === "choice" && filter.has(answer.choice));
    if (lens.type === "multi") {
      if (!filter.size) return true;
      const keys = lensSelectedKeys(lens, r);
      return (filter.has("none") && !keys.length) || keys.some((k) => filter.has(k));
    }
    if (lens.type === "score" && c.min !== undefined) return answer.type === "score" && answer.score >= c.min;
    return true;
  });
  if (lens.type === "score" && c.scoreSort) {
    const score = (id: string) => {
      const a = answers.get(id);
      return a?.type === "score" ? a.score : -1;
    };
    kept.sort((a, b) => score(b) - score(a));
  }
  return kept;
}

async function serverIds(call: Call, who: Who, lib: WholeLibrary, c: Case) {
  const pages = await allPages(call, who, paramsOf(lib, c), c.limit);
  if (!c.lens) return { ...pages, shown: pages.ids };
  const lens = lensOf(lib, c.lens.name);
  const verdicts = await getJson<LensVerdict[]>(call, `/api/lenses/${lens.id}/verdicts`, who);
  return { ...pages, shown: lensView(pages.ids, verdicts, lens, c.lens) };
}

/** App.tsx's `domains`: each domain with its link count and first favicon, most links first. */
function clientDomains(lib: WholeLibrary): DomainCount[] {
  const map = new Map<string, { count: number; favicon: string | null }>();
  for (const l of lib.links) {
    const d = map.get(l.domain);
    if (d) {
      d.count++;
      if (!d.favicon && l.favicon) d.favicon = l.favicon;
    } else {
      map.set(l.domain, { count: 1, favicon: l.favicon });
    }
  }
  return [...map.entries()]
    .map(([name, v]) => ({ name, count: v.count, favicon: v.favicon }))
    .sort((a, b) => b.count - a.count);
}

type LinkSeed = { id: string; user: string; url: string; title?: string; description?: string; created_at: string; last_saved_at?: string | null; content_key?: string | null; favicon?: string | null; attention?: boolean };
function insertLink(db: TestD1, l: LinkSeed) {
  const domain = new URL(l.url).hostname;
  db.sqlite
    .query("INSERT INTO links(id,user_id,original_url,url,domain,title,description,favicon,status,created_at,last_saved_at,content_key,attention_kind,attention_reason) VALUES(?,?,?,?,?,?,?,?,'ready',?,?,?,?,?)")
    .run(l.id, l.user, l.url, l.url, domain, l.title ?? domain, l.description ?? "", l.favicon ?? null, l.created_at, l.last_saved_at ?? null, l.content_key ?? null, l.attention ? "content" : null, l.attention ? "blocked" : null);
}

// ---------------------------------------------------------------------------------------------------------------------
// The perf seed (scripts/seed-perf-library.ts, 1,500 links) for owner A, plus edge cases, and a small library for B.

const PERF_EMAIL = "paged-a@linklog.test";
const TIE = "2026-06-01T12:00:00.000Z";
let dir: string, db: TestD1, env: Env, call: Call, A: Who, B: Who, lib: WholeLibrary;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "paged-links-"));
  const folder = join(dir, "state/v3/d1/miniflare-D1DatabaseObject");
  mkdirSync(folder, { recursive: true });
  db = new TestD1(new Database(join(folder, "db.sqlite")));
  await db.migrate();
  ({ env } = makeEnv(db, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" }));
  call = client(env);
  A = await testSession(env, PERF_EMAIL);
  B = await testSession(env, "paged-b@example.test");
  const seed = Bun.spawn(["bun", "scripts/seed-perf-library.ts", "--persist-to", join(dir, "state"), "--account", PERF_EMAIL, "--content", "0", "--links", "1500"], { stdout: "pipe", stderr: "pipe" });
  if ((await seed.exited) !== 0) throw new Error(`Seed failed: ${await new Response(seed.stderr).text()}`);

  // Edge cases on top of the seed. Accents and case: the server folds only ASCII letters.
  insertLink(db, { id: "edge-cafe", user: A.userId, url: "https://acentos.example/uno", title: "Café con ñandú", description: "Notas de viaje", created_at: "2026-05-01T10:00:00.000Z", favicon: "" });
  insertLink(db, { id: "edge-cafe-upper", user: A.userId, url: "https://acentos.example/dos", title: "Otra nota", description: "CAFÉ fuerte y ñandú", created_at: "2026-05-01T09:00:00.000Z", favicon: "https://acentos.example/f.png" });
  insertLink(db, { id: "edge-empty", user: A.userId, url: "https://vacio.example/x", title: "", description: "", created_at: "2026-05-02T09:00:00.000Z" });
  // Ties in the sort key: five links saved at TIE (one of them re-saved at it), which the list breaks by created_at then id.
  for (const id of ["edge-tie-b", "edge-tie-d", "edge-tie-a", "edge-tie-c"])
    insertLink(db, { id, user: A.userId, url: `https://ties.example/${id}`, title: `Tie ${id}`, created_at: TIE, content_key: id === "edge-tie-a" ? `users/${A.userId}/links/${id}/x.md` : null });
  insertLink(db, { id: "edge-tie-e", user: A.userId, url: "https://ties.example/e", title: "Tie resaved", created_at: "2026-01-01T00:00:00.000Z", last_saved_at: TIE, attention: true });
  insertLink(db, { id: "edge-tie-f", user: A.userId, url: "https://ties.example/f", title: "Tie later", created_at: "2026-02-01T00:00:00.000Z", last_saved_at: TIE });
  const topTag = db.sqlite.query("SELECT id FROM tags WHERE user_id=? AND name='reading list'").get(A.userId) as { id: string };
  for (const id of ["edge-tie-a", "edge-tie-c", "edge-tie-e"])
    db.sqlite.query("INSERT INTO link_tags(link_id,tag_id,origin) VALUES(?,?,'manual')").run(id, topTag.id);
  // A lens result whose answer is not valid JSON: the client drops it, so the link is not in that lens's view.
  db.sqlite.query("INSERT INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES('edge-tie-b','perf-lens-00','{broken',1,1,'m',?,'perf-batch-lens-00')").run(TIE);
  db.sqlite.query("INSERT INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES('edge-tie-d','perf-lens-03',?,1,1,'m',?,'perf-batch-lens-03')").run(JSON.stringify({ type: "score", score: 2, confidence: 1, probabilities: {}, legend: {} }), TIE);
  // Dismissed: a link that needed attention and no longer does.
  const flagged = db.sqlite.query("SELECT id FROM links WHERE user_id=? AND attention_kind IS NOT NULL ORDER BY id LIMIT 1").get(A.userId) as { id: string };
  expect((await call(`/api/links/${flagged.id}/dismiss`, { body: {}, cookie: A.cookie })).status).toBe(200);

  // B shares A's words, domains and tag names, and none of it may reach A.
  await call("/api/import", { cookie: B.cookie, body: { urls: ["https://blog-async.example/cache-latency", "https://ties.example/b-only", "https://acentos.example/cafe"], tags: ["reading list"] } });
  lib = await readLibrary(call, A);
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CASES: [string, Case][] = [
  ["the whole library, newest first", {}],
  ["the whole library, oldest first", { asc: true }],
  ["one search word", { q: "cache" }],
  ["search is an AND of words, ASCII case folded", { q: "CACHE  Latency" }],
  ["a word found only in a tag name", { q: "reading" }],
  ["tag words in any order", { q: "list reading" }],
  ["a search of spaces only is no search", { q: "   " }],
  ["a search that matches nothing", { q: "zzqx-nothing" }],
  ["a word in the domain", { q: "blog-" }],
  ["a word in the URL", { q: "https://docs" }],
  ["accents and ñ that match exactly", { q: "ñandú" }],
  ["an accented word with ASCII case", { q: "CON ñandú" }],
  ["one tag", { tags: ["reading list"] }],
  ["two tags (both)", { tags: ["reading list", "performance"] }],
  ["tags plus search", { tags: ["performance"], q: "a" }],
  ["untagged", { view: "untagged" }],
  ["untagged plus search, oldest first", { view: "untagged", q: "e", asc: true }],
  ["needs attention (a dismissed link left it)", { view: "attention" }],
  ["needs attention, oldest first", { view: "attention", asc: true }],
  ["one domain", { domains: ["blog-async.example"] }],
  ["two domains", { domains: ["blog-async.example", "docs-stream.example"] }],
  ["with content", { context: "with" }],
  ["without content, oldest first", { context: "without", asc: true }],
  ["everything at once", { q: "e", tags: ["reading list"], domains: ["blog-async.example", "ties.example", "docs-stream.example"], context: "without", asc: true }],
  ["lens yes/no/unsure, no filter", { lens: { name: "Worth reading again" } }],
  ["lens verdict yes", { lens: { name: "Worth reading again", filter: ["yes"] } }],
  ["lens verdicts unsure and no, with search", { lens: { name: "Actionable", filter: ["unsure", "no"] }, q: "a" }],
  ["lens choice", { lens: { name: "Content type", filter: ["article", "other"] } }],
  ["lens multi option or none", { lens: { name: "Topics", filter: ["frontend", "none"] } }],
  ["lens multi none only, oldest first", { lens: { name: "Topics", filter: ["none"] }, asc: true }],
  ["lens score sorted by score", { lens: { name: "Depth", scoreSort: true } }],
  ["lens score at least 3, sorted, oldest first", { lens: { name: "Depth", min: 3, scoreSort: true }, asc: true }],
  ["lens score not sorted by score", { lens: { name: "Freshness" }, tags: ["frontend"] }],
  ["ties, newest first, one per page", { domains: ["ties.example"], limit: 1 }],
  ["ties, oldest first, one per page", { domains: ["ties.example"], asc: true, limit: 1 }],
  ["ties, oldest first, pages of 4", { domains: ["ties.example"], asc: true, limit: 4 }],
  ["ties with a tag, oldest first, pages of 2", { domains: ["ties.example"], tags: ["reading list"], asc: true, limit: 2 }],
  ["the whole library in pages of 7", { limit: 7 }],
  ["the whole library, oldest first, in pages of 200", { asc: true, limit: 200 }],
];

describe("the paged list equals the client's filter on the perf seed", () => {
  test("the seed is the perf seed plus the edge cases", () => {
    expect(lib.links.length).toBe(1509);
    expect(lib.lenses.filter((l) => l.scope === "library")).toHaveLength(7);
  });

  test.each(CASES)("%s", async (_name, c) => {
    const expected = clientIds(lib, c);
    const got = await serverIds(call, A, lib, c);
    expect(got.shown).toEqual(expected);
    expect(new Set(got.ids).size).toBe(got.ids.length);
    // The first page's total is every matching link.
    expect(got.total).toBe(got.ids.length);
    if (!c.lens) expect(got.ids.length).toBe(expected.length);
  });

  test("the cases are not trivial: each search, filter and lens narrows the list, and none is empty by accident", () => {
    const sizes = Object.fromEntries(CASES.map(([name, c]) => [name, clientIds(lib, c).length]));
    for (const [name, size] of Object.entries(sizes)) {
      if (name === "a search that matches nothing") expect(size).toBe(0);
      else expect(size).toBeGreaterThan(0);
    }
    expect(sizes["one search word"]!).toBeLessThan(lib.links.length);
    expect(sizes["ties, newest first, one per page"]).toBe(6);
  });

  test("ties keep the client's order: key, then newest created_at, then id, also oldest first", async () => {
    const desc = (await allPages(call, A, new URLSearchParams({ domain: "ties.example" }), 1)).ids;
    const asc = (await allPages(call, A, new URLSearchParams({ domain: "ties.example", asc: "1" }), 1)).ids;
    // created_at DESC: f (Feb) before e (Jan), and the four created at TIE by id DESC, newer than both.
    expect(desc).toEqual(["edge-tie-d", "edge-tie-c", "edge-tie-b", "edge-tie-a", "edge-tie-f", "edge-tie-e"]);
    // Every one has the same key (TIE), so oldest first keeps that same tie order, as the client's stable sort does.
    expect(asc).toEqual(desc);
  });

  test("rows are the library's compact rows", async () => {
    const { links } = await allPages(call, A, new URLSearchParams({ q: "cache" }), 50);
    const wire = await getJson<WireLibrary>(call, "/api/library", A);
    const byId = new Map(wire.links.map((l) => [l.id, l]));
    expect(links.length).toBeGreaterThan(50);
    for (const l of links) expect(l).toEqual(byId.get(l.id)!);
  });

  test("known difference: only ASCII letters fold case, so accented capitals match only themselves", async () => {
    // The client lowercases every letter: café finds both links. The server lowercases only A-Z (SQLite's lower()).
    expect(clientIds(lib, { q: "café" })).toEqual(["edge-cafe", "edge-cafe-upper"]);
    expect((await allPages(call, A, new URLSearchParams({ q: "café" }))).ids).toEqual(["edge-cafe"]);
    expect((await allPages(call, A, new URLSearchParams({ q: "CAFÉ" }))).ids).toEqual(["edge-cafe-upper"]);
    expect((await allPages(call, A, new URLSearchParams({ q: "Cafe" }))).ids).toEqual([]);
  });

  test("the ids for select all are the pages' ids, in order", async () => {
    for (const [, c] of CASES.filter(([, c]) => !c.lens).slice(0, 12)) {
      const params = paramsOf(lib, c);
      const ids = await getJson<LinkIds>(call, `/api/links/ids?${params}`, A);
      expect(ids.ids).toEqual(clientIds(lib, c));
      expect(ids.total).toBe(ids.ids.length);
    }
  });

  test("a lens's verdicts are the owner's valid results for it", async () => {
    for (const lens of lib.lenses) {
      const verdicts = await getJson<LensVerdict[]>(call, `/api/lenses/${lens.id}/verdicts`, A);
      const expected = lib.links.flatMap((l) => l.lens_results.filter((r) => r.lens_id === lens.id).map((r) => ({ link_id: l.id, answer: r.answer })));
      expect([...verdicts].sort((a, b) => a.link_id.localeCompare(b.link_id))).toEqual(expected.sort((a, b) => a.link_id.localeCompare(b.link_id)));
    }
    const worth = await getJson<LensVerdict[]>(call, "/api/lenses/perf-lens-00/verdicts", A);
    expect(worth.some((v) => v.link_id === "edge-tie-b")).toBe(false);
  });

  test("the domain list equals the client's, counts, favicons and order", async () => {
    const domains = await getJson<DomainCount[]>(call, "/api/domains", A);
    expect(domains).toEqual(clientDomains(lib));
    expect(domains.find((d) => d.name === "acentos.example")).toEqual({ name: "acentos.example", count: 2, favicon: "https://acentos.example/f.png" });
  });

  test("the saved lookup finds what the Browser view's saved badges find", async () => {
    const saved = new Set(lib.links.flatMap((l) => [l.original_url, l.url]));
    const urls = [...lib.links.slice(0, 600).map((l) => l.url), "https://nowhere.example/", "https://blog-async.example/cache-latency", "https://ties.example/b-only"];
    const res = await call("/api/links/lookup", { cookie: A.cookie, body: { urls } });
    expect(res.status).toBe(200);
    const found = ((await res.json()) as { links: SavedUrl[] }).links;
    const hits = new Set(found.flatMap((l) => [l.url, l.original_url]).filter((u) => urls.includes(u)));
    expect(hits).toEqual(new Set(urls.filter((u) => saved.has(u))));
    for (const l of found) expect(lib.links.find((x) => x.id === l.id)).toMatchObject({ url: l.url, original_url: l.original_url });
  });
});

describe("requests the server refuses or caps", () => {
  test("a cursor that is not one, a bad limit, view, context or asc answer 400", async () => {
    for (const q of ["cursor=nope", "cursor=WyJhIl0", "limit=0", "limit=201", "limit=x", "view=everything", "context=maybe", "asc=yes"]) {
      const res = await call(`/api/links?${q}`, { cookie: A.cookie });
      expect([q, res.status]).toEqual([q, 400]);
    }
  });

  test("a parameter the endpoint does not know answers 400, on the list and on the ids", async () => {
    for (const path of ["/api/links?foo=1", "/api/links?q=cache&Q=cache", "/api/links/ids?foo=1", "/api/links/ids?limit=5", "/api/links/ids?cursor=x"]) {
      const res = await call(path, { cookie: A.cookie });
      expect([path, res.status]).toEqual([path, 400]);
      expect(((await res.json()) as { error: string }).error).toContain("Unknown parameter");
    }
    // Every known one is still taken, and `ids` still reads rows by id.
    const known = new URLSearchParams({ q: "e", tags: tagIdOf(lib, "reading list"), domain: "ties.example", context: "any", view: "all", asc: "1" });
    expect((await call(`/api/links?${known}&limit=5`, { cookie: A.cookie })).status).toBe(200);
    expect((await call(`/api/links/ids?${known}`, { cookie: A.cookie })).status).toBe(200);
    expect((await call(`/api/links?ids=${lib.links[0]!.id}`, { cookie: A.cookie })).status).toBe(200);
  });

  test("a lens that is not the owner's answers 404 for its view and its verdicts", async () => {
    expect((await call("/api/links?view=lens:perf-lens-00", { cookie: B.cookie })).status).toBe(404);
    expect((await call("/api/links/ids?view=lens:perf-lens-00", { cookie: B.cookie })).status).toBe(404);
    expect((await call("/api/lenses/perf-lens-00/verdicts", { cookie: B.cookie })).status).toBe(404);
  });

  // At most 32 search words, tags and domains each; every list is one JSON parameter, so even all three full stay far
  // under D1's 100 bound parameters.
  const tags32 = () => Array.from({ length: 32 }, (_, i) => (i ? `t-${i}` : tagIdOf(lib, "reading list")));
  const domains32 = Array.from({ length: 32 }, (_, i) => (i ? `d-${i}.example` : "ties.example"));
  const words32 = Array.from({ length: 32 }, () => "e");

  test("32 words, 32 tags and 32 domains at once are one parameter each", async () => {
    const p = new URLSearchParams({ tags: tags32().join(","), domain: domains32.join(","), q: words32.join(" ") });
    for (const path of ["/api/links", "/api/links/ids"]) {
      const res = await call(`${path}?${p}`, { cookie: A.cookie });
      expect(res.status).toBe(200);
      expect(((await res.json()) as LinkPage).total).toBe(0);
    }
    const one = await getJson<LinkPage>(call, `/api/links?${new URLSearchParams({ domain: domains32.join(","), q: words32.join(" ") })}`, A);
    expect(one.links.map((l) => l.id)).toEqual(clientIds(lib, { domains: domains32, q: words32.join(" ") }));
    expect(one.total).toBeGreaterThan(0);
  });

  test("a 33rd search word answers 400", async () => {
    for (const path of ["/api/links", "/api/links/ids"])
      expect((await call(`${path}?${new URLSearchParams({ q: [...words32, "e"].join(" ") })}`, { cookie: A.cookie })).status).toBe(400);
  });

  test("a 33rd tag answers 400", async () => {
    for (const path of ["/api/links", "/api/links/ids"])
      expect((await call(`${path}?${new URLSearchParams({ tags: [...tags32(), "t-33"].join(",") })}`, { cookie: A.cookie })).status).toBe(400);
  });

  test("a 33rd domain answers 400", async () => {
    for (const path of ["/api/links", "/api/links/ids"])
      expect((await call(`${path}?${new URLSearchParams({ domain: [...domains32, "d-33.example"].join(",") })}`, { cookie: A.cookie })).status).toBe(400);
  });

  test("a long search word is not a LIKE pattern, so D1's 50-byte limit does not apply", async () => {
    const word = "ñandú".repeat(20);
    expect((await getJson<LinkPage>(call, `/api/links?q=${encodeURIComponent(word)}`, A)).total).toBe(0);
  });

  test("the lookup takes 1 to 1,000 URLs, in groups of 200", async () => {
    const urls = Array.from({ length: 1000 }, (_, i) => `https://many.example/${i}`);
    urls[999] = lib.links[0]!.url;
    const res = await call("/api/links/lookup", { cookie: A.cookie, body: { urls } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { links: SavedUrl[] }).links.map((l) => l.id)).toEqual([lib.links[0]!.id]);
    for (const body of [{ urls: [...urls, "https://one.more/"] }, { urls: [] }, { urls: [1] }, {}])
      expect((await call("/api/links/lookup", { cookie: A.cookie, body })).status).toBe(400);
  });
});

describe("one owner never sees another's links", () => {
  test("B's list, ids, domains and lookup hold only B's links", async () => {
    const own = new Set((await readLibrary(call, B)).links.map((l) => l.id));
    expect(own.size).toBe(3);
    const pages = await allPages(call, B, new URLSearchParams(), 1);
    expect(new Set(pages.ids)).toEqual(own);
    for (const q of ["cache", "ties", "café", "edge"]) {
      for (const id of (await getJson<LinkIds>(call, `/api/links/ids?q=${encodeURIComponent(q)}`, B)).ids) expect(own.has(id)).toBe(true);
    }
    const searched = await getJson<LinkPage>(call, "/api/links?domain=ties.example", B);
    expect(searched.links.map((l) => l.url)).toEqual(["https://ties.example/b-only"]);
    expect(await getJson<DomainCount[]>(call, "/api/domains", B)).toHaveLength(3);
    const lookup = await call("/api/links/lookup", { cookie: B.cookie, body: { urls: lib.links.slice(0, 100).map((l) => l.url) } });
    expect(((await lookup.json()) as { links: SavedUrl[] }).links).toEqual([]);
  });

  test("A's searches never return B's links", async () => {
    const theirs = new Set((await readLibrary(call, B)).links.map((l) => l.id));
    const ids = (await getJson<LinkIds>(call, "/api/links/ids?q=example", A)).ids;
    expect(ids.length).toBe(lib.links.length);
    for (const id of ids) expect(theirs.has(id)).toBe(false);
  });

  test("without a session every endpoint answers 401", async () => {
    for (const path of ["/api/links", "/api/links/ids", "/api/domains", "/api/lenses/perf-lens-00/verdicts"]) expect((await call(path)).status).toBe(401);
    expect((await call("/api/links/lookup", { body: { urls: ["https://a.example/"] } })).status).toBe(401);
  });
});

describe("the library without its links (PR B: the page reads the links a page at a time)", () => {
  test("GET /api/library?links=0 answers the same tags, lenses, batches and capabilities, and no links", async () => {
    const whole = await getJson<WireLibrary>(call, "/api/library", A);
    const lean = await getJson<Record<string, unknown>>(call, "/api/library?links=0", A);
    const { links, ...rest } = whole;
    expect(links.length).toBeGreaterThan(1000);
    expect(lean).toEqual(rest);
    const bytes = JSON.stringify(lean).length;
    expect(bytes).toBeLessThan(JSON.stringify(whole).length / 50);
  });

  test("it is the caller's own, and needs a session", async () => {
    const theirs = await getJson<{ tags: unknown[]; lenses: unknown[] }>(call, "/api/library?links=0", B);
    const mine = await getJson<{ tags: unknown[]; lenses: unknown[] }>(call, "/api/library?links=0", A);
    expect(theirs.tags).not.toEqual(mine.tags);
    expect((await call("/api/library?links=0")).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The list changes between two pages: a keyset cursor never repeats or skips a link that stayed where it was.

describe("the list changes between pages", () => {
  let small: TestD1, smallCall: Call, C: Who;
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
  const ids20 = Array.from({ length: 20 }, (_, i) => `c-${String(i).padStart(2, "0")}`);

  beforeAll(async () => {
    small = await TestD1.migrated();
    const made = makeEnv(small);
    smallCall = client(made.env);
    C = await testSession(made.env, "changes@example.test");
  });

  const reset = () => {
    small.sqlite.query("DELETE FROM links WHERE user_id=?").run(C.userId);
    ids20.forEach((id, i) => insertLink(small, { id, user: C.userId, url: `https://changes.example/${id}`, created_at: day(i) }));
  };
  const page = async (params: Record<string, string>) => getJson<LinkPage>(smallCall, `/api/links?${new URLSearchParams(params)}`, C);
  const rest = async (params: Record<string, string>, cursor: string | null) => {
    const out: string[] = [];
    while (cursor) {
      const p = await page({ ...params, cursor });
      out.push(...p.links.map((l) => l.id));
      cursor = p.next;
    }
    return out;
  };

  test("newest first: a new link, a re-saved link and a deleted link move nothing else", async () => {
    reset();
    const first = await page({ limit: "5" });
    const served = first.links.map((l) => l.id);
    expect(served).toEqual(["c-19", "c-18", "c-17", "c-16", "c-15"]);
    insertLink(small, { id: "c-new", user: C.userId, url: "https://changes.example/new", created_at: day(30) });
    small.sqlite.query("UPDATE links SET last_saved_at=? WHERE id IN ('c-18','c-10')").run(day(31));
    small.sqlite.query("DELETE FROM links WHERE id='c-07'").run();
    const after = await rest({ limit: "5" }, first.next);
    // c-new and c-10 now sort above the cursor; the client sees them through page 1 (PR B).
    expect([...served, ...after]).toEqual(ids20.filter((id) => !["c-10", "c-07"].includes(id)).reverse());
    expect(first.total).toBe(20);
    expect((await page({ limit: "5", cursor: first.next! })).total).toBeNull();
  });

  test("oldest first: a new or re-saved link moves to the end, so a re-saved one can come again", async () => {
    reset();
    const first = await page({ limit: "5", asc: "1" });
    expect(first.links.map((l) => l.id)).toEqual(ids20.slice(0, 5));
    insertLink(small, { id: "c-new", user: C.userId, url: "https://changes.example/new", created_at: day(30) });
    small.sqlite.query("UPDATE links SET last_saved_at=? WHERE id IN ('c-01','c-12')").run(day(31));
    const after = await rest({ limit: "5", asc: "1" }, first.next);
    expect(after).toEqual([...ids20.slice(5).filter((id) => id !== "c-12"), "c-new", "c-12", "c-01"]);
  });

  test("a link deleted right at the cursor does not break it", async () => {
    reset();
    const first = await page({ limit: "5" });
    small.sqlite.query("DELETE FROM links WHERE id='c-15'").run();
    expect(await rest({ limit: "5" }, first.next)).toEqual(ids20.slice(0, 15).reverse());
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The lookup is a read sent as a POST (its URLs do not fit a query string): it has its own per-user limit, 60 a
// minute, instead of the write quota.

describe("the saved lookup's own limit", () => {
  let q: TestD1, qCall: Call, D: Who;
  stayInsideWindows(60);
  beforeEach(async () => {
    q = await TestD1.migrated();
    const made = makeEnv(q);
    qCall = client(made.env);
    D = await testSession(made.env, "lookup@example.test");
  });
  const lookup = () => qCall("/api/links/lookup", { cookie: D.cookie, body: { urls: ["https://a.example/"] } });
  const used = (key: string) => (q.sqlite.query("SELECT coalesce(sum(count),0) n FROM app_rate_limits WHERE key=?").get(key) as { n: number }).n;

  test("a lookup does not consume the write quota", async () => {
    for (let i = 0; i < 3; i++) expect((await lookup()).status).toBe(200);
    expect(used(`writes:${D.userId}`)).toBe(0);
    expect(used(`lookups:${D.userId}`)).toBe(3);
  });

  test("an exhausted write quota does not refuse a lookup", async () => {
    setUsed(q, `writes:${D.userId}`, 120, 60);
    expect((await lookup()).status).toBe(200);
  });

  test("past 60 lookups a minute it answers 429 with code lookups", async () => {
    setUsed(q, `lookups:${D.userId}`, 59, 60);
    expect((await lookup()).status).toBe(200);
    await expect429(lookup, "lookups", 60);
  });
});
