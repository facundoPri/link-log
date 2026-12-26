import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { Link2, ListChecks, Plus } from "lucide-react";
import { toast } from "sonner";
import { api, apiRead, type WriteMethod } from "./api";
import type { Batch, Lens, LensResult, LensScope, Library, LibraryPatch, Link, Tag } from "./types";
import { jevUnavailable } from "./attention";
import { allPicked, listKeyOf, listLinks, listTotal, selectAllOf, useLinkList, useListSearch, type ListKey } from "./linkList";
import { readRows, storeRows, useRows, useRowsOf } from "./linkRows";
import { clipboardUrls } from "./url";
import { lensIcon, Sidebar, type View } from "./components/Sidebar";
import { SidebarRail } from "./components/SidebarRail";
import { Toolbar, type ContextFilter } from "./components/Toolbar";
import { LinkList } from "./components/LinkList";
import { PendingLinks } from "./components/PendingLinks";
import { SelectionSurface, type LinkEntry, type Picker, type SurfaceHandle } from "./components/SelectionSurface";
import { TagDot } from "./components/TagChip";
import { plural } from "./lib/format";
import type { BulkResult } from "./components/BulkResults";
import { Inspector, type ReaderDraft } from "./components/Inspector";
import { TagDialog } from "./components/TagDialog";
import { LensDialog, type LensDraft } from "./components/LensDialog";
import { LensHeader } from "./components/LensHeader";
import { ActivityPanel } from "./components/ActivityPanel";
import { DataUseNotice } from "./components/DataUseNotice";
import { BrowserView } from "./components/browser/BrowserView";
import { BrowserRail } from "./components/browser/BrowserRail";
import { BrowserSidebar } from "./components/browser/BrowserSidebar";
import { tabDomain, useBrowserWorkspace } from "./browser/useBrowserWorkspace";
import { useSavedLookup } from "./browser/saved";
import { openUnavailable, useOpenLinks } from "./browser/openLinks";
import { BrowserInspector } from "./components/browser/BrowserInspector";
import { BrowserDialogs } from "./components/browser/BrowserDialogs";
import { useBrowserActions } from "./browser/useBrowserActions";
import { toastError, toastLinkLimit } from "./saveLimit";
import { batchBody, cancelledNote, deleteInChunks, deleteLink as deleteOneLink, submitInChunks, type BatchReply, type DeleteReply } from "./batches";
import { actionStates, BULK_ACTIONS, lacksContent, pendingStates, runAction, type BulkRunners } from "./bulkActions";
import { copyLinks } from "./lib/copy-links";
import { isInput, overlayOpen } from "./lib/overlay";
import { focusInSidebar } from "./lib/sidebar-focus";
import { keepKnown } from "./lib/keepKnown";
import { useStableCallbacks } from "./lib/useStableCallbacks";
import { dragEdge } from "./lib/edge-drag";
import {
  dragState,
  keyState,
  parseRail,
  parseStored,
  resetState,
  serialize,
  serializeRail,
  settleDrag,
  shownWidth,
  toggleRail,
  SIDEBAR_MAX,
  SIDEBAR_RAIL,
  type SidebarState,
} from "./lib/sidebar-width";
import { clampInspectorWidth, DEFAULT_INSPECTOR_WIDTH, LIST_MIN, storedInspectorWidth } from "./lib/inspector-width";
import { useQueryClient } from "@tanstack/react-query";
import { failureMessage } from "./failures";
import { useActivityMark } from "./activity";
import { batchJobsOptions, useRunningJobs } from "./entities";
import { emptyLibrary, heldBatches, hydrateLinks, useActiveBatches, useCounts, useDomains, useInvalidateLibrary, useLibrary, useOpenFailures, usePatchLibrary } from "./library";
import { useSessionRuns } from "./sessionRuns";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import "./index.css";

/** Activity's column beside the sidebar. */
const ACTIVITY_WIDTH = 340;

/** Gives the keyboard back to what opened a link in Activity. If its run ended meanwhile, its row was drawn again in another group: to the panel then. */
function focusLinkOpener(opener: Element | null) {
  if (!(opener instanceof HTMLElement)) return;
  if (opener.isConnected) return opener.focus();
  const panel = document.querySelector<HTMLElement>('section[aria-label="Activity"] [data-autofocus]');
  if (panel) panel.focus();
  else focusInSidebar("[data-activity]");
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(() =>
    typeof window === "undefined" ? false : window.matchMedia(query).matches,
  );
  useEffect(() => {
    const mql = window.matchMedia(query);
    const fn = () => setMatches(mql.matches);
    fn();
    mql.addEventListener("change", fn);
    return () => mql.removeEventListener("change", fn);
  }, [query]);
  return matches;
}

