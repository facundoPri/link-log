import { useCallback } from "react";
import { QueryClient, replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRead } from "./api";
import type { Batch, Counts, Job, Lens, LibraryPatch, Library, Link, LinkDetails, Tag, WireLibrary, WireLink } from "./types";

// How library data stays current:
// - A view reads the cache, shows it right away and revalidates when it opens and when the window
//   regains focus or the network comes back.
// - While work is in flight (`busy`) the page polls `GET /api/batches?active`, which is about 1 KB, never the library:
//   it merges the batches' counters into the cache, and reads the links of the jobs that settled (`GET /api/links?ids=`,
//   from the jobs poll in entities.ts) with `reloadLinks`.
// - A write answers with a `LibraryPatch`, the rows it touched, which `patchLibrary` merges into the cache. An
//   action that starts work without returning one invalidates the library once the server accepts the work, so its
//   batch shows in Activity and polling starts.
// - The list holds compact rows (`Link`): what a row draws and what the filters read, with a tag as `[id, origin, p]`
//   that `hydrateLink` resolves against the tag list. What only the link panel shows comes from
//   `GET /api/links/:id/details`, cached per link and read again when a patch names that link.
// - The sidebar's numbers come from `GET /api/counts`, which every change to the library invalidates: a write, a
//   settled job, a read of the whole library. A poll that finds nothing new leaves them alone.
export const libraryKey = ["library"] as const;
export const countsKey = ["counts"] as const;
export const linkDetailsKey = (id: string) => ["link-details", id] as const;
export const POLL_MS = 1800;

export const emptyLibrary: Library = {
  links: [],
  tags: [],
  lenses: [],
  batches: [],
  capabilities: { markdown: false, jev: false, provider: "typesafe" },
};

/** Work is in flight while a link is processing or a batch has active jobs. */
export const busy = (library: Library | undefined) =>
  !!library && (library.links.some((l) => l.processing) || library.batches.some((b) => b.active > 0));

/** One cache per signed-in account; it is dropped with the account. */
export const createQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** A row as the list holds it: each `[id, origin, p]` tag becomes the tag with the link's origin and confidence. A tag the list does not have is dropped. */
export function hydrateLink(link: WireLink, tags: ReadonlyMap<string, Tag>): Link {
  return {
    ...link,
    tags: link.tags.flatMap(([id, origin, probability]) => {
      const tag = tags.get(id);
      return tag ? [{ ...tag, origin, probability }] : [];
    }),
  };
}

const byId = (tags: Tag[]) => new Map(tags.map((t) => [t.id, t]));

/** `GET /api/library` as the cache holds it. */
export function hydrateLibrary(wire: WireLibrary): Library {
  const tags = byId(wire.tags);
  return { ...wire, links: wire.links.map((l) => hydrateLink(l, tags)) };
}

/** The whole library from `GET /api/library`. It reads again when a view opens or the window regains focus, never on a timer. */
export function useLibrary() {
  return useQuery({
    queryKey: libraryKey,
    queryFn: async ({ signal, client }) => {
      const library = hydrateLibrary(await apiRead<WireLibrary>("/library", signal));
      // What a poll or a refocus brought can move any count.
      if (client.getQueryData(countsKey)) void client.invalidateQueries({ queryKey: countsKey });
      return library;
    },
    // Kept while no view reads it (Settings), for as long as the account's client lives.
    gcTime: Infinity,
  });
}

export const batchJobsKey = (batchId: string) => ["batch", batchId] as const;
export const isLive = (job: Pick<Job, "status">) => ["queued", "running", "waiting"].includes(job.status);

export const activeBatchesKey = ["active-batches"] as const;
// The library lists the 30 newest batches (see Library in GLOSSARY.md).
const BATCHES_LISTED = 30;
/** The most links `GET /api/links?ids=` answers in one request. */
const LINKS_PER_READ = 100;

/**
 * One poll while work is in flight: the batches that have active jobs, and the ones the cache holds as active (so the
 * one that just finished reports its final counters). The answer is merged into the cached library's batches; the
 * rows, the tags and the counts are not read. What it does not carry is found by its own means:
 * - A batch the cache has never listed (work started elsewhere) means links the page does not hold: the library is read.
 * - Nothing active while a link still reads processing, and no batch's jobs being watched to settle it: those links are
 *   read, so `busy` can end. (When jobs are watched, the jobs poll reads the links of the jobs that settle.)
 */
