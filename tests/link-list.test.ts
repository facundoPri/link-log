// FAC-599 infinite scroll, PR B: the page reads the library list a page at a time (src/linkList.ts). What a page asks
// the server for, how a lens view orders its rows, how a write's rows merge into the cached pages and the count, and
// where "select all" gets its ids.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { allIds, cachedIds, fetchPage, lensOrder, listKey, listKeyOf, listParams, mergeList, patchLists, type ListData, type ListKey } from "../src/linkList";
import { emptyLibrary, libraryKey } from "../src/library";
import { listQuery } from "../worker/link-list";
import type { Lens, LensVerdict, Library, Link, Tag, WireLink } from "../src/types";
import { allLinks, listed, pages, seedList, totalOf } from "./support/list-cache";

const tag = (id: string, name = id, version = 1): Tag => ({ id, name, description: "", threshold: 0.8, version });
const link = (id: string, over: Partial<Link> = {}): Link =>
  ({ id, title: id, description: "", domain: "a.test", url: `https://a.test/${id}`, original_url: `https://a.test/${id}`, tags: [], lens_results: [], created_at: "2026-01-01", last_saved_at: null, attention_kind: null, content_key: null, processing: false, ...over }) as unknown as Link;
const wire = (l: Link): WireLink => ({ ...l, tags: l.tags.map((t) => [t.id, t.origin ?? "manual", t.probability ?? null] as const) as unknown as WireLink["tags"] });
const lens = (id: string, over: Partial<Lens> = {}): Lens => ({ id, name: id, type: "noul", version: 1, threshold: 0.8, options: [], ...over }) as unknown as Lens;
const key = (over: Partial<ListKey> = {}): ListKey => ({ ...allLinks, ...over });
const lib = { lenses: [] as Lens[] };
/** Links newest first: l0 is the newest. */
const newestFirst = (n: number) => Array.from({ length: n }, (_, i) => link(`l${i}`, { created_at: `2026-01-01T00:${String(59 - i).padStart(2, "0")}:00Z` }));

const realFetch = globalThis.fetch;
let calls: string[];
let answers: Record<string, (path: string) => unknown>;
beforeEach(() => {
  calls = [];
  answers = {};
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    const answer = answers[path] ?? answers[path.split("?")[0]!];
    if (!answer) throw new Error(`unexpected ${path}`);
    return Response.json(answer(path));
  }) as typeof fetch;
});
afterEach(() => void (globalThis.fetch = realFetch));

