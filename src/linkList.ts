import { infiniteQueryOptions, keepPreviousData, replaceEqualDeep, useInfiniteQuery, type InfiniteData, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { apiRead } from "./api";
import { asciiLower, filterLinks, lensKeeps, type LinkFilters } from "./linkFilter";
import { hydrateLinks, LIBRARY_PATH, libraryOptions, reconcileLenses, reconcileTags } from "./library";
import { cmp, recency } from "./lib/order";
import { readRows } from "./linkRows";
import type { ContextFilter } from "./components/Toolbar";
import type { Lens, LensVerdict, Library, Link, LinkIds, LinkPage, Tag, WireLink } from "./types";

// The library list, a page at a time (FAC-599). Filters, search and sort run on the server (`GET /api/links`, keyset
// pages of 50); a lens view orders its ids on the client from the lens's verdicts and reads their rows by id. Each
// filter combination is its own cached list; a write's patch is merged into every one of them (`mergeList`).

export const PAGE_SIZE = 50;
/** The most search words, tags or domains the server takes in one request. */
const MAX_TERMS = 32;

export type ListView = "all" | "untagged" | "attention" | `lens:${string}`;
/** What the list shows, as its cache key and the server's parameters name it. */
export type ListKey = {
  q: string;
  tags: string[];
  domains: string[];
  context: ContextFilter;
  view: ListView;
  asc: boolean;
  /** A lens view's own filters, applied on the client over the lens's verdicts. */
  lens: { filter: string[]; minLevel: number | null; scoreSort: boolean } | null;
};

/**
 * Where the next page starts: the server's cursor, or in a lens view the ordered ids and how many are read (and, sorted
 * by score, each id's score, so a write can tell whether a row it hasn't loaded moved).
 */
export type Next = string | LensCursor;
export type LensCursor = { order: readonly string[]; offset: number; scores?: Readonly<Record<string, number>> };
/** `total` is every match's count, on the first page only. */
export type ListPage = { links: Link[]; next: Next | null; total: number | null };
export type ListData = InfiniteData<ListPage, Next | null>;

export const listsKey = ["links"] as const;
export const listKey = (key: ListKey) => ["links", key] as const;
export const idsRootKey = ["link-ids"] as const;
const idsKey = (key: ListKey) => ["link-ids", key] as const;

/** The list's key for what the toolbar, sidebar and lens header picked. */
export function listKeyOf({ query, tagIds, domainFilter, context, view, ascending, activeLens, lensFilter, lensMinLevel, lensScoreSort }: LinkFilters): ListKey {
  const words = query.trim().split(/\s+/).filter(Boolean).slice(0, MAX_TERMS);
  return {
    q: words.join(" "),
    tags: tagIds.slice(0, MAX_TERMS),
    domains: domainFilter.slice(0, MAX_TERMS),
    context,
    view: activeLens ? `lens:${activeLens.id}` : view === "untagged" || view === "attention" ? view : "all",
    asc: ascending,
    lens: activeLens ? { filter: [...lensFilter].sort(), minLevel: lensMinLevel, scoreSort: lensScoreSort } : null,
  };
}

const lensIdOf = (key: ListKey) => (key.view.startsWith("lens:") ? key.view.slice(5) : null);

/** The filters `filterLinks` reads, for deciding whether a row a write changed is still in this list. */
function filtersOf(key: ListKey, lenses: readonly Lens[]): LinkFilters {
  const lensId = lensIdOf(key);
  const activeLens = lensId ? (lenses.find((l) => l.id === lensId) ?? null) : null;
  return {
    query: key.q,
    domainFilter: key.domains,
    context: key.context,
    view: lensId ? { kind: "lens", id: lensId } : key.view === "untagged" || key.view === "attention" ? key.view : "all",
    tagIds: key.tags,
    ascending: key.asc,
    activeLens,
    lensFilter: new Set(key.lens?.filter),
    lensMinLevel: key.lens?.minLevel ?? null,
    lensScoreSort: key.lens?.scoreSort ?? false,
  };
}

/** `GET /api/links` and `/links/ids` parameters for this list; a default is left out. */
export function listParams(key: ListKey) {
  const p = new URLSearchParams();
  if (key.q) p.set("q", key.q);
  if (key.tags.length) p.set("tags", key.tags.join(","));
  if (key.domains.length) p.set("domain", key.domains.join(","));
  if (key.context !== "any") p.set("context", key.context);
  if (key.view !== "all") p.set("view", key.view);
  if (key.asc) p.set("asc", "1");
  return p;
}

/** A lens view's order: the server's ids (its filters and sort), kept by the lens's own filters, then by score when asked. */
export function lensOrder(ids: readonly string[], verdicts: readonly LensVerdict[], lens: Lens | undefined, opts: ListKey["lens"]): string[] {
  if (!lens || !opts) return [...ids];
  const answers = new Map(verdicts.map((v) => [v.link_id, v.answer]));
  const filter = new Set(opts.filter);
  const kept = ids.filter((id) => {
    const answer = answers.get(id);
    return !!answer && lensKeeps(lens, { answer }, filter, opts.minLevel);
  });
  if (lens.type === "score" && opts.scoreSort) {
    const score = (id: string) => {
      const a = answers.get(id);
      return a?.type === "score" ? a.score : -1;
    };
    kept.sort((a, b) => score(b) - score(a));
  }
  return kept;
}

/** The library for naming a page's tags; read again when a row names a tag it does not list (created elsewhere). */
async function libraryFor(client: QueryClient, rows: WireLink[]) {
  const library = await client.ensureQueryData(libraryOptions);
  const listed = new Set(library.tags.map((t) => t.id));
  if (rows.every((l) => l.tags.every(([id]) => listed.has(id)))) return library;
  return client.fetchQuery({ ...libraryOptions, staleTime: 0 });
}

/** The list the library opens on: every link, newest first. */
const openingKey: ListKey = { q: "", tags: [], domains: [], context: "any", view: "all", asc: false, lens: null };
const pagePath = (key: ListKey, cursor: string | null) => {
  const params = listParams(key);
  params.set("limit", String(PAGE_SIZE));
  if (cursor) params.set("cursor", cursor);
  return `/links?${params}`;
};

/** What the library reads first, started at page load (`startEarlyReads`): its opening list's first page and the library. */
export const firstReads = () => [pagePath(openingKey, null), LIBRARY_PATH];

/** One page of a list. In a lens view the first page reads the lens's ids and verdicts and orders them. */
export async function fetchPage(client: QueryClient, key: ListKey, next: Next | null, signal: AbortSignal): Promise<ListPage> {
  const params = listParams(key);
  const lensId = lensIdOf(key);
  if (!lensId) {
    // The library is read alongside the first page, not before it.
    const [page] = await Promise.all([apiRead<LinkPage>(pagePath(key, typeof next === "string" ? next : null), signal), client.ensureQueryData(libraryOptions)]);
    const library = await libraryFor(client, page.links);
    return { links: hydrateLinks(page.links, library.tags), next: page.next, total: page.total };
  }
  let at = typeof next === "object" ? next : null;
  if (!at) {
    const [{ ids }, verdicts, library] = await Promise.all([
      apiRead<LinkIds>(`/links/ids?${params}`, signal),
      apiRead<LensVerdict[]>(`/lenses/${lensId}/verdicts`, signal),
      client.ensureQueryData(libraryOptions),
    ]);
    const lens = library.lenses.find((l) => l.id === lensId);
    at = { order: lensOrder(ids, verdicts, lens, key.lens), offset: 0 };
    if (lens?.type === "score" && key.lens?.scoreSort)
      at.scores = Object.fromEntries(verdicts.flatMap((v) => (v.answer.type === "score" ? [[v.link_id, v.answer.score] as const] : [])));
  }
  const ids = at.order.slice(at.offset, at.offset + PAGE_SIZE);
  const { links } = ids.length ? await readRows(ids, signal) : { links: [] };
  const position = new Map(ids.map((id, i) => [id, i]));
  links.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
  const library = await libraryFor(client, links);
  const end = at.offset + PAGE_SIZE;
  return {
    links: hydrateLinks(links, library.tags),
    next: end < at.order.length ? { ...at, offset: end } : null,
    total: at.offset ? null : at.order.length,
  };
}

/**
 * Keeps each row that did not change, matched by id rather than by position: a row added, removed or moved above it
 * leaves it the same object, so its memoized row does not draw again. Pages whose rows all stayed stay too.
 */
export function shareRows(old: unknown, next: unknown): unknown {
  const before = old as ListData | undefined;
  const after = next as ListData;
  if (!before?.pages || !after?.pages) return next;
  const byId = new Map<string, Link>();
  for (const page of before.pages) for (const l of page.links) byId.set(l.id, l);
  const pages = after.pages.map((page, i) => {
    const links = page.links.map((l) => {
      const was = byId.get(l.id);
      return was ? (replaceEqualDeep(was, l) as Link) : l;
    });
    const prev = before.pages[i];
    if (prev && prev.next === page.next && prev.total === page.total && prev.links.length === links.length && links.every((l, j) => l === prev.links[j])) return prev;
    return { ...page, links };
  });
  if (pages.length === before.pages.length && pages.every((p, i) => p === before.pages[i])) return before;
  return { ...after, pages };
}

/** What every list query shares, set as the client's defaults for the lists' keys. */
export const listDefaults = { structuralSharing: shareRows };

/** How a list is read: one page at a time, each page's cursor naming the next. */
export const listOptions = (key: ListKey) =>
  infiniteQueryOptions<ListPage, Error, ListData, ReturnType<typeof listKey>, Next | null>({
    queryKey: listKey(key),
    queryFn: ({ client, pageParam, signal }) => fetchPage(client, key, pageParam, signal),
    initialPageParam: null as Next | null,
    getNextPageParam: (last: ListPage) => last.next,
    ...listDefaults,
  });

/** The list for these filters, read a page at a time as the user scrolls. The rows shown stay until the next filter's first page arrives. */
export function useLinkList(key: ListKey, enabled: boolean) {
  return useInfiniteQuery({ ...listOptions(key), placeholderData: keepPreviousData, enabled });
}

/** The loaded rows in order, each once (oldest first, a link saved again mid-scroll comes again at the end). */
export function listLinks(data: ListData | undefined): Link[] {
  if (!data) return [];
  if (data.pages.length === 1) return data.pages[0]!.links;
  const seen = new Set<string>();
  const out: Link[] = [];
  for (const page of data.pages) for (const l of page.links) if (!seen.has(l.id)) seen.add(l.id), out.push(l);
  return out;
}

export const listTotal = (data: ListData | undefined) => data?.pages[0]?.total ?? 0;

/**
 * Every id in this list, for "select all": read from the server (`GET /api/links/ids`, at most 10,000), or from the
 * lens view's order, or from the loaded rows when every page is loaded.
 */
export async function allIds(client: QueryClient, key: ListKey): Promise<string[]> {
  const data = client.getQueryData<ListData>(listKey(key));
  const last = data?.pages.at(-1);
  if (data && last && !last.next) return listLinks(data).map((l) => l.id);
  const first = data?.pages[0]?.next;
  if (lensIdOf(key) && data && typeof first === "object" && first) return [...first.order];
  const { ids } = await client.fetchQuery({
    queryKey: idsKey(key),
    queryFn: ({ signal }) => apiRead<LinkIds>(`/links/ids?${listParams(key)}`, signal),
    staleTime: 0,
  });
  return ids;
}

/** The ids "select all" last read for this list, if any (a write patches them; reading the library again drops them). */
export const cachedIds = (client: QueryClient, key: ListKey) => client.getQueryData<LinkIds>(idsKey(key))?.ids;

/**
 * What "select all" picks at once (`now`), and the read that brings every id (`rest`). While the rows shown are the
 * previous filters' (the new list's first page is on the way), none of them is picked: the new list's first page is
 * read, then its ids. `now` is null then.
 */
export function selectAllOf(client: QueryClient, key: ListKey, shown: { data: ListData | undefined; placeholder: boolean }) {
  if (shown.placeholder || !shown.data)
    return { now: null, rest: client.ensureInfiniteQueryData(listOptions(key)).then(() => allIds(client, key)) };
  const complete = !shown.data.pages.at(-1)?.next;
  return { now: listLinks(shown.data).map((l) => l.id), rest: complete ? null : allIds(client, key) };
}

/** Every id in this list, when the page knows them: every page loaded, a lens view's order, or the ids "select all" read. */
function knownIds(client: QueryClient, key: ListKey, data: ListData | undefined): readonly string[] | undefined {
  const next = data?.pages.at(-1)?.next;
  if (data?.pages.length && !next) return listLinks(data).map((l) => l.id);
  if (typeof next === "object" && next) return next.order;
  return cachedIds(client, key);
}

/** Whether every link of this list is picked. Picks from other filters don't count: only this list's own ids do. */
export function allPicked(client: QueryClient, key: ListKey, data: ListData | undefined, picked: ReadonlySet<string>) {
  const ids = knownIds(client, key, data);
  return !!ids?.length && ids.every((id) => picked.has(id));
}
const scoreOf = (l: Link, lensId: string) => {
  const a = l.lens_results.find((r) => r.lens_id === lensId)?.answer;
  return a?.type === "score" ? a.score : -1;
};

/** The server's order: by score first in a lens view sorted by score, then the save time, newest created, then id. */
function orderOf(key: ListKey, lens: Lens | null) {
  const byScore = lens?.type === "score" && key.lens?.scoreSort ? lens.id : null;
  return (a: Link, b: Link) =>
    (byScore ? scoreOf(b, byScore) - scoreOf(a, byScore) : 0) ||
    (key.asc ? cmp(recency(a), recency(b)) : cmp(recency(b), recency(a))) ||
    cmp(b.created_at, a.created_at) ||
    cmp(b.id, a.id);
}

/** What a write answered, its rows named against the tag list. */
export type RowsPatch = { links: Link[]; removed: string[]; tags?: Tag[]; lenses?: Lens[] };

/** Whether a row belongs in this list, decided as the server does (its search folds case for ASCII letters only). */
const matcher = (key: ListKey, lenses: readonly Lens[]) => {
  const filters = filtersOf(key, lenses);
  return { filters, matches: (l: Link) => filterLinks([l], filters, asciiLower).length === 1 };
};

/** A lens cursor without `gone`, its offset moved back by the ones it had already read. */
function dropFromOrder(cursor: LensCursor, gone: ReadonlySet<string>): LensCursor {
  const before = cursor.order.slice(0, cursor.offset).filter((id) => gone.has(id)).length;
  return { ...cursor, order: cursor.order.filter((id) => !gone.has(id)), offset: cursor.offset - before };
}

/**
 * Merges a write's rows into one cached list. A row the list holds is replaced in place, moves when its place in the
 * order changed, and leaves when it no longer matches the filters; a removed row leaves; a row the list does not hold
 * that matches goes where the order puts it, if that is among the loaded rows (later pages bring it otherwise). The
 * count follows. `unsure` says the count can't be known from the loaded rows: a row this list has not loaded may have
 * joined or left it. Rows nothing changed keep their identity.
 *
 * A lens view knows every id in its order, loaded or not: a row it hasn't loaded that no longer matches leaves the order
 * and the count, one that still matches stays for its page to read (unless sorted by score and its score changed), and
 * only a row that joins (its verdict changed, or it's new) makes the list read again (`unsure`).
 */
export function mergeList(data: ListData, key: ListKey, library: Pick<Library, "lenses">, patch: RowsPatch): { data: ListData; unsure: boolean } {
  const { filters, matches } = matcher(key, patch.lenses ?? library.lenses);
  const order = orderOf(key, filters.activeLens);
  const incoming = new Map(patch.links.map((l) => [l.id, l]));
  const removed = new Set(patch.removed);
  const last = data.pages.at(-1)?.next;
  const complete = !last;
  const cursor = lensIdOf(key) && typeof last === "object" && last ? last : null;
  const unloaded = new Set(cursor ? cursor.order.slice(cursor.offset) : []);
  const scoreOfRow = (l: Link) => (cursor?.scores ? scoreOf(l, lensIdOf(key)!) : null);
  const leave = new Set<string>();
  const held = new Set<string>();
  const place: Link[] = [];
  let delta = 0;
  let unsure = false;

  let pages = data.pages.map((page) => {
    let links = page.links;
    if (patch.tags) links = reconcileTags(links, patch.tags);
    if (patch.lenses) links = reconcileLenses(links, patch.lenses);
    const next: Link[] = [];
    for (const link of links) {
      const first = !held.has(link.id);
      held.add(link.id);
      if (removed.has(link.id)) {
        if (first) delta--;
        leave.add(link.id);
        continue;
      }
      const row = incoming.get(link.id);
      if (!row) {
        next.push(link);
        continue;
      }
      if (!matches(row)) {
        if (first) delta--;
        leave.add(link.id);
        continue;
      }
      // Same id: the order compares only the sort keys, so 0 means it keeps its place.
      if (order(row, link) === 0) next.push(row);
      else if (first) place.push(row);
    }
    return links === page.links && next.length === links.length && next.every((l, i) => l === links[i]) ? page : { ...page, links: next };
  });

  for (const id of removed) {
    if (held.has(id)) continue;
    if (cursor) {
      if (unloaded.has(id)) leave.add(id), delta--;
    } else if (!complete) unsure = true;
  }
  for (const row of incoming.values()) {
    if (held.has(row.id) || removed.has(row.id)) continue;
    if (cursor) {
      const listed = unloaded.has(row.id);
      if (listed && !matches(row)) leave.add(row.id), delta--;
      // It joins (a verdict changed, or it's new), or its score moved it: the lens's order is read again.
      else if (!listed && matches(row)) unsure = true;
      else if (listed && cursor.scores && scoreOfRow(row) !== (cursor.scores[row.id] ?? -1)) unsure = true;
      continue;
    }
    // A row the list has not loaded may already be in it, further down: its count is the server's to say.
    if (!complete) unsure = true;
    if (!matches(row)) continue;
    if (complete) delta++;
    place.push(row);
  }

  const lastLoaded = pages.at(-1)?.links.at(-1);
  for (const row of place.sort(order)) {
    if (!complete && lastLoaded && order(row, lastLoaded) > 0) {
      // A cursor brings it with a later page; a lens view's order was read before the write and must be read again.
      if (lensIdOf(key)) unsure = true;
      continue;
    }
    const at = pages.findIndex((p) => p.links.some((l) => order(row, l) < 0));
    const index = at === -1 ? pages.length - 1 : at;
    const links = [...pages[index]!.links];
    const before = links.findIndex((l) => order(row, l) < 0);
    links.splice(before === -1 ? links.length : before, 0, row);
    pages = pages.map((p, i) => (i === index ? { ...p, links } : p));
  }

  // A lens view's ids that left: out of every page's cursor, so later pages and "select all" don't bring them back.
  if (cursor && leave.size && cursor.order.some((id) => leave.has(id)))
    pages = pages.map((p) => (typeof p.next === "object" && p.next ? { ...p, next: dropFromOrder(p.next, leave) } : p));
  if (delta && pages[0]?.total != null) pages = pages.map((p, i) => (i === 0 ? { ...p, total: Math.max(0, p.total! + delta) } : p));
  const same = pages.every((p, i) => p === data.pages[i]);
  return { data: same ? data : { ...data, pages }, unsure };
}

/** The ids "select all" read for a list, after a write: removed links and rows that left the filters out, rows that joined in. */
function patchIds(ids: readonly string[], matches: (l: Link) => boolean, patch: RowsPatch): readonly string[] {
  const gone = new Set(patch.removed);
  for (const row of patch.links) if (!matches(row)) gone.add(row.id);
  const kept = ids.filter((id) => !gone.has(id));
  const have = new Set(kept);
  const joined = patch.links.filter((row) => !have.has(row.id) && matches(row)).map((row) => row.id);
  return kept.length === ids.length && !joined.length ? ids : [...joined, ...kept];
}

/** How many times a write's count is read while later writes keep moving it; past that, the next write or read corrects it. */
const MAX_COUNT_READS = 3;

/**
 * Reads a list's count again after a write it could not place (`unsure`): one row's page, or a lens view's whole list.
 * A count read before a later write would undo that write's count, so when the count moved meanwhile it is read again
 * (dropping it would leave this write uncounted), and each write's read is its own (the earlier one is cancelled
 * rather than joined).
 */
async function refreshTotal(client: QueryClient, queryKey: QueryKey, key: ListKey, attempt = 1): Promise<void> {
  if (lensIdOf(key)) return void client.invalidateQueries({ queryKey, exact: true });
  const totalNow = () => client.getQueryData<ListData>(queryKey)?.pages[0]?.total;
  const before = totalNow();
  const params = listParams(key);
  params.set("limit", "1");
  const totalKey = ["link-total", key];
  try {
    // Its own read: one still on the way started before this write, and joining it would apply that older count. (Only
    // then is there anything to wait for: the first read starts at once, so the next write finds it on the way.)
    if (client.getQueryState(totalKey)?.fetchStatus === "fetching") await client.cancelQueries({ queryKey: totalKey, exact: true });
    const { total } = await client.fetchQuery({
      queryKey: totalKey,
      queryFn: ({ signal }) => apiRead<LinkPage>(`/links?${params}`, signal),
      staleTime: 0,
      gcTime: 0,
    });
    if (total === null) return;
    if (totalNow() !== before) return attempt < MAX_COUNT_READS ? refreshTotal(client, queryKey, key, attempt + 1) : undefined;
    client.setQueryData<ListData>(queryKey, (data) =>
      data?.pages[0] && data.pages[0].total !== total ? { ...data, pages: data.pages.map((p, i) => (i === 0 ? { ...p, total } : p)) } : data,
    );
  } catch {
    // The count stays as merged; the next write or read corrects it.
  }
}

/** Writes merged into a list while one of its reads was on the way, to merge again into what that read answers. */
const mergedDuringRead = new WeakMap<Query, { library: Pick<Library, "lenses">; patch: RowsPatch }[]>();

/**
 * A read on the way answers with the pages as they were when it started (the next page is added to those), so the
 * writes merged meanwhile are merged again into its answer: a deleted row would come back, and the count with it.
 * Merging again is safe on a fresh answer too: a row the server already dropped is no longer held, so nothing counts twice.
 */
function mergeAgainAfterRead(client: QueryClient, query: Query, library: Pick<Library, "lenses">, patch: RowsPatch) {
  const waiting = mergedDuringRead.get(query);
  if (waiting) return void waiting.push({ library, patch });
  mergedDuringRead.set(query, [{ library, patch }]);
  const off = client.getQueryCache().subscribe((e) => {
    if (e.query !== query || e.type !== "updated") return;
    // A failed or cancelled read keeps the merged pages (a manual write is what a cancel goes back to).
    if (e.action.type === "error" || (e.action.type === "setState" && query.state.fetchStatus === "idle")) {
      off();
      mergedDuringRead.delete(query);
      return;
    }
    if (e.action.type !== "success" || e.action.manual) return;
    off();
    const writes = mergedDuringRead.get(query) ?? [];
    mergedDuringRead.delete(query);
    const key = query.queryKey[1] as ListKey;
    let data = query.state.data as ListData | undefined;
    let unsure = false;
    for (const w of writes) {
      if (!data?.pages.length) break;
      const merged = mergeList(data, key, w.library, w.patch);
      data = merged.data;
      unsure ||= merged.unsure;
    }
    if (data && data !== query.state.data) client.setQueryData(query.queryKey, data);
    if (unsure) void refreshTotal(client, query.queryKey, key);
  });
}

/** Merges a write's rows into every cached list, and reads again the counts it could not work out. */
export function patchLists(client: QueryClient, library: Pick<Library, "lenses">, patch: RowsPatch) {
  for (const query of client.getQueryCache().findAll({ queryKey: listsKey })) {
    const data = query.state.data as ListData | undefined;
    if (!data?.pages.length) continue;
    const key = query.queryKey[1] as ListKey;
    const merged = mergeList(data, key, library, patch);
    if (merged.data !== data) client.setQueryData(query.queryKey, merged.data);
    if (merged.unsure) void refreshTotal(client, query.queryKey, key);
    if (query.state.fetchStatus === "fetching") mergeAgainAfterRead(client, query, library, patch);
  }
  // The ids "select all" read follow the write, so "all selected" stays true. One still on the way is the list as of
  // just before this write.
  if (patch.links.length || patch.removed.length)
    for (const [idsQueryKey, ids] of client.getQueriesData<LinkIds>({ queryKey: idsRootKey })) {
      if (!ids) continue;
      const { matches } = matcher(idsQueryKey[1] as ListKey, patch.lenses ?? library.lenses);
      const next = patchIds(ids.ids, matches, patch);
      if (next !== ids.ids) client.setQueryData<LinkIds>(idsQueryKey, { ...ids, ids: [...next] });
    }
}

/** Every row the cached lists hold, each once. */
export function listedLinks(client: QueryClient): Link[] {
  const seen = new Map<string, Link>();
  for (const [, data] of client.getQueriesData<ListData>({ queryKey: listsKey }))
    for (const page of data?.pages ?? []) for (const l of page.links) if (!seen.has(l.id)) seen.set(l.id, l);
  return [...seen.values()];
}

/** How long typing pauses before the search reads the list: each read is a request now, not a filter in memory. */
export const SEARCH_DEBOUNCE_MS = 250;

const searchWords = (q: string) => q.trim().split(/\s+/).filter(Boolean).join(" ");

/** How long the list waits to search for `to` after searching for `from`: none to clear it or when only spaces changed. */
export function searchDelay(from: string, to: string) {
  const next = searchWords(to);
  return !next || next === searchWords(from) ? 0 : SEARCH_DEBOUNCE_MS;
}

/** The search the list reads: the box's text once typing pauses (`searchDelay`); a clear applies at once. */
export function useListSearch(query: string) {
  const [settled, setSettled] = useState(query);
  const delay = searchDelay(settled, query);
  // Nothing to wait for: the list follows at once (React's "state from the previous render" pattern, no extra commit).
  if (!delay && settled !== query) setSettled(query);
  useEffect(() => {
    if (!delay) return;
    const timer = setTimeout(() => setSettled(query), delay);
    return () => clearTimeout(timer);
  }, [query, delay]);
  return delay ? settled : query;
}
