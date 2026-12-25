// FAC-600 slice 2: while work runs, the page asks `GET /api/batches?active` instead of the whole library, merges the
// batches it gets into the cached library, and reads the links of settled jobs on their own. An idle poll leaves the
// library, its rows and the counts untouched.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { activeBatchesOptions, busy, countsKey, emptyLibrary, libraryKey, openFailuresKey, reloadLinks } from "../src/library";
import type { Batch, Library, Link, OpenFailures } from "../src/types";
import { listed, seedList } from "./support/list-cache";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

const link = (id: string, over: Partial<Link> = {}) =>
  ({ id, title: id, tags: [], evaluations: [], lens_results: [], created_at: "2026-01-01", last_saved_at: null, attention_kind: null, processing: false, ...over }) as unknown as Link;
const batch = (id: string, over: Partial<Batch> = {}) =>
  ({ id, kind: "autotag", config: "{}", created_at: "2026-02-01", total: 10, done: 0, failed: 0, retryable_failed: 0, cancelled: 0, active: 10, waiting: 0, usage: null, ...over }) as Batch;

let client: QueryClient;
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
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

/** The library and counts queries registered as the app registers them, so an invalidation knows how to refetch. */
async function primed({ links = [], ...library }: Partial<Library> & { links?: Link[] }) {
  answers["/api/library"] = () => ({ ...emptyLibrary, ...library });
  // The rows the page shows: the loaded list of All links.
  seedList(client, links);
  answers["/api/counts"] = () => ({ all: 0 });
  const library_ = { queryKey: libraryKey, queryFn: async () => (await fetch("/api/library")).json() };
  // The page watches the library, so invalidating it reads it again; nothing watches the counts here.
  new QueryObserver(client, library_).subscribe(() => {});
  await client.fetchQuery(library_);
  await client.fetchQuery({ queryKey: countsKey, queryFn: async () => (await fetch("/api/counts")).json() });
  calls = [];
  return client.getQueryData<Library>(libraryKey)!;
}
const poll = () => client.fetchQuery({ ...activeBatchesOptions, staleTime: 0 });
const cached = () => client.getQueryData<Library>(libraryKey)!;

test("a poll with nothing new asks for the active batches only, and the library keeps its identity", async () => {
  const before = await primed({ links: [link("l1", { processing: true })], batches: [batch("b1")] });
  answers["/api/batches"] = () => ({ batches: [batch("b1")] });
  await poll();
  expect(calls).toEqual(["/api/batches?active&ids=b1"]);
  expect(cached()).toBe(before);
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(false);
});

test("a counter that moved is merged into its batch; the rows are not touched", async () => {
  const before = await primed({ links: [link("l1", { processing: true })], batches: [batch("b1"), batch("b0", { created_at: "2026-01-01", active: 0, done: 5, total: 5 })] });
  const rows = listed(client);
  answers["/api/batches"] = () => ({ batches: [batch("b1", { done: 4, active: 6 })] });
  await poll();
  expect(cached().batches.find((b) => b.id === "b1")).toMatchObject({ done: 4, active: 6 });
  expect(cached().batches[1]).toBe(before.batches[1]!);
  expect(listed(client)).toBe(rows);
  expect(calls).toEqual(["/api/batches?active&ids=b1"]);
});

test("the poll names every batch the page holds as active, so one that finished reports its final counters", async () => {
  await primed({ links: [link("l1", { processing: true })], batches: [batch("b2", { created_at: "2026-03-01" }), batch("b1"), batch("b0", { created_at: "2026-01-01", active: 0, total: 3, done: 3 })] });
  answers["/api/batches"] = () => ({ batches: [batch("b2"), batch("b1", { active: 0, done: 10 })] });
  await poll();
  expect(calls).toEqual(["/api/batches?active&ids=b2,b1"]);
  expect(cached().batches.find((b) => b.id === "b1")).toMatchObject({ active: 0, done: 10 });
});

