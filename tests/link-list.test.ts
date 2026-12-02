// FAC-599 infinite scroll, PR B: the page reads the library list a page at a time (src/linkList.ts). What a page asks
// the server for, how a lens view orders its rows, how a write's rows merge into the cached pages and the count, and
// where "select all" gets its ids.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query";
import { allIds, allPicked, cachedIds, fetchPage, lensOrder, listKey, listKeyOf, listOptions, listParams, listsKey, mergeList, patchLists, searchDelay, SEARCH_DEBOUNCE_MS, selectAllOf, type ListData, type ListKey } from "../src/linkList";
import { emptyLibrary, invalidateLibrary, libraryKey } from "../src/library";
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
    // A later write keeps them, patched: l4 no longer matches the search, so it leaves them.
    patchLists(client, { lenses: [] }, { links: [link("l4", { title: "settled" })], removed: [] });
    expect(cachedIds(client, k)).toHaveLength(69);
    expect(cachedIds(client, k)).not.toContain("l4");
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

// Review round 1 on #112.
describe("select all while a new filter's first page is on the way (review 1)", () => {
  test("picks none of the previous filter's rows, and every id of the new filter once its first page is in", async () => {
    const client = new QueryClient();
    const tagged = key({ tags: ["t1"] });
    seedList(client, newestFirst(20), tagged);
    const searched = key({ q: "x" });
    // The page still shows the tag's 20 rows (keepPreviousData) while the search's first page is read.
    const shown = client.getQueryData<ListData>(listKey(tagged));
    answers["/api/library"] = () => emptyLibrary;
    answers["/api/links"] = () => ({ links: [wire(link("m1", { title: "x" }))], next: "c2", total: 3 });
    answers["/api/links/ids"] = () => ({ ids: ["m1", "m2", "m3"], total: 3 });
    const { now, rest } = selectAllOf(client, searched, { data: shown, placeholder: true });
    expect(now).toBeNull();
    expect(await rest).toEqual(["m1", "m2", "m3"]);
    expect(calls).toContain("/api/links/ids?q=x");
  });

  test("with the list's own rows shown: the loaded ones at once, the rest from the server unless every page is in", async () => {
    const client = new QueryClient();
    seedList(client, newestFirst(3));
    const done = selectAllOf(client, allLinks, { data: client.getQueryData<ListData>(listKey(allLinks)), placeholder: false });
    expect(done.now).toEqual(["l0", "l1", "l2"]);
    expect(done.rest).toBeNull();
  });
});

describe("whether every link of this list is picked (review 1)", () => {
  test("picks from another filter don't count: 300 picked in tag A is not all of tag B's 250", () => {
    const client = new QueryClient();
    const b = key({ tags: ["b"] });
    seedList(client, newestFirst(50), b, { more: true, total: 250 });
    const picks = new Set([...newestFirst(50).map((l) => l.id), ...Array.from({ length: 250 }, (_, i) => `a${i}`)]);
    expect(allPicked(client, b, client.getQueryData<ListData>(listKey(b)), picks)).toBe(false);
  });

  test("after select all, a write keeps the list's ids (patched), so everything stays picked", async () => {
    const client = new QueryClient();
    seedList(client, newestFirst(50), allLinks, { more: true, total: 70 });
    const ids = Array.from({ length: 70 }, (_, i) => `l${i}`);
    answers["/api/links/ids"] = () => ({ ids, total: 70 });
    const picks = new Set(await allIds(client, allLinks));
    // A link still processing settles, and another one is deleted.
    patchLists(client, lib, { links: [link("l60", { title: "settled" })], removed: ["l65"] });
    expect(cachedIds(client, allLinks)).toHaveLength(69);
    expect(allPicked(client, allLinks, client.getQueryData<ListData>(listKey(allLinks)), picks)).toBe(true);
    // A link saved elsewhere joins the list: it isn't picked, so not everything is.
    patchLists(client, lib, { links: [link("new", { created_at: "2026-02-01" })], removed: [] });
    expect(allPicked(client, allLinks, client.getQueryData<ListData>(listKey(allLinks)), picks)).toBe(false);
  });

  test("a lens view knows every id from its order", () => {
    const client = new QueryClient();
    const k = key({ view: "lens:x", lens: { filter: [], minLevel: null, scoreSort: false } });
    const data: ListData = { pages: [{ links: [link("b")], next: { order: ["b", "a", "c"], offset: 1 }, total: 3 }], pageParams: [null] };
    expect(allPicked(client, k, data, new Set(["b", "a", "c"]))).toBe(true);
    expect(allPicked(client, k, data, new Set(["b", "a"]))).toBe(false);
  });
});