describe("what the list asks the server for", () => {
  test("the toolbar's filters become the list's key and parameters; defaults are left out", () => {
    const k = listKeyOf({ query: "  cache   latency ", domainFilter: ["a.test", "b.test"], context: "with", view: "untagged", tagIds: ["t1"], ascending: true, activeLens: null, lensFilter: new Set(), lensMinLevel: null, lensScoreSort: false });
    expect(k).toEqual({ q: "cache latency", tags: ["t1"], domains: ["a.test", "b.test"], context: "with", view: "untagged", asc: true, lens: null });
    expect(listParams(k).toString()).toBe("q=cache+latency&tags=t1&domain=a.test%2Cb.test&context=with&view=untagged&asc=1");
    expect(listParams(allLinks).toString()).toBe("");
  });

  test("the server accepts every parameter the list sends (an unknown one is a 400)", async () => {
    const client = new QueryClient();
    answers["/api/library"] = () => emptyLibrary;
    answers["/api/links"] = () => ({ links: [], next: "c2", total: 0 });
    const every = key({ q: "a b", tags: ["t1"], domains: ["a.test"], context: "without", view: "attention", asc: true });
    await fetchPage(client, every, null, new AbortController().signal);
    await fetchPage(client, every, "c2", new AbortController().signal);
    const sent = calls.filter((c) => c.startsWith("/api/links?"));
    expect(sent).toHaveLength(2);
    // GET /api/links takes the filters plus `limit` and `cursor`; GET /api/links/ids takes the filters only.
    for (const url of sent) expect(() => listQuery(Object.fromEntries(new URL(url, "http://x").searchParams), ["limit", "cursor"])).not.toThrow();
    expect(() => listQuery(Object.fromEntries(listParams(every)))).not.toThrow();
    expect(() => listQuery(Object.fromEntries(listParams(key({ view: "lens:x" }))))).not.toThrow();
  });

  test("a lens view is the lens's id, with its own filters sorted so the same picks are the same list", () => {
    const k = listKeyOf({ query: "", domainFilter: [], context: "any", view: { kind: "lens", id: "x" }, tagIds: [], ascending: false, activeLens: lens("x"), lensFilter: new Set(["yes", "no"]), lensMinLevel: null, lensScoreSort: false });
    expect(k.view).toBe("lens:x");
    expect(k.lens).toEqual({ filter: ["no", "yes"], minLevel: null, scoreSort: false });
  });

  test("at most 32 search words, tags and domains go to the server (its limit)", () => {
    const many = Array.from({ length: 40 }, (_, i) => `w${i}`);
    const k = listKeyOf({ query: many.join(" "), domainFilter: many, context: "any", view: "all", tagIds: many, ascending: false, activeLens: null, lensFilter: new Set(), lensMinLevel: null, lensScoreSort: false });
    expect(k.q.split(" ")).toHaveLength(32);
    expect(k.tags).toHaveLength(32);
    expect(k.domains).toHaveLength(32);
  });

  test("a page is 50 links after the cursor; the library is asked for alongside the first page, not after it", async () => {
    const client = new QueryClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    answers["/api/library"] = () => ({ ...emptyLibrary, tags: [tag("t1", "reading")] });
    answers["/api/links"] = () => ({ links: [wire(link("a", { tags: [{ ...tag("t1", "reading"), origin: "manual" }] }))], next: "c2", total: 120 });
    const started: string[] = [];
    globalThis.fetch = ((orig) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      started.push(String(input));
      if (String(input).startsWith("/api/links")) await gate;
      return orig(input, init);
    }) as typeof fetch)(globalThis.fetch);
    const first = fetchPage(client, key({ q: "x" }), null, new AbortController().signal);
    await Bun.sleep(5);
    // The page's request is still open when the library's goes out.
    expect(started).toEqual(["/api/links?q=x&limit=50", "/api/library?links=0"]);
    release();
    const page = await first;
    expect(page).toMatchObject({ next: "c2", total: 120 });
    expect(page.links[0]!.tags[0]).toMatchObject({ id: "t1", name: "reading", origin: "manual" });
    calls = [];
    answers["/api/links"] = () => ({ links: [], next: null, total: null });
    expect(await fetchPage(client, key({ q: "x" }), "c2", new AbortController().signal)).toMatchObject({ next: null, total: null });
    expect(calls).toEqual(["/api/links?q=x&limit=50&cursor=c2"]);
  });

  test("a row naming a tag the page has never listed reads the library again before it is shown", async () => {
    const client = new QueryClient();
    let reads = 0;
    answers["/api/library"] = () => ({ ...emptyLibrary, tags: reads++ ? [tag("t1"), tag("new", "made elsewhere")] : [tag("t1")] });
    answers["/api/links"] = () => ({ links: [wire(link("a", { tags: [{ ...tag("new"), origin: "manual" }] }))], next: null, total: 1 });
    const page = await fetchPage(client, allLinks, null, new AbortController().signal);
    expect(page.links[0]!.tags.map((t) => t.name)).toEqual(["made elsewhere"]);
  });
});

describe("a lens view", () => {
  const score = (id: string, s: number): LensVerdict => ({ link_id: id, answer: { type: "score", score: s } as LensVerdict["answer"] });
  const scored = lens("s", { type: "score" } as Partial<Lens>);

  test("keeps the server's order, filtered by the lens's own picks, and sorts by score when asked", () => {
    const ids = ["a", "b", "c", "d"];
    const verdicts = [score("a", 2), score("b", 5), score("c", 9), score("d", 1)];
    expect(lensOrder(ids, verdicts, scored, { filter: [], minLevel: null, scoreSort: false })).toEqual(["a", "b", "c", "d"]);
    expect(lensOrder(ids, verdicts, scored, { filter: [], minLevel: 2, scoreSort: false })).toEqual(["a", "b", "c"]);
    expect(lensOrder(ids, verdicts, scored, { filter: [], minLevel: null, scoreSort: true })).toEqual(["c", "b", "a", "d"]);
    const noul = lens("n");
    const yesNo = [{ link_id: "a", answer: { type: "noul", noul: 0.9 } }, { link_id: "b", answer: { type: "noul", noul: 0.1 } }] as LensVerdict[];
    expect(lensOrder(["a", "b"], yesNo, noul, { filter: ["yes"], minLevel: null, scoreSort: false })).toEqual(["a"]);
  });

  test("reads the ids and verdicts once, then each page's rows by id, in the lens's order", async () => {
    const client = new QueryClient();
    client.setQueryData<Library>(libraryKey, { ...emptyLibrary, lenses: [scored] });
    const ids = Array.from({ length: 60 }, (_, i) => `l${i}`);
    answers["/api/links/ids"] = () => ({ ids, total: 60 });
    answers["/api/lenses/s/verdicts"] = () => ids.map((id, i) => score(id, i));
    answers["/api/links"] = (path) => ({ links: new URLSearchParams(path.split("?")[1]).get("ids")!.split(",").reverse().map((id) => wire(link(id))), removed: [] });
    const k = key({ view: "lens:s", lens: { filter: [], minLevel: null, scoreSort: true } });
    const first = await fetchPage(client, k, null, new AbortController().signal);
    expect(calls.slice(0, 2).sort()).toEqual(["/api/lenses/s/verdicts", "/api/links/ids?view=lens%3As"]);
    expect(first.links.map((l) => l.id)).toEqual(ids.slice(10).reverse());
    expect(first.total).toBe(60);
    calls = [];
    const second = await fetchPage(client, k, first.next, new AbortController().signal);
    expect(calls).toHaveLength(1);
    expect(second).toMatchObject({ next: null, total: null });
    expect(second.links.map((l) => l.id)).toEqual(ids.slice(0, 10).reverse());
  });
});

