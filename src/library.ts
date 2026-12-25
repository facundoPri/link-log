import { useCallback } from "react";
import { QueryClient, replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRead } from "./api";
import type { Batch, Counts, DomainCount, Job, Lens, LibraryPatch, Library, Link, LinkDetails, OpenFailures, Tag, WholeLibrary, WireLibrary, WireLink } from "./types";
import { idsRootKey, listDefaults, listedLinks, listsKey, patchLists } from "./linkList";
import { cmp } from "./lib/order";
import { cachedRows, readRows, reconcileRows, storeRows } from "./linkRows";
import { savedLinksOf } from "./browser/saved";

// How library data stays current:
// - A view reads the cache, shows it right away and revalidates when it opens and when the window
//   regains focus or the network comes back.
// - While work is in flight (`busy`) the page polls `GET /api/batches?active`, which is about 1 KB, never the library:
//   it merges the batches' counters into the cache, and reads the links of the jobs that settled (`GET /api/links?ids=`,
//   from the jobs poll in entities.ts) with `reloadLinks`.
// - A write answers with a `LibraryPatch`, the rows it touched, which `patchLibrary` merges into the cache. An
//   action that starts work without returning one invalidates the library once the server accepts the work, so its
//   batch shows in Activity and polling starts.
// - The library holds the tags, lenses, batches and capabilities; the links come a page at a time (linkList.ts), and
//   rows outside the loaded pages are read by id (linkRows.ts). A row is compact (`Link`): what a row draws and what the
//   filters read, with a tag as `[id, origin, p]` that `hydrateLink` resolves against the tag list. What only the link panel shows comes from
//   `GET /api/links/:id/details`, cached per link and read again when a patch names that link.
// - The sidebar's numbers come from `GET /api/counts`, which every change to the library invalidates: a write, a
//   settled job, a read of the whole library. A poll that finds nothing new leaves them alone.
export const libraryKey = ["library"] as const;
export const countsKey = ["counts"] as const;
/** The open failures (`GET /api/open-failures`): what changes a link or a batch can open or close one, so they are read again with the counts. */
export const openFailuresKey = ["open-failures"] as const;
export const linkDetailsKey = (id: string) => ["link-details", id] as const;
export const POLL_MS = 1800;

export const emptyLibrary: Library = {
  tags: [],
  lenses: [],
  batches: [],
  capabilities: { markdown: false, jev: false, provider: "typesafe" },
};

/** Every row the page holds: the lists' loaded pages and the rows read by id. */
export const heldLinks = (client: QueryClient) => [...listedLinks(client), ...cachedRows(client).values()];

/** The batches the page holds: the ones the library lists, and the older ones that came with an open failure. */
export const heldBatches = (listed: readonly Batch[], open: OpenFailures | undefined) => {
  const known = new Set(listed.map((b) => b.id));
  return [...listed, ...(open?.batches ?? []).filter((b) => !known.has(b.id))];
};

/** Work is in flight while a batch has active jobs or a row the page shows is processing. */
export const busy = (library: Library | undefined, links: readonly Link[], open?: OpenFailures) =>
  !!library && (links.some((l) => l.processing) || heldBatches(library.batches, open).some((b) => b.active > 0));

/** The failures no later batch took, whichever batch they are in: Activity's Needs attention and the mark in the sidebar. */
export function useOpenFailures() {
  return useQuery({ queryKey: openFailuresKey, queryFn: ({ signal }) => apiRead<OpenFailures>("/open-failures", signal), gcTime: Infinity });
}

/** One cache per signed-in account; it is dropped with the account. */
export const createQueryClient = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryDefaults(listsKey, listDefaults);
  return client;
};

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

/** Rows as the Worker sends them, named against the tag list. */
export const hydrateLinks = (links: readonly WireLink[], tags: Tag[]) => {
  const known = byId(tags);
  return links.map((l) => hydrateLink(l, known));
};

/** `GET /api/library` with every link (an API client's shape; the page reads it without links). */
export function hydrateLibrary(wire: WireLibrary): WholeLibrary {
  return { ...wire, links: hydrateLinks(wire.links, wire.tags) };
}

/**
 * The library without its links (`GET /api/library?links=0`): tags, lenses, batches and capabilities. It reads again
 * when a view opens or the window regains focus, never on a timer.
 */
/** The library read: tags, lenses and batches, without the links (they come a page at a time). */
export const LIBRARY_PATH = "/library?links=0";