test("with no active batch held the poll asks for the active ones alone", async () => {
  await primed({ links: [link("l1", { processing: true })], batches: [] });
  answers["/api/batches"] = () => ({ batches: [] });
  answers["/api/links"] = () => ({ links: [link("l1")], removed: [] });
  await poll();
  expect(calls[0]).toBe("/api/batches?active");
});

test("a batch the page has never seen (started elsewhere) reads the whole library once", async () => {
  await primed({ links: [], batches: [batch("b1", { active: 0 })] });
  answers["/api/batches"] = () => ({ batches: [batch("b9", { created_at: "2026-05-01" })] });
  answers["/api/library"] = () => ({ ...emptyLibrary, links: [link("l9", { processing: true })], batches: [batch("b9", { created_at: "2026-05-01" }), batch("b1", { active: 0 })] });
  await poll();
  await client.getQueryCache().find({ queryKey: libraryKey })!.promise;
  expect(calls).toEqual(["/api/batches?active", "/api/library"]);
  expect(cached().batches.map((b) => b.id)).toEqual(["b9", "b1"]);
});

test("an active batch older than the 30 newest the library lists does not reload the library", async () => {
  const listed = Array.from({ length: 30 }, (_, i) => batch(`n${i}`, { created_at: `2026-04-${String(i + 1).padStart(2, "0")}`, active: 0, done: 10 }));
  await primed({ links: [link("l1", { processing: true })], batches: listed });
  answers["/api/batches"] = () => ({ batches: [batch("old", { created_at: "2025-01-01" })] });
  await poll();
  expect(calls).toEqual(["/api/batches?active"]);
});

test("an active batch that only the open failures hold is followed until it ends", async () => {
  const listed = Array.from({ length: 30 }, (_, i) => batch(`n${i}`, { created_at: `2026-04-${String(i + 1).padStart(2, "0")}`, active: 0, done: 10 }));
  await primed({ links: [], batches: listed });
  const old = (over: Partial<Batch>) => batch("old", { created_at: "2025-01-01", failed: 1, ...over });
  const held = () => client.getQueryData<OpenFailures>(openFailuresKey)!;
  client.setQueryData<OpenFailures>(openFailuresKey, { batches: [old({ active: 9 })], failures: [{ id: "j", batch_id: "old", error: null, reason: null }] });
  expect(busy(cached(), [], held())).toBe(true);
  const reread = () => client.getQueryState(openFailuresKey)!.isInvalidated;
  answers["/api/batches"] = () => ({ batches: [old({ active: 9 })] });
  await poll();
  expect(calls).toEqual(["/api/batches?active&ids=old"]);
  expect(reread()).toBe(false);
  // One that waited for its extraction is queued now.
  answers["/api/batches"] = () => ({ batches: [old({ active: 9, waiting: 1 })] });
  await poll();
  expect(reread()).toBe(true);
  client.setQueryData<OpenFailures>(openFailuresKey, (open) => open);
  expect(reread()).toBe(false);
  // Its last job ends well: the open failures are read again, and with them the batch.
  answers["/api/batches"] = () => ({ batches: [old({ active: 0, done: 9 })] });
  await poll();
  expect(reread()).toBe(true);
});

test("an older batch the answer leaves out has ended too", async () => {
  await primed({ links: [], batches: Array.from({ length: 30 }, (_, i) => batch(`n${i}`, { active: 0, done: 10 })) });
  client.setQueryData<OpenFailures>(openFailuresKey, { batches: [batch("old", { created_at: "2025-01-01", failed: 1, active: 1 })], failures: [] });
  answers["/api/batches"] = () => ({ batches: [] });
  await poll();
  expect(client.getQueryState(openFailuresKey)!.isInvalidated).toBe(true);
});