export const activeBatchesOptions = {
  queryKey: activeBatchesKey,
  queryFn: async ({ signal, client }: { signal: AbortSignal; client: QueryClient }) => {
    const held = client.getQueryData<Library>(libraryKey)?.batches.filter((b) => b.active > 0).map((b) => b.id) ?? [];
    const { batches } = await apiRead<{ batches: Batch[] }>(`/batches?active${held.length ? `&ids=${held.join()}` : ""}`, signal);
    const library = client.getQueryData<Library>(libraryKey);
    if (!library) return batches;
    const listed = new Set(library.batches.map((b) => b.id));
    const oldest = library.batches.at(-1)?.created_at ?? "";
    // An active batch older than the 30 newest is never listed; it must not read the library on every poll.
    if (batches.some((b) => !listed.has(b.id) && (library.batches.length < BATCHES_LISTED || b.created_at > oldest))) {
      void client.invalidateQueries({ queryKey: libraryKey });
      return batches;
    }
    const merged = mergePatch(library, { links: [], removed: [], batches });
    if (merged !== library) client.setQueryData(libraryKey, merged);
    const stuck = merged.links.filter((l) => l.processing).map((l) => l.id);
    const watched = client.getQueriesData<Job[]>({ queryKey: ["batch"] }).some(([, jobs]) => jobs?.some(isLive));
    if (!batches.some((b) => b.active > 0) && stuck.length && !watched) await reloadLinks(client, stuck, signal);
    return batches;
  },
};

/** Polls the active batches while work is in flight (`busy`). Call it once, where the library is shown. */
export function useActiveBatches() {
  const { data } = useLibrary();
  useQuery({ ...activeBatchesOptions, enabled: busy(data), refetchInterval: POLL_MS, notifyOnChangeProps: [] });
}

/**
 * Reads these links again, as a write's patch carries them, and merges them into the library (`GET /api/links?ids=`,
 * up to 100 per request). The counts are read again once, after the links are in the cache.
 */
export async function reloadLinks(client: QueryClient, ids: string[], signal: AbortSignal) {
  const chunks = Array.from({ length: Math.ceil(ids.length / LINKS_PER_READ) }, (_, i) => ids.slice(i * LINKS_PER_READ, (i + 1) * LINKS_PER_READ));
  const parts = await Promise.all(chunks.map((chunk) => apiRead<LibraryPatch>(`/links?ids=${chunk.join()}`, signal)));
  const patch: LibraryPatch = { links: parts.flatMap((p) => p.links), removed: parts.flatMap((p) => p.removed) };
  if (ids.length) patchLibrary(client, patch);
}

const TAG_FIELDS = ["name", "description", "threshold", "version"] as const;
// The order of GET /library: newest save first, then newest created, then id.
const recency = (l: Link) => l.last_saved_at ?? l.created_at;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const newestFirst = (a: Link, b: Link) => cmp(recency(b), recency(a)) || cmp(b.created_at, a.created_at) || cmp(b.id, a.id);

/** Makes each link's tags the tag list's rows (renamed, edited, deleted), keeping every link that needs no change. */
function reconcileTags(links: Link[], tags: Tag[]) {
  const byId = new Map(tags.map((t) => [t.id, t]));
  return links.map((link) => {
    let changed = false;
    const next = link.tags.flatMap((t) => {
      const current = byId.get(t.id);
      if (!current) return (changed = true), [];
      if (TAG_FIELDS.every((f) => current[f] === t[f])) return [t];
      return (changed = true), [{ ...current, origin: t.origin, probability: t.probability }];
    });
    return changed ? { ...link, tags: next } : link;
  });
}

/** Drops the results of lenses that no longer exist, keeping every link that has none. */
function reconcileLenses(links: Link[], lenses: Lens[]) {
  const ids = new Set(lenses.map((l) => l.id));
  return links.map((link) =>
    link.lens_results.every((r) => ids.has(r.lens_id)) ? link : { ...link, lens_results: link.lens_results.filter((r) => ids.has(r.lens_id)) },
  );
}

/**
 * Puts what a write answered into the library: touched links replace theirs by id (a new link is placed where the
 * list sorts it), `removed` links leave, a tag or lens list replaces the old one and every link follows it (a rename,
 * a deleted tag, a deleted lens's results), and batches merge by id into the newest 30. Rows the patch does not name
 * keep their identity, so nothing that reads them re-renders. The capabilities stay as the first read gave them.
 */
