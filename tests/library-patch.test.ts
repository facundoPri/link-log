// FAC-600 slice 1: how the client merges what a write answers (a LibraryPatch) into the cached library. Since FAC-599
// (infinite scroll) the rows live in the list's pages, so the row cases read the cached list (tests/support/list-cache.ts).
import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { countsKey, emptyLibrary, libraryKey, mergePatch, patchLibrary } from "../src/library";
import { keepKnown } from "../src/lib/keepKnown";
import { listed, seedList, totalOf } from "./support/list-cache";
import type { Batch, Lens, Library, Link, LibraryPatch, Tag, WireLink } from "../src/types";

const tag = (id: string, name = id, version = 1): Tag => ({ id, name, description: "", threshold: 0.8, version });
const link = (id: string, over: Partial<Link> = {}): Link =>
  ({ id, title: id, tags: [], evaluations: [], lens_results: [], created_at: "2026-01-01", last_saved_at: null, attention_kind: null, processing: false, ...over }) as unknown as Link;
const batch = (id: string, created_at: string, over: Partial<Batch> = {}): Batch =>
  ({ id, kind: "extract", config: "{}", created_at, total: 1, done: 0, failed: 0, retryable_failed: 0, cancelled: 0, active: 1, waiting: 0, ...over }) as Batch;
const lens = (id: string, version = 1): Lens => ({ id, name: id, type: "noul", version, threshold: 0.8 }) as unknown as Lens;
const lib = (over: Partial<Library> = {}): Library => ({ ...emptyLibrary, ...over });
/** A client holding this library, and its rows as the loaded list of All links. */
function holding(links: Link[], over: Partial<Library> = {}) {
  const client = new QueryClient();
  client.setQueryData(libraryKey, lib(over));
  seedList(client, links);
  return client;
}
/** A row as the Worker sends it: each tag is `[id, origin, p]`. */
const wire = (l: Link): WireLink => ({ ...l, tags: l.tags.map((t) => [t.id, t.origin ?? "manual", t.probability ?? null] as const) as unknown as WireLink["tags"] });
const patch = ({ links = [], ...over }: Omit<Partial<LibraryPatch>, "links"> & { links?: Link[] } = {}): LibraryPatch => ({ links: links.map(wire), removed: [], ...over });

test("a changed link replaces its row by id and every other row keeps its identity", () => {
  const [a, b, c] = [link("a"), link("b"), link("c")];
  const client = holding([a, b, c]);
  patchLibrary(client, patch({ links: [link("b", { title: "new" })] }));
  const rows = listed(client);
  expect(rows.map((l) => l.id)).toEqual(["a", "b", "c"]);
  expect(rows[1]!.title).toBe("new");
  expect(rows[0]).toBe(a);
  expect(rows[2]).toBe(c);
});

test("a patch with nothing in it returns the same library", () => {
  const before = lib();
  expect(mergePatch(before, patch())).toBe(before);
});

test("a link the cache does not hold yet is added where the list sorts it, newest save first", () => {
  const old = link("old", { created_at: "2026-01-01" });
  const mid = link("mid", { created_at: "2026-02-01" });
  const client = holding([mid, old]);
  patchLibrary(client, patch({ links: [link("new", { created_at: "2026-03-01" })] }));
  expect(listed(client).map((l) => l.id)).toEqual(["new", "mid", "old"]);
  expect(listed(client)[1]).toBe(mid);
  expect(totalOf(client)).toBe(3);
});

test("saving a link again moves it to the top", () => {
  const client = holding([link("a", { created_at: "2026-02-01" }), link("b", { created_at: "2026-01-01" })]);
  patchLibrary(client, patch({ links: [link("b", { created_at: "2026-01-01", last_saved_at: "2026-04-01" })] }));
  expect(listed(client).map((l) => l.id)).toEqual(["b", "a"]);
});

test("removed links leave the list and unknown ids are ignored", () => {
  const [a, b] = [link("a"), link("b")];
  const client = holding([a, b]);
  patchLibrary(client, patch({ removed: ["a", "zzz"] }));
  expect(listed(client)).toEqual([b]);
  expect(listed(client)[0]).toBe(b);
  expect(totalOf(client)).toBe(1);
});

test("the tag list replaces the old one and links take its name, description and version", () => {
  const tagged = link("a", { tags: [{ ...tag("t1", "old"), origin: "manual" }, { ...tag("t2"), origin: "auto" }] });
  const untouched = link("b");
  const client = holding([tagged, untouched], { tags: [tag("t1", "old"), tag("t2")] });
  patchLibrary(client, patch({ tags: [tag("t1", "renamed", 2), tag("t2")] }));
  expect(client.getQueryData<Library>(libraryKey)!.tags.map((t) => t.name)).toEqual(["renamed", "t2"]);
  expect(listed(client)[0]!.tags).toEqual([{ ...tag("t1", "renamed", 2), origin: "manual" }, { ...tag("t2"), origin: "auto" }]);
  expect(listed(client)[1]).toBe(untouched);
});