test("open failures that never answer hold back neither the poll nor themselves", async () => {
  const newest = Array.from({ length: 30 }, (_, i) => batch(`n${i}`, { created_at: `2026-04-${String(i + 1).padStart(2, "0")}`, active: i < 2 ? 10 : 0, done: i < 2 ? 0 : 10 }));
  await primed({ links: [], batches: newest });
  const old = (over: Partial<Batch>) => batch("old", { created_at: "2025-01-01", failed: 1, ...over });
  client.setQueryData<OpenFailures>(openFailuresKey, { batches: [old({ active: 9 })], failures: [] });
  let reads = 0;
  const stop = new QueryObserver(client, { queryKey: openFailuresKey, staleTime: Infinity, queryFn: () => (reads++, new Promise<OpenFailures>(() => {})) }).subscribe(() => {});
  const settles = () => Promise.race([poll().then(() => true), Bun.sleep(200).then(() => false)]);
  // A listed batch fails a job, and the older one moves: both are news for the open failures.
  answers["/api/batches"] = () => ({ batches: [batch("n0", { created_at: "2026-04-01", active: 9, failed: 1 }), batch("n1", { created_at: "2026-04-02" }), old({ active: 8, done: 1 })] });
  expect(await settles()).toBe(true);
  expect(reads).toBe(1);
  // The next poll still says that another run finished, and does not start the waiting read over.
  answers["/api/batches"] = () => ({ batches: [batch("n0", { created_at: "2026-04-01", active: 9, failed: 1 }), batch("n1", { created_at: "2026-04-02", active: 0, done: 10 }), old({ active: 8, done: 1 })] });
  expect(await settles()).toBe(true);
  expect(cached().batches.find((b) => b.id === "n1")!.active).toBe(0);
  expect(reads).toBe(1);
  stop();
});

test("nothing active while a link still reads processing: those links are read again, once", async () => {
  await primed({ links: [link("l1", { processing: true }), link("l2")], batches: [batch("b1", { active: 0, done: 10 })] });
  answers["/api/batches"] = () => ({ batches: [] });
  answers["/api/links"] = () => ({ links: [link("l1", { title: "Done" })], removed: [] });
  await poll();
  expect(calls).toEqual(["/api/batches?active", "/api/links?ids=l1"]);
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(true);
  expect(listed(client).find((l) => l.id === "l1")).toMatchObject({ title: "Done", processing: false });
  expect(busy(cached(), listed(client))).toBe(false);
});

test("busy: a processing link or an active batch, nothing else", () => {
  expect(busy(undefined, [link("a", { processing: true })])).toBe(false);
  expect(busy({ ...emptyLibrary, batches: [batch("b", { active: 0 })] }, [link("a")])).toBe(false);
  expect(busy(emptyLibrary, [link("a", { processing: true })])).toBe(true);
  expect(busy({ ...emptyLibrary, batches: [batch("b")] }, [])).toBe(true);
});

test("reloading links patches them into the library and reads the counts again, a hundred ids per request", async () => {
  const ids = Array.from({ length: 230 }, (_, i) => `l${i}`);
  await primed({ links: ids.map((id) => link(id, { processing: true })), batches: [] });
  // Each request answers its own ids: even ones are renamed, odd ones are gone.
  answers["/api/links"] = (path) => {
    const asked = path.split("=")[1]!.split(",");
    return { links: asked.filter((_, i) => i % 2 === 0).map((id) => link(id, { title: "Done" })), removed: asked.filter((_, i) => i % 2 === 1) };
  };
  await reloadLinks(client, ids, new AbortController().signal);
  expect(calls.map((c) => c.split("=")[1]!.split(",").length)).toEqual([100, 100, 30]);
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(true);
  expect(listed(client)).toHaveLength(115);
  expect(listed(client).every((l) => l.title === "Done" && !l.processing)).toBe(true);
});

test("reloading no link asks for nothing", async () => {
  await primed({});
  await reloadLinks(client, [], new AbortController().signal);
  expect(calls).toEqual([]);
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(false);
});