describe("a write's rows merge into the cached pages", () => {
  test("a changed row replaces its own by id, wherever it is loaded, and every other row and page keeps its identity", () => {
    const rows = newestFirst(120);
    const data = pages(rows, { more: true, total: 300 });
    const { data: next, unsure } = mergeList(data, allLinks, lib, { links: [{ ...rows[70]!, title: "new" }], removed: [] });
    expect(unsure).toBe(false);
    expect(next.pages[1]!.links[20]!.title).toBe("new");
    expect(next.pages[0]).toBe(data.pages[0]!);
    expect(next.pages[2]).toBe(data.pages[2]!);
    expect(next.pages[1]!.links[19]).toBe(rows[69]!);
    expect(next.pages[0]!.total).toBe(300);
  });

  test("a write that changes nothing the list holds returns the same data", () => {
    const data = pages(newestFirst(3));
    expect(mergeList(data, allLinks, lib, { links: [], removed: [] }).data).toBe(data);
  });

  test("a new link goes to the top of the newest-first list and the count goes up", () => {
    const data = pages(newestFirst(3));
    const { data: next, unsure } = mergeList(data, allLinks, lib, { links: [link("new", { created_at: "2026-02-01" })], removed: [] });
    expect(next.pages[0]!.links.map((l) => l.id)).toEqual(["new", "l0", "l1", "l2"]);
    expect(next.pages[0]!.total).toBe(4);
    expect(unsure).toBe(false);
  });

  test("with pages still to load, a new link still shows at the top, and the count is read again (it can't be told apart from a link further down)", () => {
    const data = pages(newestFirst(3), { more: true, total: 40 });
    const { data: next, unsure } = mergeList(data, allLinks, lib, { links: [link("new", { created_at: "2026-02-01" })], removed: [] });
    expect(next.pages[0]!.links[0]!.id).toBe("new");
    expect(unsure).toBe(true);
  });

  test("saving a link again moves it to the top", () => {
    const rows = newestFirst(3);
    const { data: next } = mergeList(pages(rows), allLinks, lib, { links: [{ ...rows[2]!, last_saved_at: "2026-03-01" }], removed: [] });
    expect(next.pages[0]!.links.map((l) => l.id)).toEqual(["l2", "l0", "l1"]);
    expect(next.pages[0]!.total).toBe(3);
  });

  test("oldest first, a link saved again leaves the loaded rows: its later page brings it at the end", () => {
    const rows = newestFirst(4).reverse();
    const { data: next } = mergeList(pages(rows, { size: 2, more: true, total: 10 }), key({ asc: true }), lib, { links: [{ ...rows[0]!, last_saved_at: "2026-03-01" }], removed: [] });
    expect(next.pages.flatMap((p) => p.links.map((l) => l.id))).toEqual(["l2", "l1", "l0"]);
    expect(next.pages[0]!.total).toBe(10);
  });

  test("a removed link leaves and the count goes down", () => {
    const rows = newestFirst(3);
    const { data: next, unsure } = mergeList(pages(rows), allLinks, lib, { links: [], removed: ["l1", "zzz"] });
    expect(next.pages[0]!.links.map((l) => l.id)).toEqual(["l0", "l2"]);
    expect(next.pages[0]!.total).toBe(2);
    expect(unsure).toBe(false);
  });

  test("a link that no longer matches the filters leaves the list (tagged in Untagged)", () => {
    const rows = newestFirst(3);
    const tagged = { ...rows[1]!, tags: [{ ...tag("t1"), origin: "manual" as const }] };
    const { data: next } = mergeList(pages(rows), key({ view: "untagged" }), lib, { links: [tagged], removed: [] });
    expect(next.pages[0]!.links.map((l) => l.id)).toEqual(["l0", "l2"]);
    expect(next.pages[0]!.total).toBe(2);
  });

  test("a link that comes to match goes where the order puts it among the loaded rows", () => {
    const rows = newestFirst(3);
    const { data: next } = mergeList(pages(rows.filter((l) => l.id !== "l1")), key({ q: "found" }), lib, { links: [{ ...rows[1]!, title: "found it" }], removed: [] });
    expect(next.pages[0]!.links.map((l) => l.id)).toEqual(["l0", "l1", "l2"]);
    expect(next.pages[0]!.total).toBe(3);
  });

  test("rows past the loaded pages (auto-tag after select all) leave the loaded ones alone, and the count is read again", () => {
    const rows = newestFirst(60);
    const data = pages(rows.slice(0, 50), { more: true, total: 60 });
    const { data: next, unsure } = mergeList(data, key({ view: "untagged" }), lib, { links: [{ ...rows[55]!, tags: [{ ...tag("t1"), origin: "auto" as const }] }], removed: ["l58"] });
    expect(next).toBe(data);
    expect(unsure).toBe(true);
  });

  test("a renamed tag reaches every loaded row that has it; a deleted lens's results leave every row", () => {
    const a = link("a", { tags: [{ ...tag("t1", "old"), origin: "manual" }], lens_results: [{ lens_id: "gone" } as Link["lens_results"][number]] });
    const b = link("b", { created_at: "2025-12-01" });
    const { data: next } = mergeList(pages([a, b]), allLinks, lib, { links: [], removed: [], tags: [tag("t1", "renamed", 2)], lenses: [] });
    expect(next.pages[0]!.links[0]!.tags[0]).toMatchObject({ name: "renamed", version: 2, origin: "manual" });
    expect(next.pages[0]!.links[0]!.lens_results).toEqual([]);
    expect(next.pages[0]!.links[1]).toBe(b);
  });

  test("every cached list gets the write, and an unsure count is read again with one row", async () => {
    const client = new QueryClient();
    seedList(client, newestFirst(50), allLinks, { more: true, total: 1500 });
    seedList(client, newestFirst(2), key({ view: "untagged" }), { total: 2 });
    answers["/api/links"] = () => ({ links: [], next: "x", total: 1501 });
    patchLists(client, lib, { links: [link("new", { created_at: "2026-05-01" })], removed: [] });
    expect(listed(client)[0]!.id).toBe("new");
    expect(listed(client, key({ view: "untagged" }))[0]!.id).toBe("new");
    expect(totalOf(client, key({ view: "untagged" }))).toBe(3);
    await Bun.sleep(5);
    expect(calls).toEqual(["/api/links?limit=1"]);
    expect(totalOf(client)).toBe(1501);
  });
});