describe("a lens view and the jobs poll (review 1)", () => {
  const noul = lens("x");
  const yes = { lens_id: "x", answer: { type: "noul", noul: 0.9 } };
  const k = key({ view: "lens:x", lens: { filter: ["yes"], minLevel: null, scoreSort: false } });
  const lensList = (): ListData => ({
    pages: [{ links: [link("a", { lens_results: [yes] } as Partial<Link>)], next: { order: ["a", "b", "c", "d"], offset: 1 }, total: 4 }],
    pageParams: [null],
  });

  test("rows it hasn't loaded whose verdict didn't change leave the list as it is: no re-read", () => {
    const client = new QueryClient();
    client.setQueryDefaults(listsKey, {});
    client.setQueryData(listKey(k), lensList());
    patchLists(client, { lenses: [noul] }, { links: [link("c", { title: "extracted", lens_results: [yes] } as Partial<Link>)], removed: [] });
    expect(client.getQueryState(listKey(k))!.isInvalidated).toBe(false);
    expect(totalOf(client, k)).toBe(4);
  });

  test("a row it hasn't loaded that no longer matches leaves the order and the count, without a re-read", () => {
    const client = new QueryClient();
    client.setQueryData(listKey(k), lensList());
    patchLists(client, { lenses: [noul] }, { links: [link("c", { lens_results: [{ lens_id: "x", answer: { type: "noul", noul: 0.1 } }] } as Partial<Link>)], removed: ["d"] });
    expect(client.getQueryState(listKey(k))!.isInvalidated).toBe(false);
    const data = client.getQueryData<ListData>(listKey(k))!;
    expect(data.pages[0]!.next).toEqual({ order: ["a", "b"], offset: 1 });
    expect(totalOf(client, k)).toBe(2);
  });

  test("a row whose verdict now puts it in the list is read again with the list", () => {
    const client = new QueryClient();
    client.setQueryData(listKey(k), lensList());
    patchLists(client, { lenses: [noul] }, { links: [link("e", { lens_results: [yes] } as Partial<Link>)], removed: [] });
    expect(client.getQueryState(listKey(k))!.isInvalidated).toBe(true);
  });
});

describe("a search after a write folds case like the server: ASCII only (review 1)", () => {
  test("a row titled Ñandú doesn't join the search ñandú (SQLite's lower() leaves Ñ), and ñandú does", () => {
    const k = key({ q: "ñandú" });
    const data = pages([link("old", { title: "ñandú viejo" })], { total: 1 });
    const upper = mergeList(data, k, lib, { links: [link("u", { title: "Ñandú", created_at: "2026-02-01" })], removed: [] });
    expect(listedIds(upper.data)).toEqual(["old"]);
    const lower = mergeList(data, k, lib, { links: [link("l", { title: "ñandú", created_at: "2026-02-01" })], removed: [] });
    expect(listedIds(lower.data)).toEqual(["l", "old"]);
  });
});