export function App({
  account,
  onSignOut,
  onSettings,
  onFeedback,
  covered,
}: {
  account: { email: string };
  onSignOut: () => void;
  onSettings: () => void;
  /** Settings is open over the library and takes the keyboard with it. */
  covered: boolean;
  onFeedback: (screen: "library" | "browser") => void;
}) {
  const libraryQuery = useLibrary();
  const library = libraryQuery.data ?? emptyLibrary;
  const loaded = !libraryQuery.isPending;
  const loadError = libraryQuery.isLoadingError ? libraryQuery.error.message : "";
  const patchLibrary = usePatchLibrary();
  const [drafts, setDrafts] = useState<Record<string, ReaderDraft | undefined>>({});
  const [activeId, setOpenLink] = useState<string | null>(null);
  // The read of a link Activity opens. Whatever is opened or closed meanwhile leaves it behind.
  const linkRead = useRef<AbortController | null>(null);
  // What opened a link from Activity, to return the keyboard to.
  const linkOpener = useRef<Element | null>(null);
  const setActiveId = useCallback((next: SetStateAction<string | null>) => {
    // A function only tidies up after something else, like a delete that ended.
    if (typeof next !== "function") {
      linkRead.current?.abort();
      if (next) linkOpener.current = null;
    }
    setOpenLink(next);
  }, []);
  const [picked, setPicked] = useState<string[]>([]);
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const [view, setView] = useState<View>("all");
  const [query, setQuery] = useState("");
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [domainFilter, setDomainFilter] = useState<string[]>([]);
  const [context, setContext] = useState<ContextFilter>("any");
  const [ascending, setAscending] = useState(false);
  const [dialog, setDialog] = useState<
    | { tag: Tag | "new" }
    | { lens: Lens | "new"; scope?: LensScope }
    | null
  >(null);
  const [browserPicked, setBrowserPicked] = useState<string[]>([]);
  const [lensFilter, setLensFilter] = useState<Set<string>>(new Set());
  const [lensMinLevel, setLensMinLevel] = useState<number | null>(null);
  const [lensScoreSort, setLensScoreSort] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteLink, setDeleteLink] = useState<Link | null>(null);
  const [deleteTag, setDeleteTag] = useState<Tag | null>(null);
  const [deleteLens, setDeleteLens] = useState<Lens | null>(null);
  const [confirmAutoTag, setConfirmAutoTag] = useState(false);
  const [confirmNoContent, setConfirmNoContent] = useState(false);
  const [extractFirst, setExtractFirst] = useState(false);
  const [confirmExtract, setConfirmExtract] = useState<string[] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<BulkResult[]>([]);
  const [dragging, setDragging] = useState(false);
  const [focusTags, setFocusTags] = useState(false);
  const dragDepth = useRef(0);
  const [pendingUrls, setPendingUrls] = useState<string[]>([]);
  const pendingSaves = useRef(new Map<string, string>());
  const captureQueue = useRef(Promise.resolve());
  const captureActive = useRef(true);
  useEffect(() => {
    captureActive.current = true;
    return () => {
      captureActive.current = false;
      for (const id of new Set(pendingSaves.current.values())) toast.dismiss(id);
    };
  }, []);
  const listScroll = useRef<HTMLDivElement>(null);
  const sidebarAside = useRef<HTMLElement>(null);
  const [sidebarState, setSidebarState] = useState<SidebarState>(() => ({
    rail: parseRail(localStorage.getItem("linklog.sidebar")),
    width: parseStored(localStorage.getItem("linklog.sidebar.width")),
  }));
  // While the edge is dragged, what it shows: the rail or the sidebar, and the width the drag painted when it switched
  // (React must write that, not the stored width). Null otherwise.
  const [dragShown, setDragShown] = useState<{ rail: boolean; width: number } | null>(null);
  const railShown = dragShown?.rail ?? sidebarState.rail;
  const inspectorAside = useRef<HTMLElement>(null);
  const [inspectorWidth, setInspectorWidth] = useState(() => storedInspectorWidth(localStorage.getItem("linklog.inspector")));
  const search = useRef<HTMLInputElement>(null);
  // Batches started from the selection surface; the ones that settle with failures get a results card.
  const selectionBatches = useRef(new Set<string>());
  // "Extract, then auto-tag" is one flow with one results card, on the auto-tag batch: the extract batches are
  // reported through it, since the auto-tag jobs that fail do so because their extraction did.
  const extractFlows = useRef(new Map<string, string[]>());
  const flowExtracts = useRef(new Set<string>());
  const { trackBatch, startRun } = useSessionRuns({
    onActivity: () => setActivityOpen(true),
    onSettled: (batches, failed) => {
      for (const batch of batches) {
        if (failed ? selectionBatches.current.has(batch.id) : extractFlows.current.has(batch.id)) void showFailures(batch);
        selectionBatches.current.delete(batch.id);
      }
    },
  });
  const narrow = useMedia("(max-width: 1099px)");
  const mobile = useMedia("(max-width: 767px)");
  // Beside Activity the link panel needs a wider window; under that it lies over the list, still beside Activity.
  const tight = useMedia("(max-width: 1375px)");
  const activityDocked = activityOpen && !narrow;
  const inspectorOver = activityDocked && tight;
  // What the sidebar and Activity take beside the list.
  const besideList = shownWidth(sidebarState) + (activityDocked ? ACTIVITY_WIDTH : 0);
  const ws = useBrowserWorkspace(library, view === "browser", loaded && !loadError, startRun);
  const openLinks = useOpenLinks(ws.browser, setPicked);
  const browserController = useBrowserActions(
    ws,
    startRun,
    (tabIds) =>
      setBrowserPicked((cur) =>
        tabIds
          ? cur.filter((id) => !ws.tabs.some((t) => t.tabInstanceId === id && tabIds.includes(t.tabId)))
          : [],
      ),
  );
  const browserActions = browserController.actions;
  // The view's selection surface: its palette's links page is where pasted, dropped and added links go.
  const surface = useRef<SurfaceHandle>(null);
  const libraryLenses = useMemo(
    () => library.lenses.filter((l) => l.scope !== "browser"),
    [library.lenses],
  );
  const jevReason = jevUnavailable(library.capabilities);

  useEffect(() => {
    localStorage.setItem("linklog.sidebar", serializeRail(sidebarState.rail));
    localStorage.setItem("linklog.sidebar.width", serialize(sidebarState.width));
  }, [sidebarState]);

  // What Settings started (a Slack import, a new key at work elsewhere) may have saved links meanwhile.
  const invalidateLibrary = useInvalidateLibrary();
  const wasCovered = useRef(covered);
  useEffect(() => {
    if (wasCovered.current && !covered) void invalidateLibrary();
    wasCovered.current = covered;
  }, [covered, invalidateLibrary]);

  const jobsByLink = useRunningJobs(heldBatches(library.batches, useOpenFailures().data));
  const queryClient = useQueryClient();

  // The same jobs Activity lists, narrowed to the failed ones, so the selection surface can say why and re-select them.
  const showFailures = async (b: Batch) => {
    if (flowExtracts.current.has(b.id)) return;
    const failedOf = async (batchId: string) => {
      const jobs = await queryClient.fetchQuery({ ...batchJobsOptions(batchId), staleTime: 0 });
      return jobs
        .filter((j) => j.status === "failed" && j.step !== "Cancelled" && j.link_id)
        .map((j) => ({
          linkId: j.link_id!,
          title: j.title,
          reason: j.error ?? failureMessage(j.reason) ?? "Something went wrong.",
        }));
    };
    try {
      const upstream = extractFlows.current.get(b.id) ?? [];
      extractFlows.current.delete(b.id);
      const [own, ...extracted] = await Promise.all([failedOf(b.id), ...upstream.map(failedOf)]);
      // The extraction reason wins: the auto-tag job only knows the content is missing.
      const byLink = new Map(extracted.flat().map((f) => [f.linkId, f]));
      for (const f of own ?? []) if (!byLink.has(f.linkId)) byLink.set(f.linkId, f);
      const failed = [...byLink.values()];
      for (const id of upstream) flowExtracts.current.delete(id);
      if (failed.length)
        setResults((cur) =>
          [...cur.filter((r) => r.batchId !== b.id), { batchId: b.id, kind: b.kind, total: b.total, failed }].slice(-3),
        );
    } catch {
      /* the toast still points to Activity */
    }
  };

  const showRecentLinks = useCallback(() => {
    setView("all");
    setQuery("");
    setTagIds([]);
    setDomainFilter([]);
    setContext("any");
    setAscending(false);
    listScroll.current?.scrollTo({ top: 0 });
  }, []);

  const save = useCallback(async (url: string, tags: string[] = []) => {
    const data = await api("/links", "POST", { url, tags });
    patchLibrary(data);
    showRecentLinks();
    if (data.duplicate) toast.success("Link moved to the top", { description: "Already in your library." });
    else toast.success("Link saved");
  }, [showRecentLinks, patchLibrary]);

  /** Saves pasted links, with tags when picked. Every chunk carries the same tags. */
  const capture = useCallback((parsed: string[], tags: string[] = []) => {
    // A second paste while the first request is pending must not send the same URLs again.
    const urls = parsed.filter((url) => !pendingSaves.current.has(url));
    if (!urls.length) {
      toast.loading("Saving links…", {
        id: pendingSaves.current.get(parsed[0]!),
        description: "These links are already being saved.",
      });
      return;
    }
    const id = crypto.randomUUID();
    const count = (n: number) => `${n} ${n === 1 ? "link" : "links"}`;
    const summary = (added: number, existing: number) => [
      added ? `${count(added)} saved` : "",
      existing ? `${count(existing)} moved to the top` : "",
    ].filter(Boolean).join(" · ");
    for (const url of urls) pendingSaves.current.set(url, id);
    setPendingUrls([...pendingSaves.current.keys()]);
    showRecentLinks();
    toast.loading(`Saving ${count(urls.length)}…`, { id });
    // Serialize separate pastes so an older response cannot replace a newer library snapshot.
    captureQueue.current = captureQueue.current.then(async () => {
      let added = 0, existing = 0, confirmed = 0;
      try {
        for (let offset = 0; offset < urls.length; offset += 100) {
          if (!captureActive.current) return;
          const chunk = urls.slice(offset, offset + 100);
          const data = await api<LibraryPatch & { imported: number; duplicates: number }>("/import", "POST", { urls: chunk, ...(tags.length ? { tags } : {}) });
          if (!captureActive.current) return;
          patchLibrary(data);
          added += data.imported;
          existing += data.duplicates;
          confirmed += chunk.length;
          for (const url of chunk) pendingSaves.current.delete(url);
          setPendingUrls([...pendingSaves.current.keys()]);
          toast.loading(`Saving ${count(urls.length)}…`, { id, description: `${confirmed} of ${urls.length} confirmed` });
        }
        toast.success(summary(added, existing), {
          id,
          description: [
            tags.length ? `Tagged ${tags.join(", ")}.` : "",
            added ? "New links will be processed in the background." : "Already in your library.",
          ].filter(Boolean).join(" "),
        });
      } catch (e) {
        if (!captureActive.current) return;
        if (toastLinkLimit(e, { saved: added, existing, left: urls.length - confirmed }, id)) {
          // A tag refused at the last moment leaves its links saved, and the refusal does not bring them.
          void invalidateLibrary();
          return;
        }
        toast.error(confirmed ? summary(added, existing) : "Couldn't confirm the save", {
          id,
          description: `${(e as Error).message} You can paste again to retry; links won't be duplicated.`,
        });
      } finally {
        for (const url of urls) pendingSaves.current.delete(url);
        setPendingUrls([...pendingSaves.current.keys()]);
      }
    });
  }, [showRecentLinks, patchLibrary, invalidateLibrary]);

  const mutate = useCallback(async (path: string, method: WriteMethod, body: unknown = {}) => {
    patchLibrary(await api(path, method, body));
  }, [patchLibrary]);

  const runBatch = useCallback(
    async (
      kind: "autotag" | "extract" | "lens",
      ids: string[],
      lensId?: string,
      fromSelection = false,
      /** Called with the new batch ids before they are watched, so a caller can tag them in time. */
      onBatches?: (batchIds: string[]) => void,
    ) => {
      setRunning(true);
      try {
        const { batchIds, skipped } = await submitInChunks<LibraryPatch & BatchReply>(
          ids,
          (chunk, selection) => api<LibraryPatch & BatchReply>("/batches", "POST", batchBody(kind, chunk, lensId, selection)),
          (data) => patchLibrary(data),
        );
        onBatches?.(batchIds);
        for (const id of batchIds) {
          if (fromSelection) selectionBatches.current.add(id);
          trackBatch(id);
        }
        if (skipped.length)
          toast(`Skipped ${skipped.length} ${skipped.length === 1 ? "link" : "links"} without content`, {
            description: "Extract the content first.",
          });
      } catch (e) {
        toastError(e);
        throw e;
      } finally {
        setRunning(false);
      }
    },
    [patchLibrary, trackBatch],
  );

  useEffect(() => () => linkRead.current?.abort(), [view, covered, ws.activeTabId]);

  // Keyboard: / search, ⌘\ sidebar, ⌘A select all, Esc close inspector, ↑/↓ navigate while inspector open.
  // ⌘K and the action keys belong to each view's SelectionSurface.
  const filteredRef = useRef<Link[]>([]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (covered) return;
      // Browser view has its own search, selection and Escape handling.
      if (view === "browser" && e.key !== "\\") return;
      if (view !== "browser" && activeId && (e.defaultPrevented || overlayOpen())) return;
      if (e.key === "/" && !isInput(e.target) && !dialog) {
        e.preventDefault();
        search.current?.focus();
        return;
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "\\" &&
        !isInput(e.target) &&
        !mobile
      ) {
        e.preventDefault();
        setSidebarState(toggleRail);
        return;
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === "a" &&
        !isInput(e.target) &&
        !dialog
      ) {
        e.preventDefault();
        void selectAllEvent();
        return;
      }
      if (e.key === "Escape" && !dialog && !e.defaultPrevented) {
        if (activeId) setActiveId(null);
        else setPicked([]);
        return;
      }
      if (
        (e.key === "ArrowDown" || e.key === "ArrowUp") &&
        activeId &&
        !dialog &&
        !isInput(e.target)
      ) {
        const list = filteredRef.current;
        const i = list.findIndex((l) => l.id === activeId);
        const next = list[i + (e.key === "ArrowDown" ? 1 : -1)];
        if (next) {
          e.preventDefault();
          setActiveId(next.id);
        } else if (e.key === "ArrowDown" && i === list.length - 1) {
          // The last loaded row: the next page is read, and its first row opens.
          e.preventDefault();
          void loadNextEvent().then((more) => {
            const after = more[more.findIndex((l) => l.id === activeId) + 1];
            if (after) setActiveId((cur) => (cur === activeId ? after.id : cur));
          });
        }
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [dialog, activeId, view, covered]);

  useEffect(() => {
    setTagIds((current) => keepKnown(current, new Set(library.tags.map((t) => t.id))));
  }, [library.tags]);

  const activeLens =
    typeof view === "object"
      ? (library.lenses.find((l) => l.id === view.id) ?? null)
      : null;
  const activeLensId = activeLens?.id ?? null;
  useEffect(() => {
    setLensFilter(new Set());
    setLensMinLevel(null);
    setLensScoreSort(activeLens?.type === "score");
  }, [activeLensId]);

  // The list searches once typing pauses: each search is a request.
  const searched = useListSearch(query);
  const listKey = useMemo(
    () => listKeyOf({ query: searched, domainFilter, context, view, tagIds, ascending, activeLens, lensFilter, lensMinLevel, lensScoreSort }),
    [searched, domainFilter, context, view, tagIds, ascending, activeLens, lensFilter, lensMinLevel, lensScoreSort],
  );
  const list = useLinkList(listKey, view !== "browser");
  const filtered = useMemo(() => listLinks(list.data), [list.data]);
  const total = listTotal(list.data);
  // The first page of these filters failed (a later page's failure is the list's own closing row).
  const listError = list.isError && !list.isFetchNextPageError ? list.error.message : "";
  const hasMore = !!list.hasNextPage;
  filteredRef.current = filtered;
  const loadMore = useCallback(() => {
    if (list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage();
  }, [list.hasNextPage, list.isFetchingNextPage, list.fetchNextPage]);
  // The inspector's ArrowDown on the last loaded row: the next page, and the rows it brings.
  const loadNextEvent = useEffectEvent(async () => (list.hasNextPage ? listLinks((await list.fetchNextPage()).data) : filtered));
  useActiveBatches(filtered);
  // A new filter or sort starts at the top of its results.
  useEffect(() => {
    listScroll.current?.scrollTo({ top: 0 });
  }, [searched, domainFilter, context, view, tagIds, ascending, activeLensId, lensFilter, lensMinLevel, lensScoreSort]);

  const domains = useDomains().data ?? [];
  const counts = useCounts().data;
  const rows = useRows();
  const loadedById = useMemo(() => new Map(filtered.map((l) => [l.id, l])), [filtered]);
  const hydrate = useCallback((wire: LibraryPatch["links"]) => hydrateLinks(wire, library.tags), [library.tags]);
  const rowOf = (id: string) => loadedById.get(id) ?? rows.get(id);
  const pendingNewUrls = useMemo(() => {
    const saved = new Set(filtered.flatMap((link) => [link.original_url, link.url]));
    return pendingUrls.filter((url) => !saved.has(url));
  }, [pendingUrls, filtered]);

  // "Select all": every link the filters match, loaded or not (the server's ids past the loaded pages). While the
  // previous filters' rows still show, it picks none of them: it waits for this list's ids.
  const selectAll = async () => {
    const key = listKey;
    const { now, rest } = selectAllOf(queryClient, key, { data: list.data, placeholder: list.isPlaceholderData });
    if (now) setPicked(now);
    if (!rest) return;
    try {
      const ids = await rest;
      if (latestKey.current === key) setPicked(ids);
    } catch (e) {
      toast.error("Couldn't select every link", { description: (e as Error).message });
    }
  };
  const selectAllEvent = useEffectEvent(selectAll);
  // An answer that comes back after the filters changed selects nothing.
  const latestKey = useRef<ListKey>(listKey);
  useLayoutEffect(() => {
    latestKey.current = listKey;
  });

  // The open link: a loaded row, or (once the filters change) the row kept for it in the row cache.
  const activeLink = (activeId && rowOf(activeId)) || null;
  useEffect(() => {
    const row = activeId ? loadedById.get(activeId) : undefined;
    if (row) storeRows(queryClient, [row]);
  }, [queryClient, activeId, loadedById]);
  useEffect(() => {
    if (activeId && !activeLink) setActiveId(null);
  }, [activeId, activeLink]);
  // Selected links past the loaded rows are read by id; the actions wait for them (pendingStates).
  const picks = useRowsOf(picked, loadedById, hydrate, (gone) => setPicked((cur) => cur.filter((id) => !gone.includes(id))));
  const visibleOrder = new Map(filtered.map((link, index) => [link.id, index]));
  const pickedLinks = [...picks.links].sort(
    (a, b) => (visibleOrder.get(a.id) ?? Infinity) - (visibleOrder.get(b.id) ?? Infinity) || 0,
  );
  const isFiltered = !!(
    query ||
    domainFilter.length ||
    context !== "any" ||
    tagIds.length ||
    view !== "all"
  );

  const clearFilters = () => {
    setQuery("");
    setDomainFilter([]);
    setContext("any");
    setTagIds([]);
    setLensFilter(new Set());
    setLensMinLevel(null);
    setView("all");
  };

  const toggleTagFilter = (id: string) => {
    if (view === "untagged" || view === "attention") setView("all");
    setTagIds((c) => (c.includes(id) ? c.filter((t) => t !== id) : [...c, id]));
  };

  const toggleDomainFilter = (name: string) => {
    setDomainFilter((c) =>
      c.includes(name) ? c.filter((d) => d !== name) : [...c, name],
    );
  };

  const pickMany = (ids: string[], checked: boolean) =>
    setPicked((cur) =>
      checked
        ? [...new Set([...cur, ...ids])]
        : cur.filter((id) => !ids.includes(id)),
    );

  // Selected links with no content and no extraction on the way: auto-tag skips them unless the user
  // explicitly asks to extract them first (Jev never starts an extraction by itself).
  const noContent = pickedLinks.filter(lacksContent);
  const doAutoTag = async (extract = extractFirst) => {
    setConfirmAutoTag(false);
    setConfirmNoContent(false);
    setExtractFirst(false);
    const extractIds: string[] = [];
    try {
      const targets = extract ? noContent.filter((l) => !l.processing).map((l) => l.id) : [];
      // The auto-tag jobs of these links wait for their extraction and start when it settles.
      if (targets.length)
        await runBatch("extract", targets, undefined, true, (ids) => {
          extractIds.push(...ids);
          for (const id of ids) flowExtracts.current.add(id);
        });
      // "Auto-tag N with content" sends only those N; the server still skips any that changed meanwhile.
      await runBatch(
        "autotag",
        extract ? picked : picked.filter((id) => !noContent.some((l) => l.id === id)),
        undefined,
        true,
        (ids) => {
          if (extractIds.length) for (const id of ids) extractFlows.current.set(id, extractIds);
        },
      );
      if (!extract && noContent.length) toast(`Skipped ${noContent.length} ${noContent.length === 1 ? "link" : "links"} without content`, { description: "Extract the content first." });
      setPicked([]);
    } catch {
      // The flow never started its auto-tag half, so the extraction reports on its own.
      for (const id of extractIds) flowExtracts.current.delete(id);
    }
  };
  const proceedAutoTag = (extract: boolean) => {
    setConfirmNoContent(false);
    if (manualTagged) {
      setExtractFirst(extract);
      setConfirmAutoTag(true);
    } else void doAutoTag(extract);
  };

  const extractFromSelection = useRef(false);
  const doExtract = async (ids: string[]) => {
    setConfirmExtract(null);
    try {
      await runBatch("extract", ids, undefined, extractFromSelection.current);
      setPicked((cur) => cur.filter((id) => !ids.includes(id)));
    } catch {
      /* toasted */
    }
  };

  const requestExtract = (ids: string[], fromSelection = false) => {
    extractFromSelection.current = fromSelection;
    const targets = ids.flatMap((id) => rowOf(id) ?? []);
    if (targets.length === 1 && !targets[0]!.content_key) {
      void doExtract(ids);
      return;
    }
    setConfirmExtract(ids);
  };

  const doDelete = async (ids: string[]) => {
    setConfirmDelete(null);
    setDeleting(true);
    let out;
    try {
      out = await deleteInChunks<LibraryPatch & DeleteReply>(
        ids,
        (chunk) => api<LibraryPatch & DeleteReply>("/links/delete", "POST", { ids: chunk }),
        patchLibrary,
        async (chunk) => {
          // Only decides what was deleted; the cache refreshes through its query, so this read can't overwrite a newer write.
          const { links } = await readRows(chunk, new AbortController().signal);
          return new Set(links.map((l) => l.id));
        },
      );
    } finally {
      setDeleting(false);
    }
    // Only links a failed request left untouched stay selected.
    const sent = new Set(ids);
    const left = new Set(out.untouched);
    setPicked((cur) => cur.filter((id) => left.has(id) || !sent.has(id)));
    const gone = new Set(out.deleted);
    setActiveId((cur) => (cur && gone.has(cur) ? null : cur));
    const cancelled = cancelledNote(out.cancelled, out.deleted.length);
    if (out.error)
      toast.error(`Deleted ${out.deleted.length} of ${plural(ids.length, "link")}`, {
        description: [out.error.message, cancelled, "The rest stay selected."].filter(Boolean).join(" "),
      });
    else if (!out.deleted.length) toast("No links deleted", { description: "They were already deleted." });
    else toast.success(`Deleted ${plural(out.deleted.length, "link")}`, { description: cancelled });
  };

  const manualTagged = pickedLinks.filter((l) =>
    l.tags.some((t) => t.origin === "manual"),
  ).length;

  const runLens = (lensId: string) =>
    void runBatch("lens", picked, lensId, true)
      .then(() => setPicked([]))
      .catch(() => {
        /* toasted */
      });
  const requestAutoTag = () => {
    if (noContent.length) setConfirmNoContent(true);
    else proceedAutoTag(false);
  };
  // Every bulk surface (bar, palette, shortcuts) runs actions through these, the same paths the buttons always used.
  const bulkRunners: BulkRunners = {
    autotag: requestAutoTag,
    lens: runLens,
    extract: () => requestExtract(picked, true),
    copy: (links, withTitles) => void copyLinks(links, withTitles),
    open: (links) => void openLinks.open(links),
    delete: (links) => setConfirmDelete(links.map((l) => l.id)),
  };
  const bulkStates = pendingStates(
    actionStates(BULK_ACTIONS, pickedLinks, {
      tags: library.tags,
      jevReason,
      running,
      openReason: openUnavailable(ws.browser),
      opening: openLinks.opening,
      deleting,
    }),
    picks.loading,
    picks.failed,
  );
  const linkEntry: LinkEntry = {
    command: { label: "Add links…", description: "Save to your Library, with optional tags", icon: Plus },
    submitLabel: (n) => `Save ${plural(n, "link")} to Library`,
    note: "Saved to your Library and extracted in the background.",
    // The same limits /import checks, so the palette never closes on links the server refuses.
    problem: (_urls, picks) =>
      picks.length > 20 ? "Use up to 20 tags." : picks.some((p) => p.label.trim().length > 40) ? "Use tags of up to 40 characters." : null,
    choice: {
      heading: "Tags",
      multiple: true,
      placeholder: "Add tags (optional)…",
      choices: library.tags.map((t) => ({ id: t.name, label: t.name, icon: <TagDot name={t.name} /> })),
      newLabel: (name) => `Create tag “${name}”`,
    },
    onSubmit: (urls, picks) => capture(urls, picks.map((p) => p.label)),
  };
  const lensPicker: Picker = {
    placeholder: "Pick a lens…",
    empty: libraryLenses.length ? "No matching lens" : "No lenses yet",
    choices: libraryLenses.map((lens) => ({
      id: lens.id,
      label: lens.name,
      description: lens.question,
      icon: lensIcon(lens.type, "size-4 shrink-0"),
    })),
    newLabel: "New lens…",
    onNew: () => setDialog({ lens: "new" }),
  };
  // Every match is selected: this list's own ids (its loaded rows, a lens view's order, or the ids "select all" read,
  // which writes keep current) are all picked. Picks made under other filters don't count toward it.
  const allVisibleSelected = !list.isPlaceholderData && allPicked(queryClient, listKey, list.data, pickedSet);
  // The bar, chip or mobile bar covers the list's end while links are selected and while it reports a run.
  const bulkSurfaceShown = view !== "browser" && (picked.length > 0 || results.length > 0);
  const selectFailed = (r: BulkResult) => {
    // A failed link deleted since is dropped once its row is read (useRowsOf).
    setPicked(r.failed.map((f) => f.linkId));
    setResults((cur) => cur.filter((x) => x.batchId !== r.batchId));
  };
  const dismissResult = (r: BulkResult) => setResults((cur) => cur.filter((x) => x.batchId !== r.batchId));


  const selectView = (v: View) => {
    setView(v);
    setTagIds([]);
    setMenuOpen(false);
  };
  const pickTag = (id: string) => {
    toggleTagFilter(id);
    setMenuOpen(false);
  };
  const pickLens = (id: string) => {
    setView({ kind: "lens", id });
    setActiveId(null);
    setMenuOpen(false);
  };
  const toggleActivity = () => {
    setActivityOpen(!activityOpen);
    setMenuOpen(false);
  };
  const closeActivity = () => {
    linkRead.current?.abort();
    setActivityOpen(false);
    // The sheet of a narrow window does it once it has closed.
    if (activityDocked) focusInSidebar("[data-activity]");
  };
  const activity = { open: activityOpen, ...useActivityMark() };
  // Settings opens over the page, so a phone's drawer has to get out of its way.
  const openSettings = () => {
    setMenuOpen(false);
    onSettings();
  };
  const openFeedback = () => {
    setMenuOpen(false);
    onFeedback(view === "browser" ? "browser" : "library");
  };
  const browserCount = ws.browser.snapshot ? ws.tabs.length : null;

  const sidebarRail = (
    <SidebarRail
      library={library}
      view={view}
      tagIds={tagIds}
      activity={activity}
      browserCount={browserCount}
      browserPanel={<BrowserRail ws={ws} onEditDestination={browserActions.editDestination} />}
      account={account}
      onView={selectView}
      onToggleTag={pickTag}
      onOpenLens={pickLens}
      onActivity={toggleActivity}
      onSignOut={onSignOut}
      onSettings={openSettings}
      onFeedback={openFeedback}
    />
  );

  const sidebar = (
    <Sidebar
      library={library}
      view={view}
      tagIds={tagIds}
      activity={activity}
      onView={selectView}
      onToggleTag={pickTag}
      onNewTag={() => setDialog({ tag: "new" })}
      onEditTag={(tag) => setDialog({ tag })}
      onDeleteTag={setDeleteTag}
      onOpenLens={pickLens}
      onNewLens={() => setDialog({ lens: "new" })}
      onEditLens={(lens) => setDialog({ lens })}
      onDeleteLens={setDeleteLens}
      onActivity={toggleActivity}
      account={account}
      onSignOut={onSignOut}
      onSettings={openSettings}
      onFeedback={openFeedback}
      browserCount={browserCount}
      browserPanel={
        <BrowserSidebar
          ws={ws}
          onNewGroup={() =>
            browserActions.newGroup(
              ws.tabs.filter((t) => browserPicked.includes(t.tabInstanceId)),
            )
          }
          onEditDestination={browserActions.editDestination}
          onTogglePin={browserActions.togglePin}
          onUngroupAll={(groupId) => void browserActions.ungroupAll(groupId)}
          onSelectGroup={(groupId) =>
            setBrowserPicked(
              ws.tabs.filter((t) => t.groupId === groupId).map((t) => t.tabInstanceId),
            )
          }
          onNewLens={() => setDialog({ lens: "new", scope: "browser" })}
          onEditLens={(lens) => setDialog({ lens })}
          onDeleteLens={setDeleteLens}
          onCleanLens={browserActions.requestClean}
          onReevaluateLens={(lens) => browserActions.reevaluate(lens)}
        />
      }
    />
  );

  // One object for every row, so a render of this component doesn't re-render the rows (FAC-599).
  const rowActions = useStableCallbacks({
    onActivate: (id: string) => {
      setActiveId(id);
      setFocusTags(false);
    },
    onToggleTagFilter: toggleTagFilter,
    onDomainFilter: toggleDomainFilter,
    onEditTags: (link: Link) => {
      setActiveId(link.id);
      setFocusTags(true);
    },
    onExtract: (link: Link) => requestExtract([link.id]),
    onRetry: (link: Link, step?: "content") =>
      void mutate(`/links/${link.id}/retry`, "POST", step ? { step } : {}).catch((e) =>
        toast.error(e.message),
      ),
    onDismiss: (link: Link) =>
      void mutate(`/links/${link.id}/dismiss`, "POST").catch((e) =>
        toast.error(e.message),
      ),
    onUsePreview: (link: Link) =>
      void mutate(`/links/${link.id}/use-preview`, "POST").catch((e) =>
        toast.error(e.message),
      ),
    onDelete: setDeleteLink,
    onCopyUrl: (link: Link) => {
      void navigator.clipboard.writeText(link.url);
      toast("URL copied");
    },
  });

  // Only the Browser view's inspector reads it: elsewhere it asks for nothing (no lookup once the view is left).
  const savedTab = useSavedLookup(ws.tabs, view === "browser");
  const activeTab =
    view === "browser" ? ws.tabs.find((t) => t.tabInstanceId === ws.activeTabId) ?? null : null;
  const browserInspector = activeTab && (
    <BrowserInspector
      key={activeTab.tabInstanceId}
      tab={activeTab}
      group={ws.groups.find((g) => g.groupId === activeTab.groupId)}
      saved={savedTab(activeTab)}
      preview={ws.previews[activeTab.tabInstanceId]}
      domain={tabDomain(activeTab)}
      lenses={ws.activeLenses}
      records={ws.runner.results[activeTab.tabInstanceId]}
      read={async (fresh) => {
        const { captures } = await ws.browser.request(
          "capture",
          // With the revision: a tab that navigated meanwhile is refused, never shown with another page's content.
          { tabs: [{ tabId: activeTab.tabId, tabInstanceId: activeTab.tabInstanceId, documentRevision: activeTab.documentRevision }], fresh },
          60_000,
        );
        const c = captures[0];
        if (!c?.capture) throw new Error(c?.error || "The page could not be read.");
        return c.capture;
      }}
      onClose={() => ws.setActiveTabId(null)}
      onFocus={() => browserActions.focus(activeTab)}
      onCopy={() => browserActions.copy(activeTab)}
      onSave={() => void browserActions.save([activeTab])}
      onMove={() => browserActions.chooseMove([activeTab])}
      onUngroup={() => void browserActions.ungroup([activeTab])}
      onCloseTab={() => browserActions.requestClose([activeTab])}
      onRetry={(lens) => browserActions.reevaluate(lens, [activeTab])}
      onMetadata={(lens) => browserActions.evaluateMetadata(lens, activeTab)}
      onAllowAccess={() => void ws.browser.request("openPermissions", {}).catch(() => {})}
      onLoad={() => browserActions.loadContent([activeTab])}
      onSleep={() => browserActions.sleep([activeTab])}
      onToggleGroup={ws.toggleGroupFilter}
      onDomainFilter={ws.toggleDomain}
      onSaveRelated={(url) => save(url)}
      jevReason={ws.jevReason}
    />
  );
  const showInspector = view === "browser" ? !!activeTab : !!activeLink;
  const closeInspector = () => (view === "browser" ? ws.setActiveTabId(null) : setActiveId(null));

  const libraryInspector = activeLink && (
    <Inspector
      key={activeLink.id}
      link={activeLink}
      draft={drafts[activeLink.id]}
      setDraft={(draft) => setDrafts((current) => ({ ...current, [activeLink.id]: draft }))}
      tags={library.tags}
      lenses={libraryLenses}
      onClose={() => setActiveId(null)}
      onChange={patchLibrary}
      onDeleted={() => setActiveId((id) => id === activeLink.id ? null : id)}
      onRunLens={(lens) => void runBatch("lens", [activeLink.id], lens.id)}
      onOpenLens={(id) => setView({ kind: "lens", id })}
      onToggleTag={toggleTagFilter}
      onAutoTag={() => void runBatch("autotag", [activeLink.id])}
      running={jobsByLink.get(activeLink.id)?.kind ?? null}
      jevReason={jevReason}
      onExtract={() => {
        extractFromSelection.current = false;
        void doExtract([activeLink.id]);
      }}
      onSelectTrack={async (language) => {
        try {
          const data = await api<LibraryPatch & { batchId?: string }>(`/links/${activeLink.id}/transcript`, "POST", { language });
          patchLibrary(data);
          if (data.batchId) trackBatch(data.batchId);
        } catch (e) { toast.error((e as Error).message); }
      }}
      onRetry={() => {
        void mutate(`/links/${activeLink.id}/retry`, "POST").catch((e) =>
          toast.error(e.message),
        );
      }}
      onRetryContent={() => {
        void mutate(`/links/${activeLink.id}/retry`, "POST", { step: "content" }).catch((e) =>
          toast.error(e.message),
        );
      }}
      onSaveRelated={(url) => save(url)}
      focusTags={focusTags}
    />
  );
  const inspector = view === "browser" ? browserInspector : libraryInspector;

  // Closed from inside, the column takes the focus with it. (A narrow window's sheet gives it back itself.)
  // Either way what opened it is forgotten, so it can't take the keyboard from what closes next.
  useEffect(() => {
    if (activeId || narrow) return;
    if (document.activeElement === document.body) focusLinkOpener(linkOpener.current);
    linkOpener.current = null;
  }, [activeId, narrow]);

  const activityPanel = (
    <ActivityPanel
      onClose={closeActivity}
      // What lies over the list goes first.
      onEscape={() => (inspectorOver && showInspector ? closeInspector() : closeActivity())}
      onShowAttention={() => {
        clearFilters();
        setActiveId(null);
        setView("attention");
        // A sheet would keep covering what it shows.
        if (narrow) setActivityOpen(false);
      }}
      onOpenLink={(id) => void openLink(id)}
    />
  );
  // From Activity, whose links may be past the list's loaded rows, or filtered out of it.
  const openLink = async (id: string) => {
    const opener = document.activeElement;
    linkRead.current?.abort();
    if (!rowOf(id)) {
      const { signal } = (linkRead.current = new AbortController());
      try {
        const { links } = await readRows([id], signal);
        if (signal.aborted) return;
        if (!links.length) return void toast("That link is no longer in your library.");
        storeRows(queryClient, hydrate(links));
      } catch (e) {
        if (signal.aborted) return;
        return void toast.error("Couldn't open the link", { description: (e as Error).message });
      }
    }
    if (view === "browser") setView("all");
    setActiveId(id);
    linkOpener.current = opener;
    setFocusTags(false);
  };

  return (
    <TooltipProvider delayDuration={400}>
    <div
      className="group/app relative flex h-dvh overflow-clip"
      onDragEnter={(e) => {
        // Like paste: Browser's own dialogs (Autogroup review, Open links, confirms) keep what the user is doing.
        if (view === "browser" && overlayOpen()) return;
        if (e.dataTransfer.types.some((t) => ["text/uri-list", "text/plain"].includes(t))) {
          e.preventDefault();
          dragDepth.current++;
          setDragging(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.some((t) => ["text/uri-list", "text/plain"].includes(t))) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        if (--dragDepth.current <= 0) {
          dragDepth.current = 0;
          setDragging(false);
        }
      }}
      onDrop={(e) => {
        dragDepth.current = 0;
        setDragging(false);
        if (overlayOpen()) {
          // An open dialog keeps what the user is doing: a drop into a field inserts natively, anywhere else it
          // must not navigate away.
          if (!isInput(e.target)) e.preventDefault();
          return;
        }
        e.preventDefault();
        const urls = clipboardUrls(e.dataTransfer);
        if (urls.length) surface.current?.enterLinks(urls);
      }}
    >
      {!mobile && (
        <aside
          ref={sidebarAside}
          data-rail={railShown || undefined}
          className="group/sidebar relative shrink-0 border-r bg-sidebar"
          style={{ width: dragShown?.width ?? shownWidth(sidebarState) }}
        >
          <div
            key={railShown ? "rail" : "full"}
            className={cn(
              "h-full overflow-hidden animate-in fade-in-0 duration-150 ease-out-strong group-data-dragging/sidebar:animate-none motion-reduce:animate-none",
              !railShown && "slide-in-from-left-2",
            )}
          >
            {railShown ? sidebarRail : sidebar}
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuemin={SIDEBAR_RAIL}
            aria-valuemax={SIDEBAR_MAX}
            aria-valuenow={shownWidth(sidebarState)}
            tabIndex={0}
            className="group/handle absolute inset-y-0 -right-[5px] z-20 w-[9px] cursor-col-resize touch-none outline-none"
            onDoubleClick={() => setSidebarState(resetState())}
            onKeyDown={(e) => {
              const next = keyState(sidebarState, e.key);
              if (next === sidebarState) return;
              e.preventDefault();
              setSidebarState(next);
            }}
            onPointerDown={(e) => {
              const aside = sidebarAside.current;
              const from = sidebarState;
              const left = aside?.getBoundingClientRect().left ?? 0;
              let drag = { rail: from.rail, width: shownWidth(from), holding: false };
              dragEdge(
                e,
                aside,
                (ev) => (drag = dragState(ev.clientX - left, from.rail)).width,
                () => {
                  aside?.removeAttribute("data-collapse");
                  setDragShown(null);
                  setSidebarState(settleDrag(from, drag));
                },
                (painted) => {
                  aside?.toggleAttribute("data-collapse", drag.holding);
                  setDragShown((cur) => (cur?.rail === drag.rail ? cur : { rail: drag.rail, width: painted }));
                },
              );
            }}
          >
            <span
              aria-hidden
              className="absolute inset-y-0 left-[3px] w-[3px] scale-x-[0.34] bg-border transition-[scale,background-color] duration-150 ease-out-strong group-hover/handle:scale-x-100 group-hover/handle:bg-ring group-focus-visible/handle:scale-x-100 group-focus-visible/handle:bg-ring group-data-dragging/sidebar:scale-x-100 group-data-dragging/sidebar:bg-ring group-data-collapse/sidebar:bg-destructive! motion-reduce:transition-none"
            />
          </div>
        </aside>
      )}
      <Sheet open={mobile && menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="w-[280px] p-0 sm:max-w-[280px]">
          <SheetHeader className="sr-only">
            <SheetTitle>Menu</SheetTitle>
          </SheetHeader>
          {sidebar}
        </SheetContent>
      </Sheet>
      {activityDocked && <div className="w-[340px] shrink-0 border-r animate-in fade-in-0 slide-in-from-left-1 duration-150 ease-out-strong motion-reduce:animate-none">{activityPanel}</div>}
      <main className="@container flex min-w-0 flex-1 flex-col">
        {library.dataUse && <DataUseNotice change={library.dataUse} covered={covered} />}
        {view === "browser" ? (
          <BrowserView
            ws={ws}
            actions={browserActions}
            surfaceRef={surface}
            picked={browserPicked}
            setPicked={setBrowserPicked}
            narrow={narrow}
            mobile={mobile}
            covered={covered}
            onToggleSidebar={() =>
              mobile ? setMenuOpen(true) : setSidebarState(toggleRail)
            }
            onEditLens={(lens) => setDialog({ lens })}
          />
        ) : (
        <>
        <Toolbar
          view={view}
          lens={activeLens}
          count={total}
          query={query}
          tagIds={tagIds}
          tags={library.tags}
          domainFilter={domainFilter}
          context={context}
          domains={domains}
          ascending={ascending}
          searchRef={search}
          allPicked={allVisibleSelected}
          toggleAllDisabled={list.isPlaceholderData}
          somePicked={filtered.some((l) => pickedSet.has(l.id))}
          onToggleAll={() => (allVisibleSelected ? setPicked([]) : void selectAll())}
          onQuery={setQuery}
          onToggleDomain={toggleDomainFilter}
          onClearDomains={() => {
            setDomainFilter([]);
            setLensFilter(new Set());
            setLensMinLevel(null);
          }}
          onContext={setContext}
          onToggleTag={toggleTagFilter}
          onRemoveTag={toggleTagFilter}
          onClear={clearFilters}
          onToggleSort={() => setAscending(!ascending)}
          onAdd={() => surface.current?.enterLinks()}
          onToggleSidebar={() =>
            mobile ? setMenuOpen(true) : setSidebarState(toggleRail)
          }
        />
        {activeLens && (
          <LensHeader
            lens={activeLens}
            filter={lensFilter}
            minLevel={lensMinLevel}
            scoreSort={lensScoreSort}
            onToggle={(key) =>
              setLensFilter((f) => {
                const next = new Set(f);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })
            }
            onMinLevel={setLensMinLevel}
            onScoreSort={setLensScoreSort}
            onEdit={() => setDialog({ lens: activeLens })}
          />
        )}
        <div ref={listScroll} className={`min-h-0 flex-1 overflow-y-auto ${bulkSurfaceShown ? "pb-24 max-[700px]:pb-32" : ""}`}>
          <PendingLinks urls={pendingNewUrls} />
          {loadError || listError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              <p className="text-sm font-medium">Couldn't load your library</p>
              <p className="text-xs text-muted-foreground">{loadError || listError}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void Promise.all([libraryQuery.refetch(), list.refetch()])}
              >
                Retry
              </Button>
            </div>
          ) : pendingNewUrls.length && !filtered.length ? null : (
            <LinkList
              links={filtered}
              total={total}
              hasMore={hasMore}
              moreError={list.isFetchNextPageError}
              onLoadMore={loadMore}
              loaded={loaded && !list.isPending}
              filtered={isFiltered}
              jobsByLink={jobsByLink}
              lens={activeLens}
              activeId={activeId}
              picked={picked}
              pickedSet={pickedSet}
              setPicked={setPicked}
              onAdd={() => surface.current?.enterLinks()}
              onClearFilters={clearFilters}
              rowActions={rowActions}
              scrollRef={listScroll}
              mobile={mobile}
            />
          )}
        </div>
        </>
        )}
      </main>
      {showInspector && !narrow && (
        <aside
          ref={inspectorAside}
          className={cn(inspectorOver ? "absolute inset-y-0 right-0 z-30 bg-background shadow-lg" : "relative shrink-0", "border-l animate-in fade-in slide-in-from-right-1 duration-150 ease-out-strong group-has-[[data-dragging]]/app:transition-none")}
          style={inspectorOver ? { width: 400 } : {
            width: inspectorWidth,
            // The same cap as maxInspectorWidth, kept live when the window, the sidebar or Activity changes (FAC-568).
            maxWidth: `max(320px, min(60vw, calc(100vw - ${besideList}px - ${LIST_MIN}px)))`,
          }}
        >
          {!inspectorOver && <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize inspector"
            className="absolute inset-y-0 -left-1 z-20 w-1.5 cursor-col-resize hover:bg-brand/40 active:bg-brand/60"
            onDoubleClick={() => {
              setInspectorWidth(DEFAULT_INSPECTOR_WIDTH);
              localStorage.setItem("linklog.inspector", String(DEFAULT_INSPECTOR_WIDTH));
            }}
            onPointerDown={(e) =>
              dragEdge(
                e,
                inspectorAside.current,
                (ev) => clampInspectorWidth(ev.clientX, window.innerWidth, besideList),
                (width) => {
                  setInspectorWidth(width);
                  localStorage.setItem("linklog.inspector", String(width));
                },
              )
            }
          />}
          {inspector}
        </aside>
      )}
      <Sheet
        open={showInspector && narrow}
        onOpenChange={(o) => !o && closeInspector()}
      >
        <SheetContent
          side="right"
          showCloseButton={false}
          onEscapeKeyDown={(event) => {
            if (view !== "browser" && activeLink && event.target instanceof HTMLTextAreaElement) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // A window made wider closes the sheet, not the link: it goes on in the column, with the keyboard.
            if (activeId) return;
            focusLinkOpener(linkOpener.current);
            linkOpener.current = null;
          }}
          onOpenAutoFocus={(event) => {
            if (view === "browser") return;
            event.preventDefault();
            const sheet = event.target as HTMLElement;
            sheet.querySelector<HTMLElement>('textarea, [aria-label="Source"]')?.focus({ preventScroll: true });
          }}
          className="w-full p-0 sm:max-w-[400px]"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{view === "browser" ? activeTab?.title : activeLink?.title}</SheetTitle>
          </SheetHeader>
          {inspector}
        </SheetContent>
      </Sheet>
      {view !== "browser" && (
        <SelectionSurface
          noun="link"
          narrow={narrow}
          mobile={mobile}
          selected={picked.length}
          visibleCount={total}
          allVisibleSelected={allVisibleSelected}
          states={bulkStates}
          ref={surface}
          entry={linkEntry}
          commands={[
            {
              id: "select-all",
              label: `Select all ${total} visible`,
              description: "Then pick an action here",
              icon: ListChecks,
              shortcut: "⌘A",
              keepOpen: true,
              disabled: total ? null : "No links to select",
              onSelect: () => void selectAll(),
            },
          ]}
          picker={(id) => (id === "lens" ? lensPicker : null)}
          results={results}
          onRun={runAction(BULK_ACTIONS, bulkStates, bulkRunners)}
          onSelectAll={() => void selectAll()}
          onClear={() => setPicked([])}
          onSelectFailed={selectFailed}
          onDismissResult={dismissResult}
        />
      )}
      {dialog && typeof dialog === "object" && "lens" in dialog && (
        <LensDialog
          lens={dialog.lens}
          scope={dialog.scope ?? (dialog.lens === "new" ? "library" : dialog.lens.scope)}
          templates={libraryLenses}
          selectedCount={picked.length}
          runBlocked={jevReason}
          onClose={() => setDialog(null)}
          onSave={async (draft: LensDraft) => {
            const { runNow, ...body } = draft;
            const lib =
              dialog.lens === "new"
                ? await api<LibraryPatch>("/lenses", "POST", body)
                : await api<LibraryPatch>(
                    `/lenses/${(dialog.lens as Lens).id}`,
                    "PATCH",
                    body,
                  );
            patchLibrary(lib);
            toast.success(
              dialog.lens === "new" ? "Lens created" : "Lens updated",
            );
            if (dialog.lens === "new" && draft.scope === "browser") {
              // A new browser lens starts on: it covers every tab of this window.
              const created = lib.lenses?.find(
                (l) => l.name.toLowerCase() === draft.name.toLowerCase(),
              );
              if (created) ws.activate(created.id);
            }
            if (runNow && picked.length) {
              const lens = lib.lenses?.find(
                (l) => l.name.toLowerCase() === draft.name.toLowerCase(),
              );
              if (lens) await runBatch("lens", picked, lens.id, true);
            }
          }}
        />
      )}
      {dialog && typeof dialog === "object" && "tag" in dialog && (
        <TagDialog
          tag={dialog.tag}
          onClose={() => setDialog(null)}
        />
      )}
      <AlertDialog open={!!deleteLink} onOpenChange={(o) => !o && setDeleteLink(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this link?</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block truncate">{deleteLink?.title}</span>
              Anything still processing it is cancelled. This can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                if (!deleteLink) return;
                try {
                  const { patch, note } = await deleteOneLink(deleteLink.id);
                  patchLibrary(patch);
                  toast.success("Link deleted", { description: note });
                  if (activeId === deleteLink.id) setActiveId(null);
                } catch (e) {
                  toast.error((e as Error).message);
                }
                setDeleteLink(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={!!deleteTag} onOpenChange={(o) => !o && setDeleteTag(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleteTag?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              It will be removed from{" "}
              {deleteTag ? (counts?.tags[deleteTag.id] ?? 0) : 0}{" "}
              links. Scores are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                if (!deleteTag) return;
                try {
                  await mutate(`/tags/${deleteTag.id}`, "DELETE");
                  toast.success("Tag deleted");
                } catch (e) {
                  toast.error((e as Error).message);
                }
                setDeleteTag(null);
              }}
            >
              Delete tag
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={!!deleteLens} onOpenChange={(o) => !o && setDeleteLens(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleteLens?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Its{" "}
              {deleteLens ? (counts?.lenses[deleteLens.id]?.total ?? 0) : 0}{" "}
              results are removed too.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                if (!deleteLens) return;
                try {
                  patchLibrary(
                    await api<LibraryPatch>(`/lenses/${deleteLens.id}`, "DELETE"),
                  );
                  if (typeof view === "object" && view.id === deleteLens.id)
                    setView("all");
                  toast.success("Lens deleted");
                } catch (e) {
                  toast.error((e as Error).message);
                }
                setDeleteLens(null);
              }}
            >
              Delete lens
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={confirmNoContent} onOpenChange={setConfirmNoContent}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {noContent.length} of {picked.length} {picked.length === 1 ? "link has" : "links have"} no content yet
            </AlertDialogTitle>
            <AlertDialogDescription>
              Auto-tag reads the page content. Extract it first and those links are auto-tagged as soon as it's ready
              {noContent.length < picked.length ? ", or auto-tag only the links that already have content." : "."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            {noContent.length < picked.length && (
              <AlertDialogAction variant="outline" onClick={() => proceedAutoTag(false)}>
                Auto-tag {picked.length - noContent.length} with content
              </AlertDialogAction>
            )}
            <AlertDialogAction onClick={() => proceedAutoTag(true)}>Extract, then auto-tag</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={confirmAutoTag}
        onOpenChange={(o) => {
          setConfirmAutoTag(o);
          if (!o) setExtractFirst(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Auto-tag replaces existing tags</AlertDialogTitle>
            <AlertDialogDescription>
              {manualTagged} {manualTagged === 1 ? "link has" : "links have"} manually added
              tags. Auto-tagging replaces all tags on each link with the AI
              result.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void doAutoTag()}>
              Auto-tag {picked.length} {picked.length === 1 ? "link" : "links"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={!!confirmExtract}
        onOpenChange={(o) => !o && setConfirmExtract(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Extract context for {confirmExtract?.length}{" "}
              {confirmExtract?.length === 1 ? "link" : "links"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {(() => {
                const links = (confirmExtract ?? []).map(rowOf);
                const withContent = links.filter(link => link?.content_key).length;
                return withContent
                  ? `${withContent} of ${links.length} already have context. Extracting again can replace it.`
                  : "Linklog reads each page and saves its text as context.";
              })()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => confirmExtract && void doExtract(confirmExtract)}
            >
              Extract
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {plural(confirmDelete?.length ?? 0, "link")}?</AlertDialogTitle>
            <AlertDialogDescription>
              Their extracted content, previews, tag assignments and lens results are deleted with them. Your tags and
              lenses stay. Anything still processing them is cancelled. This can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => confirmDelete && void doDelete(confirmDelete)}>
              Delete {plural(confirmDelete?.length ?? 0, "link")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Sheet open={activityOpen && narrow} onOpenChange={(open) => !open && closeActivity()}>
        <SheetContent
          side="left"
          showCloseButton={false}
          aria-describedby={undefined}
          className="w-full gap-0 p-0 sm:max-w-[420px]"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.target as HTMLElement).querySelector<HTMLElement>("[data-autofocus]")?.focus();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            focusInSidebar("[data-activity]");
          }}
        >
          <SheetTitle className="sr-only">Activity</SheetTitle>
          {activityPanel}
        </SheetContent>
      </Sheet>
      {dragging && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed p-10 text-center">
            <Link2 className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium">{view === "browser" ? "Drop to open as tabs" : "Drop to save"}</p>
          </div>
        </div>
      )}
      <BrowserDialogs ws={ws} controller={browserController} />
      <Toaster position="bottom-right" />
    </div>
    </TooltipProvider>
  );
}