describe("select all", () => {
  test("past the loaded pages, the server's ids for the same filters", async () => {
    const client = new QueryClient();
    const k = key({ q: "cache" });
    seedList(client, newestFirst(50), k, { more: true, total: 70 });
    answers["/api/links/ids"] = () => ({ ids: Array.from({ length: 70 }, (_, i) => `l${i}`), total: 70 });
    expect(await allIds(client, k)).toHaveLength(70);
    expect(calls).toEqual(["/api/links/ids?q=cache"]);
  });

  test("a write while the ids are on the way doesn't cancel the read; a write after it drops the ids it read", async () => {
    const client = new QueryClient();
    const k = key({ q: "cache" });
    seedList(client, newestFirst(50), k, { more: true, total: 70 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    globalThis.fetch = ((answer) => (async (input: RequestInfo | URL) => {
      await gate;
      return answer(input);
    }) as typeof fetch)(globalThis.fetch);
    answers["/api/links/ids"] = () => ({ ids: Array.from({ length: 70 }, (_, i) => `l${i}`), total: 70 });
    const ids = allIds(client, k);
    await Bun.sleep(5);
    // A link still being processed settles: its row changes while "select all" reads the ids.
    patchLists(client, { lenses: [] }, { links: [link("l3", { title: "settled" })], removed: [] });
    release();
    expect(await ids).toHaveLength(70);
    expect(cachedIds(client, k)).toHaveLength(70);
    patchLists(client, { lenses: [] }, { links: [link("l4", { title: "settled" })], removed: [] });
    expect(cachedIds(client, k)).toBeUndefined();
  });

  test("with every page loaded, the loaded rows, without asking", async () => {
    const client = new QueryClient();
    seedList(client, newestFirst(3));
    expect(await allIds(client, allLinks)).toEqual(["l0", "l1", "l2"]);
    expect(calls).toEqual([]);
  });

  test("in a lens view, the lens's order, without asking", async () => {
    const client = new QueryClient();
    const k = key({ view: "lens:x", lens: { filter: [], minLevel: null, scoreSort: false } });
    const data: ListData = { pages: [{ links: [link("b")], next: { order: ["b", "a", "c"], offset: 1 }, total: 3 }], pageParams: [null] };
    client.setQueryData(listKey(k), data);
    expect(await allIds(client, k)).toEqual(["b", "a", "c"]);
    expect(calls).toEqual([]);
  });
});