describe("a count read again after a write (review 1)", () => {
  test("a later write's count isn't overwritten by a read that started before it", async () => {
    const client = new QueryClient();
    seedList(client, newestFirst(50), allLinks, { more: true, total: 100 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    globalThis.fetch = (async () => {
      // The first read counts the row added (101) but not the delete after it; a read after both counts 100.
      if (++reads === 1) return (await gate, Response.json({ links: [], next: "x", total: 101 }));
      return Response.json({ links: [], next: "x", total: 100 });
    }) as unknown as typeof fetch;
    // A row this list hasn't loaded: its count is read again.
    patchLists(client, lib, { links: [link("far", { created_at: "2025-01-01" })], removed: [] });
    // Before that read answers, a loaded row is deleted: 99.
    patchLists(client, lib, { links: [], removed: ["l3"] });
    expect(totalOf(client)).toBe(99);
    release();
    await Bun.sleep(10);
    // 101 is never applied: the count is read again after the delete (QA T3: dropping it left the add uncounted).
    expect(totalOf(client)).toBe(100);
    expect(reads).toBe(2);
  });
});

describe("a count read again after two writes (review 2)", () => {
  test("a second write's read is its own: it doesn't apply the count an earlier read started before that write", async () => {
    const client = new QueryClient();
    seedList(client, newestFirst(50), allLinks, { more: true, total: 100 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    globalThis.fetch = ((orig) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("limit=1")) return orig(input, init);
      // The first read answers the count as of the first write, after the second write was made.
      if (++reads === 1) return (await gate, Response.json({ links: [], next: "x", total: 101 }));
      return Response.json({ links: [], next: "x", total: 102 });
    }) as typeof fetch)(globalThis.fetch);
    // Two rows this list hasn't loaded, one write each: each count is read again.
    patchLists(client, lib, { links: [link("far1", { created_at: "2025-01-01" })], removed: [] });
    patchLists(client, lib, { links: [link("far2", { created_at: "2025-01-02" })], removed: [] });
    await Bun.sleep(10);
    release();
    await Bun.sleep(10);
    expect(totalOf(client)).toBe(102);
  });
});

describe("QA of #112 round 1", () => {
  test("T1: a row deleted while the next page is on the way stays deleted when that page comes, and so does the count", async () => {
    const client = new QueryClient();
    client.setQueryData(libraryKey, emptyLibrary);
    const rows = newestFirst(51);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes("cursor=")) return (await gate, Response.json({ links: [wire(rows[50]!)], next: null, total: null }));
      return Response.json({ links: rows.slice(0, 50).map(wire), next: "c2", total: 51 });
    }) as typeof fetch;
    await client.fetchInfiniteQuery(listOptions(allLinks));
    const observer = new InfiniteQueryObserver(client, { ...listOptions(allLinks), staleTime: Infinity });
    const off = observer.subscribe(() => {});
    const next = observer.fetchNextPage();
    await Bun.sleep(5);
    patchLists(client, lib, { links: [], removed: ["l0"] });
    expect(totalOf(client)).toBe(50);
    release();
    await next;
    expect(listed(client).map((l) => l.id)).not.toContain("l0");
    expect(listed(client)).toHaveLength(50);
    expect(totalOf(client)).toBe(50);
    off();
  });

  test("3b: typing a search reads the list after the pause; clearing it reads at once", () => {
    expect(searchDelay("async", "async c")).toBe(SEARCH_DEBOUNCE_MS);
    expect(searchDelay("", "a")).toBe(SEARCH_DEBOUNCE_MS);
    expect(searchDelay("async cache", "")).toBe(0);
    // Spaces alone don't change the search the server gets.
    expect(searchDelay("async", "async ")).toBe(0);
  });
});

describe("the library read again (review 1)", () => {
  test("invalidating the library invalidates the lists too, so a link added elsewhere shows", async () => {
    const client = new QueryClient();
    client.setQueryData<Library>(libraryKey, emptyLibrary);
    seedList(client, newestFirst(3));
    await invalidateLibrary(client);
    expect(client.getQueryState(libraryKey)!.isInvalidated).toBe(true);
    expect(client.getQueryState(listKey(allLinks))!.isInvalidated).toBe(true);
  });
});

const listedIds = (data: ListData) => data.pages.flatMap((p) => p.links.map((l) => l.id));
