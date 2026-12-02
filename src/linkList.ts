import { keepPreviousData, replaceEqualDeep, useInfiniteQuery, type InfiniteData, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { apiRead } from "./api";
import { filterLinks, lensKeeps, type LinkFilters } from "./linkFilter";
import { hydrateLink, libraryOptions, reconcileLenses, reconcileTags } from "./library";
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

/** Where the next page starts: the server's cursor, or in a lens view the ordered ids and how many are read. */
export type Next = string | { order: readonly string[]; offset: number };
/** `total` is every match's count, on the first page only. */
export type ListPage = { links: Link[]; next: Next | null; total: number | null };
export type ListData = InfiniteData<ListPage, Next | null>;

export const listsKey = ["links"] as const;
export const listKey = (key: ListKey) => ["links", key] as const;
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

const hydrateAll = (links: WireLink[], tags: readonly Tag[]) => {
  const byId = new Map(tags.map((t) => [t.id, t]));
  return links.map((l) => hydrateLink(l, byId));
};

/** The library for naming a page's tags; read again when a row names a tag it does not list (created elsewhere). */
async function libraryFor(client: QueryClient, rows: WireLink[]) {
  const library = await client.ensureQueryData(libraryOptions);
  const listed = new Set(library.tags.map((t) => t.id));
  if (rows.every((l) => l.tags.every(([id]) => listed.has(id)))) return library;
  return client.fetchQuery({ ...libraryOptions, staleTime: 0 });
}

/** One page of a list. In a lens view the first page reads the lens's ids and verdicts and orders them. */
export async function fetchPage(client: QueryClient, key: ListKey, next: Next | null, signal: AbortSignal): Promise<ListPage> {
  const params = listParams(key);
  const lensId = lensIdOf(key);
  if (!lensId) {
    params.set("limit", String(PAGE_SIZE));
    if (typeof next === "string") params.set("cursor", next);
    // The library is read alongside the first page, not before it.
    const [page] = await Promise.all([apiRead<LinkPage>(`/links?${params}`, signal), client.ensureQueryData(libraryOptions)]);
    const library = await libraryFor(client, page.links);
    return { links: hydrateAll(page.links, library.tags), next: page.next, total: page.total };
  }
  let at = typeof next === "object" ? next : null;
  if (!at) {
    const [{ ids }, verdicts, library] = await Promise.all([
      apiRead<LinkIds>(`/links/ids?${params}`, signal),
      apiRead<LensVerdict[]>(`/lenses/${lensId}/verdicts`, signal),
      client.ensureQueryData(libraryOptions),
    ]);
    at = { order: lensOrder(ids, verdicts, library.lenses.find((l) => l.id === lensId), key.lens), offset: 0 };
  }
  const ids = at.order.slice(at.offset, at.offset + PAGE_SIZE);
  const { links } = ids.length ? await readRows(ids, signal) : { links: [] };
  const position = new Map(ids.map((id, i) => [id, i]));
  links.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
  const library = await libraryFor(client, links);
  const end = at.offset + PAGE_SIZE;
  return {
    links: hydrateAll(links, library.tags),
    next: end < at.order.length ? { order: at.order, offset: end } : null,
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

/** The list for these filters, read a page at a time as the user scrolls. The rows shown stay until the next filter's first page arrives. */
export function useLinkList(key: ListKey, enabled: boolean) {
  return useInfiniteQuery<ListPage, Error, ListData, ReturnType<typeof listKey>, Next | null>({
    queryKey: listKey(key),
    queryFn: ({ client, pageParam, signal }) => fetchPage(client, key, pageParam, signal),
    initialPageParam: null as Next | null,
    getNextPageParam: (last: ListPage) => last.next,
    placeholderData: keepPreviousData,
    ...listDefaults,
    enabled,
  });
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

/** The ids "select all" last read for this list, if any. */
export const cachedIds = (client: QueryClient, key: ListKey) => client.getQueryData<LinkIds>(idsKey(key))?.ids;

const recency = (l: Link) => l.last_saved_at ?? l.created_at;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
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

/**
 * Merges a write's rows into one cached list. A row the list holds is replaced in place, moves when its place in the
 * order changed, and leaves when it no longer matches the filters; a removed row leaves; a row the list does not hold
 * that matches goes where the order puts it, if that is among the loaded rows (later pages bring it otherwise). The
 * count follows. `unsure` says the count can't be known from the loaded rows: a row this list has not loaded may have
 * joined or left it. Rows nothing changed keep their identity.
 */
export function mergeList(data: ListData, key: ListKey, library: Pick<Library, "lenses">, patch: RowsPatch): { data: ListData; unsure: boolean } {
  const filters = filtersOf(key, patch.lenses ?? library.lenses);
  const matches = (l: Link) => filterLinks([l], filters).length === 1;
  const order = orderOf(key, filters.activeLens);
  const incoming = new Map(patch.links.map((l) => [l.id, l]));
  const removed = new Set(patch.removed);
  const complete = !data.pages.at(-1)?.next;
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
        continue;
      }
      const row = incoming.get(link.id);
      if (!row) {
        next.push(link);
        continue;
      }
      if (!matches(row)) {
        if (first) delta--;
        continue;
      }
      // Same id: the order compares only the sort keys, so 0 means it keeps its place.
      if (order(row, link) === 0) next.push(row);
      else if (first) place.push(row);
    }
    return links === page.links && next.length === links.length && next.every((l, i) => l === links[i]) ? page : { ...page, links: next };
  });

  for (const id of removed) if (!held.has(id) && !complete) unsure = true;
  for (const row of incoming.values()) {
    if (held.has(row.id) || removed.has(row.id)) continue;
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

  if (delta && pages[0]?.total != null) pages = pages.map((p, i) => (i === 0 ? { ...p, total: Math.max(0, p.total! + delta) } : p));
  const same = pages.every((p, i) => p === data.pages[i]);
  return { data: same ? data : { ...data, pages }, unsure };
}

/** Reads a list's count again after a write it could not place (`unsure`): one row's page, or a lens view's whole list. */
async function refreshTotal(client: QueryClient, queryKey: QueryKey, key: ListKey) {
  if (lensIdOf(key)) return void client.invalidateQueries({ queryKey, exact: true });
  const params = listParams(key);
  params.set("limit", "1");
  try {
    const { total } = await apiRead<LinkPage>(`/links?${params}`, new AbortController().signal);
    client.setQueryData<ListData>(queryKey, (data) =>
      data && total !== null && data.pages[0] && data.pages[0].total !== total
        ? { ...data, pages: data.pages.map((p, i) => (i === 0 ? { ...p, total } : p)) }
        : data,
    );
  } catch {
    // The count stays as merged; the next write or read corrects it.
  }
}

/** Merges a write's rows into every cached list, and reads again the counts it could not work out. */
export function patchLists(client: QueryClient, library: Pick<Library, "lenses">, patch: RowsPatch) {
  for (const [queryKey, data] of client.getQueriesData<ListData>({ queryKey: listsKey })) {
    if (!data?.pages.length) continue;
    const key = queryKey[1] as ListKey;
    const merged = mergeList(data, key, library, patch);
    if (merged.data !== data) client.setQueryData(queryKey, merged.data);
    if (merged.unsure) void refreshTotal(client, queryKey, key);
  }
  // The ids "select all" read may no longer be the list's. One still on the way is left to finish (removing it would
  // cancel "select all"): it is the list as of just before this write, and the next write drops it.
  if (patch.links.length || patch.removed.length) client.removeQueries({ queryKey: ["link-ids"], predicate: (q) => q.state.fetchStatus === "idle" });
}

/** Every row the cached lists hold, each once. */
export function listedLinks(client: QueryClient): Link[] {
  const seen = new Map<string, Link>();
  for (const [, data] of client.getQueriesData<ListData>({ queryKey: listsKey }))
    for (const page of data?.pages ?? []) for (const l of page.links) if (!seen.has(l.id)) seen.set(l.id, l);
  return [...seen.values()];
}