export const libraryOptions = {
  queryKey: libraryKey,
  queryFn: async ({ signal, client }: { signal: AbortSignal; client: QueryClient }) => {
    const library = await apiRead<Library>(LIBRARY_PATH, signal);
    // What a poll or a refocus brought can move any count.
    if (client.getQueryData(countsKey)) void client.invalidateQueries({ queryKey: countsKey });
    if (client.getQueryData(openFailuresKey)) void client.invalidateQueries({ queryKey: openFailuresKey });
    return library;
  },
  // Kept while no view reads it (Settings), for as long as the account's client lives.
  gcTime: Infinity,
};

export function useLibrary() {
  return useQuery(libraryOptions);
}

export const batchJobsKey = (batchId: string) => ["batch", batchId] as const;
export const isLive = (job: Pick<Job, "status">) => ["queued", "running", "waiting"].includes(job.status);

export const activeBatchesKey = ["active-batches"] as const;
// The library lists the 30 newest batches (see Library in GLOSSARY.md).
const BATCHES_LISTED = 30;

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
    const open = client.getQueryData<OpenFailures>(openFailuresKey);
    const held = heldBatches(client.getQueryData<Library>(libraryKey)?.batches ?? [], open).filter((b) => b.active > 0).map((b) => b.id);
    const { batches } = await apiRead<{ batches: Batch[] }>(`/batches?active${held.length ? `&ids=${held.join()}` : ""}`, signal);
    const library = client.getQueryData<Library>(libraryKey);
    if (!library) return batches;
    const listed = new Set(library.batches.map((b) => b.id));
    const oldest = library.batches.at(-1)?.created_at ?? "";
    // An active batch older than the 30 newest is never listed; it must not read the library on every poll.
    if (batches.some((b) => !listed.has(b.id) && (library.batches.length < BATCHES_LISTED || b.created_at > oldest))) {
      void invalidateLibrary(client);
      return batches;
    }
    const merged = mergePatch(library, { links: [], removed: [], batches });
    if (merged !== library) client.setQueryData(libraryKey, merged);
    // The open failures are read again when a listed batch has another one (a tab's job has no link whose reading would
    // say so): once, as the merge above settles that difference. And when anything moved in an older batch, which only
    // they hold: every poll finds that difference until the read answers, so one on its way is not started over.
    // Nothing here waits for that read: a slow one must not hold back the runs in progress.
    const news = new Map(batches.map((b) => [b.id, b]));
    const moved = (b: Batch) => (["active", "waiting", "done", "failed", "cancelled"] as const).some((n) => news.get(b.id)?.[n] !== b[n]);
    if (
      library.batches.some((b) => news.has(b.id) && news.get(b.id)!.failed !== b.failed) ||
      (open?.batches.some((b) => b.active > 0 && !listed.has(b.id) && moved(b)) && !client.isFetching({ queryKey: openFailuresKey }))
    )
      void client.invalidateQueries({ queryKey: openFailuresKey });
    const stuck = [...new Set(heldLinks(client).filter((l) => l.processing).map((l) => l.id))];
    const watched = client.getQueriesData<Job[]>({ queryKey: ["batch"] }).some(([, jobs]) => jobs?.some(isLive));
    if (!batches.some((b) => b.active > 0) && stuck.length && !watched) await reloadLinks(client, stuck, signal);
    return batches;
  },
};

/** Polls the active batches while work is in flight (`busy`). Call it once, where the library is shown, with the rows it shows. */
export function useActiveBatches(links: readonly Link[]) {
  const { data } = useLibrary();
  const open = useOpenFailures().data;
  useQuery({ ...activeBatchesOptions, enabled: busy(data, links, open), refetchInterval: POLL_MS, notifyOnChangeProps: [] });
}

/**
 * Reads these links again, as a write's patch carries them, and merges them into the library (`GET /api/links?ids=`,
 * up to 100 per request). The counts are read again once, after the links are in the cache.
 */
export async function reloadLinks(client: QueryClient, ids: string[], signal: AbortSignal) {
  if (!ids.length) return;
  patchLibrary(client, await readRows(ids, signal));
}

const TAG_FIELDS = ["name", "description", "threshold", "version"] as const;