test("deleting a tag takes it off every link, and a link without it keeps its identity", () => {
  const withIt = link("a", { tags: [{ ...tag("t1"), origin: "manual" }, { ...tag("t2"), origin: "manual" }] });
  const without = link("b", { tags: [{ ...tag("t2"), origin: "manual" }] });
  const client = holding([withIt, without], { tags: [tag("t1"), tag("t2")] });
  patchLibrary(client, patch({ tags: [tag("t2")] }));
  expect(listed(client)[0]!.tags.map((t) => t.id)).toEqual(["t2"]);
  expect(listed(client)[1]).toBe(without);
});

test("a link in the same patch carries its own tags and is not rewritten from the list", () => {
  const client = holding([], { tags: [tag("t1")] });
  patchLibrary(client, patch({ tags: [tag("t1", "t1", 1), tag("t2")], links: [link("a", { tags: [{ ...tag("t2"), origin: "manual" }] })] }));
  expect(listed(client)[0]!.tags.map((t) => t.id)).toEqual(["t2"]);
});

test("deleting a lens drops its results from every link", () => {
  const result = (id: string) => ({ lens_id: id }) as unknown as Link["lens_results"][number];
  const [a, b] = [link("a", { lens_results: [result("l1"), result("l2")] }), link("b", { lens_results: [result("l2")] })];
  const client = holding([a, b], { lenses: [lens("l1"), lens("l2")] });
  patchLibrary(client, patch({ lenses: [lens("l2")] }));
  expect(client.getQueryData<Library>(libraryKey)!.lenses.map((l) => l.id)).toEqual(["l2"]);
  expect(listed(client)[0]!.lens_results.map((r) => r.lens_id)).toEqual(["l2"]);
  expect(listed(client)[1]).toBe(b);
});

test("editing a lens replaces it and keeps every link", () => {
  const a = link("a");
  const client = holding([a], { lenses: [lens("l1")] });
  patchLibrary(client, patch({ lenses: [lens("l1", 2)] }));
  expect(client.getQueryData<Library>(libraryKey)!.lenses[0]!.version).toBe(2);
  expect(listed(client)[0]).toBe(a);
});

test("batches merge by id, newest first, and only the 30 newest stay listed", () => {
  const listed = Array.from({ length: 30 }, (_, i) => batch(`b${i}`, `2026-01-${String(30 - i).padStart(2, "0")}`));
  const next = mergePatch(lib({ batches: listed }), patch({ batches: [batch("fresh", "2026-02-01"), batch("b0", "2026-01-30", { active: 0, done: 1 })] }));
  expect(next.batches).toHaveLength(30);
  expect(next.batches[0]!.id).toBe("fresh");
  expect(next.batches.find((b) => b.id === "b0")!.done).toBe(1);
  expect(next.batches.some((b) => b.id === "b29")).toBe(false);
  expect(next.batches[2]).toBe(listed[1]!);
});

test("the capabilities the first read gave stay", () => {
  const before = lib({ capabilities: { markdown: true, jev: true, provider: "fixture" } });
  expect(mergePatch(before, patch({ links: [link("a")] })).capabilities).toBe(before.capabilities);
});

test("deleted tags leave the tag filter, and nothing else is rebuilt", () => {
  const library = mergePatch(lib({ tags: [tag("t1"), tag("t2")] }), patch({ removed: ["a", "b"], tags: [tag("t2")] }));
  expect(keepKnown(["t1", "t2"], new Set(library.tags.map((t) => t.id)))).toEqual(["t2"]);
  const picked = ["t2"];
  expect(keepKnown(picked, new Set(library.tags.map((t) => t.id)))).toBe(picked);
});

test("patchLibrary writes the merge into the cache, cancels reads in flight and refreshes the counts", async () => {
  const client = holding([link("a"), link("b")]);
  client.setQueryData(countsKey, { all: 2 });
  let cancelled = 0, countsStale = false;
  const cancel = client.cancelQueries.bind(client);
  client.cancelQueries = ((...args: Parameters<typeof cancel>) => (cancelled++, cancel(...args))) as typeof cancel;
  patchLibrary(client, patch({ removed: ["a"] }));
  expect(listed(client).map((l) => l.id)).toEqual(["b"]);
  expect(cancelled).toBe(1);
  countsStale = client.getQueryState(countsKey)!.isInvalidated;
  expect(countsStale).toBe(true);
});

test("a patch that arrives before the library has loaded asks for the library instead", () => {
  const client = new QueryClient();
  let invalidated = false;
  client.setQueryData(countsKey, { all: 0 });
  const invalidate = client.invalidateQueries.bind(client);
  client.invalidateQueries = ((filters: { queryKey?: unknown }) => {
    if (JSON.stringify(filters?.queryKey) === JSON.stringify(libraryKey)) invalidated = true;
    return invalidate(filters as never);
  }) as typeof invalidate;
  patchLibrary(client, patch({ links: [link("a")] }));
  expect(client.getQueryData(libraryKey)).toBeUndefined();
  expect(invalidated).toBe(true);
});
