import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { BrowserTab } from "@linklog/browser-protocol";
import { apiLookup } from "../api";
import { cachedRows, loadRows, useRows } from "../linkRows";
import { hydrateLinks, libraryKey } from "../library";
import type { Library, Link, SavedUrl } from "../types";
import { normalizeUrl } from "../url";

/** How long a burst of new URLs (tabs opening, navigating) waits before one lookup asks for all of them. */
export const LOOKUP_DEBOUNCE_MS = 300;
/** The most URLs one `POST /api/links/lookup` takes. */
const URLS_PER_LOOKUP = 1000;
/** After a failed lookup (the 60-a-minute limit, the network), its URLs are asked for again no sooner than this. */
const RETRY_MS = 30_000;

type Lookup = (urls: string[], signal: AbortSignal) => Promise<{ links: SavedUrl[] }>;

/**
 * Which URLs the user saved, for the Browser view's saved badges and the link panels' related links. It asks the
 * server (`POST /api/links/lookup`, at most 60 a minute) only for URLs it has not looked up yet, one request per burst:
 * a new URL waits 300 ms, and every new URL in that time joins the same request. A write's rows keep it current
 * (`patch`), so a save shows as saved without asking again.
 */
export class SavedLinks {
  /** Each URL looked up: the id of the link saved with it, or null. */
  private known = new Map<string, string | null>();
  private wanted = new Set<string>();
  private asking = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private controller = new AbortController();
  version = 0;

  constructor(
    private lookup: Lookup,
    private onFound: (ids: string[]) => void = () => {},
    private delay = LOOKUP_DEBOUNCE_MS,
  ) {}

  /** Asks for the URLs it has not looked up, after the burst settles. URLs it knows or is asking for change nothing. */
  want(urls: Iterable<string>) {
    let added = false;
    for (const url of urls)
      if (url && !this.known.has(url) && !this.asking.has(url) && !this.wanted.has(url)) {
        this.wanted.add(url);
        added = true;
      }
    if (!added) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delay);
  }

  /** The id of the link saved with this URL; null when none is, undefined until it is looked up. */
  idOf(url: string) {
    return this.known.get(url);
  }

  private async flush() {
    this.timer = null;
    const urls = [...this.wanted];
    this.wanted.clear();
    for (const url of urls) this.asking.add(url);
    const chunks = Array.from({ length: Math.ceil(urls.length / URLS_PER_LOOKUP) }, (_, i) => urls.slice(i * URLS_PER_LOOKUP, (i + 1) * URLS_PER_LOOKUP));
    for (const chunk of chunks) {
      try {
        const { links } = await this.lookup(chunk, this.controller.signal);
        const byUrl = new Map<string, string>();
        for (const l of links) byUrl.set(l.url, l.id), byUrl.set(l.original_url, l.id);
        for (const url of chunk) this.known.set(url, byUrl.get(url) ?? null);
        const found = [...new Set(links.map((l) => l.id))];
        if (found.length) this.onFound(found);
      } catch {
        if (this.controller.signal.aborted) return;
        setTimeout(() => this.want(chunk), RETRY_MS);
      } finally {
        for (const url of chunk) this.asking.delete(url);
      }
      this.changed();
    }
  }

  /** A write's rows: a saved link's URLs now name it; a deleted link's URLs name nothing. */
  patch(links: readonly Pick<Link, "id" | "url" | "original_url">[], removed: readonly string[]) {
    let changed = false;
    for (const l of links)
      for (const url of [l.url, l.original_url])
        if (this.known.get(url) !== l.id) this.known.set(url, l.id), (changed = true);
    if (removed.length) {
      const gone = new Set(removed);
      for (const [url, id] of this.known) if (id && gone.has(id)) this.known.set(url, null), (changed = true);
    }
    if (changed) this.changed();
  }

  /** Whether one of this link's URLs was looked up (a tab or related link shows it). */
  tracks(link: Pick<Link, "url" | "original_url">) {
    return this.known.has(link.url) || this.known.has(link.original_url);
  }

  stop() {
    this.controller.abort();
    if (this.timer) clearTimeout(this.timer);
  }

  snapshot = () => this.version;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private changed() {
    this.version++;
    for (const l of this.listeners) l();
  }
}

const stores = new WeakMap<QueryClient, SavedLinks>();

/** The account's saved-URL lookup, if anything has asked it yet. */
export const savedLinksOf = (client: QueryClient) => stores.get(client);

function storeFor(client: QueryClient) {
  let store = stores.get(client);
  if (!store) {
    const rowsRead = new AbortController();
    store = new SavedLinks(
      (urls, signal) => apiLookup<{ links: SavedUrl[] }>("/links/lookup", { urls }, signal),
      // The badges show the saved link's tags and save date: its row is read by id unless the page holds it.
      (ids) => {
        const rows = cachedRows(client);
        const missing = ids.filter((id) => !rows.has(id));
        const tags = client.getQueryData<Library>(libraryKey)?.tags ?? [];
        if (missing.length) void loadRows(client, missing, rowsRead.signal, (links) => hydrateLinks(links, tags)).catch(() => {});
      },
    );
    stores.set(client, store);
  }
  return store;
}

const normalized = (url: string) => {
  try {
    return normalizeUrl(url);
  } catch {
    return null;
  }
};

/** Looks up these URLs and returns which are saved (as given, not normalized: the related links of a link panel). */
export function useSavedUrls(urls: readonly string[]) {
  const client = useQueryClient();
  const store = storeFor(client);
  // The same URLs in a new array are the same request.
  const key = urls.join("\n");
  const wanted = useMemo(() => (key ? key.split("\n") : []), [key]);
  useEffect(() => store.want(wanted), [store, wanted]);
  const version = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return useMemo(() => new Set(wanted.filter((u) => version >= 0 && !!store.idOf(u))), [store, wanted, version]);
}

/** Finds the library link a tab's URL was saved as (same normalization as saving), looking the tabs' URLs up as they appear. */
export function useSavedLookup(tabs: readonly BrowserTab[]) {
  const client = useQueryClient();
  const store = storeFor(client);
  const key = [...new Set(tabs.flatMap((t) => normalized(t.url) ?? []))].join("\n");
  const wanted = useMemo(() => (key ? key.split("\n") : []), [key]);
  useEffect(() => store.want(wanted), [store, wanted]);
  const version = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const rows = useRows();
  return useCallback(
    (tab: BrowserTab): Link | undefined => {
      const url = normalized(tab.url);
      // Every answer moves `version`, so the callback changes with what the store knows.
      const id = url && version >= 0 ? store.idOf(url) : null;
      return id ? rows.get(id) : undefined;
    },
    [store, rows, version],
  );
}