/** Makes each link's tags the tag list's rows (renamed, edited, deleted), keeping every link that needs no change. */
export function reconcileTags(links: Link[], tags: Tag[]) {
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
export function reconcileLenses(links: Link[], lenses: Lens[]) {
  const ids = new Set(lenses.map((l) => l.id));
  return links.map((link) =>
    link.lens_results.every((r) => ids.has(r.lens_id)) ? link : { ...link, lens_results: link.lens_results.filter((r) => ids.has(r.lens_id)) },
  );
}

/**
 * Puts what a write answered into the library: a tag or lens list replaces the old one, and batches merge by id into
 * the newest 30. The rows go to the lists and the row cache (`patchLibrary`). The capabilities stay as the first read
 * gave them; a patch that changes nothing returns the same library.
 */
export function mergePatch(library: Library, patch: LibraryPatch): Library {
  let { tags, lenses, batches } = library;
  if (patch.tags) tags = patch.tags;
  if (patch.lenses) lenses = patch.lenses;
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
  if (tags === library.tags && lenses === library.lenses && batches === library.batches) return library;
  return { ...library, tags, lenses, batches };
}

/**
 * Puts a write's answer in the cache. In-flight reads are cancelled first, so an older response can't overwrite it,
 * and the counts are read again. Before the library has loaded there is nothing to merge into: it is fetched instead.
 */
export function patchLibrary(client: QueryClient, patch: LibraryPatch) {
  // The counts are asked for first: rendering the new rows blocks the page, and their request travels meanwhile.
  void client.invalidateQueries({ queryKey: countsKey });
  void client.invalidateQueries({ queryKey: openFailuresKey });
  if (patch.links.length || patch.removed.length) void client.invalidateQueries({ queryKey: domainsKey });
  void client.cancelQueries({ queryKey: libraryKey });
  // What the link panel read about these links may have changed with them; a deleted link's details are gone.
  for (const { id } of patch.links) void client.invalidateQueries({ queryKey: linkDetailsKey(id) });
  for (const id of patch.removed) client.removeQueries({ queryKey: linkDetailsKey(id) });
  const current = client.getQueryData<Library>(libraryKey);
  if (!current) return void invalidateLibrary(client);
  const library = mergePatch(current, patch);
  client.setQueryData(libraryKey, library);
  // A row that names a tag the cache has never listed (created on another device): the rows need the whole list to
  // name it, so the patch is merged once the library is read again.
  const listed = new Set(library.tags.map((t) => t.id));
  if (patch.links.some((l) => l.tags.some(([id]) => !listed.has(id)))) {
    void client.fetchQuery({ ...libraryOptions, staleTime: 0 }).then(
      (fresh) => fresh.tags.some((t) => !listed.has(t.id)) && patchLibrary(client, { ...patch, tags: undefined, lenses: undefined, batches: undefined }),
      () => {},
    );
  }
  const links = hydrateLinks(patch.links, library.tags);
  patchLists(client, library, { links, removed: patch.removed, tags: patch.tags, lenses: patch.lenses });
  if (patch.tags) reconcileRows(client, (rows) => reconcileTags(rows, library.tags));
  if (patch.lenses) reconcileRows(client, (rows) => reconcileLenses(rows, library.lenses));
  // A row read by id stays current; a link saved from a tab joins them, so its badge shows its tags.
  const rows = cachedRows(client);
  const saved = savedLinksOf(client);
  storeRows(client, links.filter((l) => rows.has(l.id) || saved?.tracks(l)), patch.removed);
  saved?.patch(links, patch.removed);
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
/**
 * Reads the library again, with every list, the counts and the domains: work done elsewhere (another tab, the extension,
 * a batch this page never listed) sends no patch here. The ids "select all" read are no longer known to be the lists';
 * one still on the way finishes.
 */
export function invalidateLibrary(client: QueryClient) {
  client.removeQueries({ queryKey: idsRootKey, predicate: (q) => q.state.fetchStatus === "idle" });
  return Promise.all([
    client.invalidateQueries({ queryKey: libraryKey }),
    client.invalidateQueries({ queryKey: listsKey }),
    client.invalidateQueries({ queryKey: countsKey }),
    client.invalidateQueries({ queryKey: openFailuresKey }),
    client.invalidateQueries({ queryKey: domainsKey }),
  ]);
}

export function useInvalidateLibrary() {
  const client = useQueryClient();
  return useCallback(() => invalidateLibrary(client), [client]);
}

export const domainsKey = ["domains"] as const;
/** The domain filter's list: each domain with its link count and first favicon, most links first (`GET /api/domains`). */
export function useDomains() {
  return useQuery({
    queryKey: domainsKey,
    queryFn: ({ signal }) => apiRead<DomainCount[]>("/domains", signal),
    gcTime: Infinity,
  });
}
