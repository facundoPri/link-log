import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiRead } from "./api";
import type { Link, LibraryPatch } from "./types";

/** The most links `GET /api/links?ids=` answers in one request. */
export const IDS_PER_READ = 100;
/** Requests a read of many rows keeps in flight at once. */
const IN_FLIGHT = 4;

/**
 * Rows read by id, outside the list's pages: selected links the list has not loaded (select all past the loaded
 * pages), the link open in the panel, and the links Browser tabs were saved as. A write's patch updates them as it
 * updates the pages (`patchLibrary`).
 */
export const rowsKey = ["link-rows"] as const;
export type Rows = ReadonlyMap<string, Link>;
const noRows: Rows = new Map();

/**
 * These links' rows, `GET /api/links?ids=` 100 at a time with at most 4 requests in flight. `onPart` gets each answer
 * as it arrives; the result is every answer together, `removed` naming the ids that no longer exist.
 */
export async function readRows(ids: readonly string[], signal: AbortSignal, onPart?: (part: LibraryPatch) => void): Promise<LibraryPatch> {
  const chunks = Array.from({ length: Math.ceil(ids.length / IDS_PER_READ) }, (_, i) => ids.slice(i * IDS_PER_READ, (i + 1) * IDS_PER_READ));
  const parts: LibraryPatch[] = [];
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const chunk = chunks[next++]!;
      const part = await apiRead<LibraryPatch>(`/links?ids=${chunk.join()}`, signal);
      parts.push(part);
      onPart?.(part);
    }
  };
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, chunks.length) }, worker));
  return { links: parts.flatMap((p) => p.links), removed: parts.flatMap((p) => p.removed) };
}

export const cachedRows = (client: QueryClient): Rows => client.getQueryData<Rows>(rowsKey) ?? noRows;

/** Puts rows in the row cache and drops `removed` ones; a row already held as it is keeps its identity. */
export function storeRows(client: QueryClient, links: readonly Link[], removed: readonly string[] = []) {
  const current = cachedRows(client);
  if (!links.some((l) => current.get(l.id) !== l) && !removed.some((id) => current.has(id))) return;
  const next = new Map(current);
  for (const l of links) next.set(l.id, l);
  for (const id of removed) next.delete(id);
  client.setQueryData(rowsKey, next);
}

/** Reads these links' rows into the row cache, each answer as it arrives. Returns the ids that no longer exist. */
export async function loadRows(client: QueryClient, ids: readonly string[], signal: AbortSignal, hydrate: (links: LibraryPatch["links"]) => Link[]) {
  const { removed } = await readRows(ids, signal, (part) => storeRows(client, hydrate(part.links), part.removed));
  return removed;
}

/** The row cache, kept for as long as the account's client lives. */
export function useRows(): Rows {
  // Only written with setQueryData: a refetch (an invalidation of everything) keeps what it holds.
  return useQuery({ queryKey: rowsKey, queryFn: ({ client }) => cachedRows(client), initialData: noRows, staleTime: Infinity, gcTime: Infinity }).data;
}

/**
 * The rows of `ids`, from the list's loaded rows or the row cache, reading the ones neither holds. `loading` is how
 * many are still being read; `failed` is set when a read failed (a new selection tries again). `onGone` gets the ids
 * that no longer exist.
 */
export function useRowsOf(ids: readonly string[], loaded: ReadonlyMap<string, Link>, hydrate: (links: LibraryPatch["links"]) => Link[], onGone: (ids: string[]) => void) {
  const client = useQueryClient();
  const rows = useRows();
  const missingKey = ids.filter((id) => !loaded.has(id) && !rows.has(id)).join();
  // The same ids in a new array are the same read.
  const missing = useMemo(() => (missingKey ? missingKey.split(",") : []), [missingKey]);
  const [failed, setFailed] = useState(false);
  // Ids being read: each answer shrinks `missing`, and must not start the rest again.
  const reading = useRef(new Set<string>());
  const controller = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      controller.current?.abort();
      controller.current = null;
    },
    [],
  );
  const read = useEffectEvent((todo: string[]) => {
    setFailed(false);
    for (const id of todo) reading.current.add(id);
    controller.current ??= new AbortController();
    const signal = controller.current.signal;
    loadRows(client, todo, signal, hydrate)
      .then(
        (gone) => gone.length && onGone(gone),
        () => !signal.aborted && setFailed(true),
      )
      .finally(() => {
        for (const id of todo) reading.current.delete(id);
      });
  });
  useEffect(() => {
    const todo = missing.filter((id) => !reading.current.has(id));
    if (todo.length) read(todo);
  }, [missing]);
  const links = ids.flatMap((id) => loaded.get(id) ?? rows.get(id) ?? []);
  return { links, loading: missing.length, failed };
}

/** Each link's tags made the tag list's rows (renamed, edited, deleted), for every row the cache holds. */
export function reconcileRows(client: QueryClient, reconcile: (links: Link[]) => Link[]) {
  const current = cachedRows(client);
  if (!current.size) return;
  const before = [...current.values()];
  const after = reconcile(before);
  if (after.every((l, i) => l === before[i])) return;
  client.setQueryData(rowsKey, new Map(after.map((l) => [l.id, l])));
}
