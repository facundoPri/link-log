import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { focusManager, hashKey, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { BrowserTab } from "@linklog/browser-protocol";
import { apiLookup } from "../api";
import { cachedRows, loadRows, useRows } from "../linkRows";
import { hydrateLinks, libraryKey } from "../library";
import { chunked } from "../lib/chunked";
import type { Library, Link, SavedUrl } from "../types";
import { normalizeUrl } from "../url";

/** How long a burst of new URLs (tabs opening, navigating) waits before one lookup asks for all of them. */
export const LOOKUP_DEBOUNCE_MS = 300;
/** The most URLs one `POST /api/links/lookup` takes. */
const URLS_PER_LOOKUP = 1000;
/** After a failed lookup (the 60-a-minute limit, the network), its URLs are asked for again no sooner than this. */
const RETRY_MS = 30_000;

type Lookup = (urls: string[], signal: AbortSignal) => Promise<{ links: SavedUrl[] }>;
/** Links a lookup found; `signal` ends with the store, so a read it starts ends too. */
type OnFound = (ids: string[], signal: AbortSignal) => void;

/**
 * Which URLs the user saved, for the Browser view's saved badges and the link panels' related links. It asks the
 * server (`POST /api/links/lookup`, at most 60 a minute) only for URLs it has not looked up yet, one request per burst:
 * a new URL waits 300 ms, and every new URL in that time joins the same request. A write's rows keep it current
 * (`patch`), so a save shows as saved without asking again. `refresh` asks every URL again (the library was read again,
 * the window came back), since a link saved or deleted elsewhere sends no patch. `stop` ends its timers and requests.
 */
export class SavedLinks {
  /** Each URL looked up: the id of the link saved with it, or null. */
  private known = new Map<string, string | null>();
  private wanted = new Set<string>();
  private asking = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** URLs whose lookup failed, asked again when `retryTimer` fires. */
  private failed = new Set<string>();
  /** URLs already retried once: another failure gives up until they are asked for again (`want`). */
  private retried = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Asked for while no view showed the answers (a retry came due, or a refresh): asked when a view comes back. */
  private retryWaits = false;
  private refreshWaits = false;
  private listeners = new Set<() => void>();
  private controller = new AbortController();
  version = 0;

  constructor(
    private lookup: Lookup,
    private onFound: OnFound = () => {},
    private delay = LOOKUP_DEBOUNCE_MS,
    private retryDelay = RETRY_MS,
  ) {}

  /** Asks for the URLs it has not looked up, after the burst settles. URLs it knows or is asking for change nothing. */
  want(urls: Iterable<string>) {
    let added = false;
    for (const url of urls)
      if (url && !this.known.has(url) && !this.asking.has(url) && !this.wanted.has(url)) {
        this.wanted.add(url);
        added = true;
      }
    if (added) this.schedule();
  }

  /**
   * Asks again for every URL it has looked up, in one request; the answers it has stay until the new ones come. With no
   * view showing them (the Browser view was left), it waits for the next one instead.
   */
  refresh() {
    if (!this.listeners.size) return void (this.refreshWaits = true);
    let added = false;
    for (const url of this.known.keys())
      if (!this.asking.has(url) && !this.wanted.has(url)) this.wanted.add(url), (added = true);
    if (added) this.schedule();
  }

  private schedule() {
    if (this.controller.signal.aborted) return;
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
    const signal = this.controller.signal;
    // One request at a time, in order: the lookups share a 60-a-minute limit.
    for (const chunk of chunked(urls, URLS_PER_LOOKUP)) {
      if (signal.aborted) break;
      try {
        const { links } = await this.lookup(chunk, signal);
        const byUrl = new Map<string, string>();
        for (const l of links) byUrl.set(l.url, l.id), byUrl.set(l.original_url, l.id);
        for (const url of chunk) this.known.set(url, byUrl.get(url) ?? null), this.retried.delete(url);
        const found = [...new Set(links.map((l) => l.id))];
        if (found.length) this.onFound(found, signal);
      } catch {
        if (!signal.aborted) this.retry(chunk);
      } finally {
        for (const url of chunk) this.asking.delete(url);
      }
      this.changed();
    }
    // Stopped mid-way: the chunks never sent are not being asked either.
    if (signal.aborted) this.asking.clear();
  }

  /**
   * A failed lookup's URLs, asked again once on one timer (`stop` clears it), or by the next view if none shows them
   * then. A second failure gives up: the URLs are asked again when a view asks for them again (the tabs change).
   */
  private retry(urls: readonly string[]) {
    const again = urls.filter((url) => !this.retried.has(url));
    for (const url of urls) this.retried.delete(url);
    if (!again.length) return;
    for (const url of again) this.failed.add(url), this.retried.add(url);
    this.retryTimer ??= setTimeout(() => {
      this.retryTimer = null;
      if (!this.listeners.size) return void (this.retryWaits = true);
      this.askFailed();
    }, this.retryDelay);
  }

  private askFailed() {
    const again = [...this.failed];
    this.failed.clear();
    this.want(again);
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

  /** Ends everything it started: the burst and retry timers, the lookup on the way, and the rows reads of found links. */
  stop() {
    this.controller.abort();
    if (this.timer) clearTimeout(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = this.retryTimer = null;
    this.wanted.clear();
    this.failed.clear();
    this.asking.clear();
    this.retryWaits = this.refreshWaits = false;
  }

  snapshot = () => this.version;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    // A view shows the answers again: what waited for one is asked now.
    if (this.retryWaits) (this.retryWaits = false), this.askFailed();
    if (this.refreshWaits) (this.refreshWaits = false), this.refresh();
    return () => void this.listeners.delete(listener);
  };

  private changed() {
    this.version++;
    for (const l of this.listeners) l();
  }
}

const stores = new WeakMap<QueryClient, SavedLinks>();

const stopping = new WeakMap<QueryClient, () => void>();

/** The account's saved-URL lookup, if anything has asked it yet. */
export const savedLinksOf = (client: QueryClient) => stores.get(client);

/**
 * The account's saved-URL lookup, made on first use. It asks its URLs again when the library is invalidated and when
 * the window regains focus, and lives until `stopSavedLinks` (the account's client going away).
 */
export function savedLinksFor(client: QueryClient) {
  let store = stores.get(client);
  if (!store) {
    const made = new SavedLinks(
      (urls, signal) => apiLookup<{ links: SavedUrl[] }>("/links/lookup", { urls }, signal),
      // The badges show the saved link's tags and save date: its row is read by id unless the page holds it.
      (ids, signal) => {
        const rows = cachedRows(client);
        const missing = ids.filter((id) => !rows.has(id));
        const tags = client.getQueryData<Library>(libraryKey)?.tags ?? [];
        if (missing.length) void loadRows(client, missing, signal, (links) => hydrateLinks(links, tags)).catch(() => {});
      },
    );
    const offCache = client.getQueryCache().subscribe((e) => {
      if (e.type === "updated" && e.action.type === "invalidate" && e.query.queryHash === hashKey(libraryKey)) made.refresh();
    });
    const offFocus = focusManager.subscribe((focused) => focused && made.refresh());
    stopping.set(client, () => (offCache(), offFocus(), made.stop()));
    stores.set(client, made);
    store = made;
  }
  return store;
}

/** Ends the account's saved-URL lookup: its timers, requests and subscriptions. The account's client is going away. */
export function stopSavedLinks(client: QueryClient) {
  stopping.get(client)?.();
  stopping.delete(client);
  stores.delete(client);
}

const stopLater = new WeakMap<QueryClient, ReturnType<typeof setTimeout>>();

/**
 * For the account's effect: keeps its saved-URL lookup while mounted, and returns the cleanup. The cleanup stops it a
 * task later, and a setup in between cancels that: React's development double mount (StrictMode) runs cleanup and
 * setup back to back on the same client, and the children keep the store they rendered with.
 */
export function holdSavedLinks(client: QueryClient) {
  clearTimeout(stopLater.get(client));
  stopLater.delete(client);
  return () =>
    void stopLater.set(
      client,
      setTimeout(() => {
        stopLater.delete(client);
        stopSavedLinks(client);
      }),
    );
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
  const store = savedLinksFor(client);
  // The same URLs in a new array are the same request.
  const key = urls.join("\n");
  const wanted = useMemo(() => (key ? key.split("\n") : []), [key]);
  useEffect(() => store.want(wanted), [store, wanted]);
  const version = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return useMemo(() => new Set(wanted.filter((u) => version >= 0 && !!store.idOf(u))), [store, wanted, version]);
}

const subscribeNothing = () => () => {};

/** Finds the library link a tab's URL was saved as (same normalization as saving), looking the tabs' URLs up as they appear. */
export function useSavedLookup(tabs: readonly BrowserTab[], active = true) {
  const client = useQueryClient();
  const store = savedLinksFor(client);
  // Inactive (a view that isn't showing), it asks for nothing and doesn't count as a view showing the answers.
  const key = active ? [...new Set(tabs.flatMap((t) => normalized(t.url) ?? []))].join("\n") : "";
  const wanted = useMemo(() => (key ? key.split("\n") : []), [key]);
  useEffect(() => store.want(wanted), [store, wanted]);
  const version = useSyncExternalStore(active ? store.subscribe : subscribeNothing, store.snapshot, store.snapshot);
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
