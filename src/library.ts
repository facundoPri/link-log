import { useCallback } from "react";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRead } from "./api";
import type { Batch, Counts, Lens, LibraryPatch, Library, Link, Tag } from "./types";

// How library data stays current:
// - A view reads the cache, shows it right away and revalidates when it opens and when the window
//   regains focus or the network comes back.
// - The library polls only while work is in flight (`busy`).
// - A write answers with a `LibraryPatch`, the rows it touched, which `patchLibrary` merges into the cache. An
//   action that starts work without returning one invalidates the library once the server accepts the work, so its
//   batch shows in Activity and polling starts.
// - The sidebar's numbers come from `GET /api/counts`, which every change to the library invalidates.
export const libraryKey = ["library"] as const;
export const countsKey = ["counts"] as const;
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

/** The whole library from `GET /api/library`. It polls only while work is in flight. */
export function useLibrary() {
  return useQuery({
    queryKey: libraryKey,
    queryFn: async ({ signal, client }) => {
      const library = await apiRead<Library>("/library", signal);
      // What a poll or a refocus brought can move any count.
      if (client.getQueryData(countsKey)) void client.invalidateQueries({ queryKey: countsKey });
      return library;
    },
    refetchInterval: (query) => (busy(query.state.data) ? POLL_MS : false),
    // Kept while no view reads it (Settings), for as long as the account's client lives.
    gcTime: Infinity,
  });
}

const TAG_FIELDS = ["name", "description", "threshold", "version"] as const;
// The order of GET /library: newest save first, then newest created, then id.
const recency = (l: Link) => l.last_saved_at ?? l.created_at;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const newestFirst = (a: Link, b: Link) => cmp(recency(b), recency(a)) || cmp(b.created_at, a.created_at) || cmp(b.id, a.id);
const BATCHES_LISTED = 30;

/** Makes each link's tags the tag list's rows (renamed, edited, deleted), keeping every link that needs no change. */
function reconcileTags(links: Link[], tags: Tag[]) {
  const byId = new Map(tags.map((t) => [t.id, t]));
  return links.map((link) => {
    let changed = false;
    const next = link.tags.flatMap((t) => {
      const current = byId.get(t.id);
      if (!current) return (changed = true), [];
      if (TAG_FIELDS.every((f) => current[f] === t[f])) return [t];
      return (changed = true), [{ ...current, origin: t.origin }];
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
    const incoming = new Map(patch.links.map((l) => [l.id, l]));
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
    for (const row of patch.links) if (!placed.has(row.id) && !removed.has(row.id)) (moved = true), next.push(row);
    links = moved ? next.sort(newestFirst) : next;
  }
  if (patch.batches?.length) {
    const incoming = new Map(patch.batches.map((b) => [b.id, b]));
    const merged: Batch[] = [...batches.map((b) => incoming.get(b.id) ?? b), ...patch.batches.filter((b) => !batches.some((x) => x.id === b.id))];
    batches = merged.sort((a, b) => cmp(b.created_at, a.created_at)).slice(0, BATCHES_LISTED);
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
  const current = client.getQueryData<Library>(libraryKey);
  if (current) client.setQueryData(libraryKey, mergePatch(current, patch));
  else void client.invalidateQueries({ queryKey: libraryKey });
}

export function usePatchLibrary() {
  const client = useQueryClient();
  return useCallback((patch: LibraryPatch) => patchLibrary(client, patch), [client]);
}

/** The ids the library still has, for what the view keeps by id (the selection, the tag filter). Same array when none goes. */
export function keepListed(ids: string[], rows: { id: string }[]) {
  const present = new Set(rows.map((r) => r.id));
  const kept = ids.filter((id) => present.has(id));
  return kept.length === ids.length ? ids : kept;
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