export function mergePatch(library: Library, patch: LibraryPatch): Library {
  let { links, tags, lenses, batches } = library;
  if (patch.tags) {
    tags = patch.tags;
    links = reconcileTags(links, tags);
  }
  if (patch.lenses) {
    lenses = patch.lenses;
    links = reconcileLenses(links, lenses);
  }
  if (patch.links.length || patch.removed.length) {
    const removed = new Set(patch.removed);
    const known = byId(tags);
    const incoming = new Map(patch.links.map((l) => [l.id, hydrateLink(l, known)]));
    const placed = new Set<string>();
    let moved = false;
    const next: Link[] = [];
    for (const link of links) {
      if (removed.has(link.id)) continue;
      const row = incoming.get(link.id);
      if (!row) next.push(link);
      else {
        placed.add(link.id);
        if (recency(row) !== recency(link) || row.created_at !== link.created_at) moved = true;
        next.push(row);
      }
    }
    for (const row of incoming.values()) if (!placed.has(row.id) && !removed.has(row.id)) (moved = true), next.push(row);
    links = moved ? next.sort(newestFirst) : next;
  }
  if (patch.batches?.length) {
    const incoming = new Map(patch.batches.map((b) => [b.id, b]));
    // A batch whose numbers did not change keeps its identity, so a poll that finds nothing new changes nothing.
    const merged: Batch[] = [
      ...batches.map((b) => (incoming.has(b.id) ? replaceEqualDeep(b, incoming.get(b.id)!) : b)),
      ...patch.batches.filter((b) => !batches.some((x) => x.id === b.id)),
    ];
    const next = merged.sort((a, b) => cmp(b.created_at, a.created_at)).slice(0, BATCHES_LISTED);
    if (next.length !== batches.length || next.some((b, i) => b !== batches[i])) batches = next;
  }
  const unchanged = links.length === library.links.length && links.every((l, i) => l === library.links[i]);
  if (unchanged && tags === library.tags && lenses === library.lenses && batches === library.batches) return library;
  return { ...library, links: unchanged ? library.links : links, tags, lenses, batches };
}

/**
 * Puts a write's answer in the cache. In-flight reads are cancelled first, so an older response can't overwrite it,
 * and the counts are read again. Before the library has loaded there is nothing to merge into: it is fetched instead.
 */
export function patchLibrary(client: QueryClient, patch: LibraryPatch) {
  // The counts are asked for first: rendering the new rows blocks the page, and their request travels meanwhile.
  void client.invalidateQueries({ queryKey: countsKey });
  void client.cancelQueries({ queryKey: libraryKey });
  // What the link panel read about these links may have changed with them; a deleted link's details are gone.
  for (const { id } of patch.links) void client.invalidateQueries({ queryKey: linkDetailsKey(id) });
  for (const id of patch.removed) client.removeQueries({ queryKey: linkDetailsKey(id) });
  const current = client.getQueryData<Library>(libraryKey);
  if (!current) return void client.invalidateQueries({ queryKey: libraryKey });
  client.setQueryData(libraryKey, mergePatch(current, patch));
  // A row that names a tag the cache has never listed (created on another device): the rows need the whole list to name it.
  const listed = new Set((patch.tags ?? current.tags).map((t) => t.id));
  if (patch.links.some((l) => l.tags.some(([id]) => !listed.has(id)))) void client.invalidateQueries({ queryKey: libraryKey });
}

export function usePatchLibrary() {
  const client = useQueryClient();
  return useCallback((patch: LibraryPatch) => patchLibrary(client, patch), [client]);
}

/**
 * What the link panel shows about one link and the list does not carry (evaluations, full lens results, media,
 * hidden related URLs, content details, original metadata). Kept per link; a patch that names the link reads it again.
 */
export function useLinkDetails(id: string) {
  return useQuery({
    queryKey: linkDetailsKey(id),
    queryFn: ({ signal }) => apiRead<LinkDetails>(`/links/${id}/details`, signal),
  });
}

/** The sidebar's numbers for the whole library, from `GET /api/counts`. Undefined until the first answer. */
export function useCounts() {
  return useQuery({
    queryKey: countsKey,
    queryFn: ({ signal }) => apiRead<Counts>("/counts", signal),
    gcTime: Infinity,
  });
}

/** For responses that don't carry the library: fetch it again, which also starts polling for new work. */
export function useInvalidateLibrary() {
  const client = useQueryClient();
  return useCallback(() => client.invalidateQueries({ queryKey: libraryKey }), [client]);
}
