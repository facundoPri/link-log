import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  CircleAlert,
  ExternalLink,
  Globe,
  ListChecks,
  Lock,
  Moon,
  PanelLeft,
  Search,
  Unplug,
  X,
} from "lucide-react";
import {
  matchesAllLensFilters,
  type BrowserTab,
  type LensFilter,
} from "@linklog/browser-protocol";
import type { Lens, Library } from "../../types";
import { RefreshingSign } from "./RefreshingSign";
import { tabDomain, type BrowserWorkspace } from "../../browser/useBrowserWorkspace";
import { useSavedLookup } from "../../browser/saved";
import { showsRefreshing } from "../../browser/refresh";
import type { useBrowserActions } from "../../browser/useBrowserActions";
import { settingsPath } from "../../lib/settings-route";
import { cn } from "../../lib/utils";
import { navigate } from "../../navigation";
import { usePaintSelection } from "../../lib/usePaintSelection";
import { GROUP_STYLE, groupTitle } from "./groups";
import { Banner, Connect, UpdateBanner } from "./BrowserConnect";
import { DomainChip, DomainFilter } from "../DomainFilter";
import { TabRow } from "./TabRow";
import { LensFilterBar } from "./LensFilterBar";
import { LoadContentBanner } from "./LoadContentBanner";
import { isSleepingWait } from "./BrowserLensStatus";
import { CONTENT_FILTER_IDS, CONTENT_FILTERS, LOAD_IN_PROGRESS, type ContentFilter } from "../../browser/sleeping";
import { SelectionSurface, type LinkEntry, type Picker, type SurfaceHandle } from "../SelectionSurface";
import { actionStates, runAction } from "../../bulkActions";
import { TAB_ACTIONS, type TabRunners } from "../../browser/tabActions";
import { openLimitReason, openUnavailable } from "../../browser/openLinks";
import { plural } from "../../lib/format";
import type { MoveTarget } from "@linklog/browser-protocol";
import { isInput } from "../../lib/overlay";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type Actions = ReturnType<typeof useBrowserActions>["actions"];


const CONTENT_FILTER_ICON: Record<ContentFilter, ReactNode> = {
  sleeping: <Moon className="size-3.5" />,
  failed: <CircleAlert className="size-3.5" />,
};
export function BrowserView({
  ws,
  actions,
  picked,
  setPicked,
  narrow,
  mobile,
  covered,
  onToggleSidebar,
  onEditLens,
  surfaceRef,
}: {
  ws: BrowserWorkspace;
  actions: Actions;
  picked: string[];
  setPicked: (fn: (ids: string[]) => string[]) => void;
  narrow: boolean;
  mobile: boolean;
  /** Settings is open over the view: its keys are not for the tabs. */
  covered: boolean;
  onToggleSidebar: () => void;
  onEditLens: (lens: Lens) => void;
  surfaceRef: RefObject<SurfaceHandle | null>;
}) {
  const { browser, runner, tabs, groups, activeLenses } = ws;
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<Record<string, LensFilter>>({});
  const [sortLensId, setSortLensId] = useState<string | null>(null);
  const [contentFilter, setContentFilter] = useState<ContentFilter | null>(null);
  const toggleContentFilter = (f: ContentFilter) => setContentFilter((v) => (v === f ? null : f));
  const search = useRef<HTMLInputElement>(null);

  // Filters of lenses that were turned off disappear with them.
  useEffect(() => {
    setFilters((f) => Object.fromEntries(Object.entries(f).filter(([id]) => ws.activeIds.includes(id))));
    setSortLensId((id) => (id && !ws.activeIds.includes(id) ? null : id));
  }, [ws.activeIds]);

  // A new window scope (Linklog moved) or closed tabs invalidate the selection.
  useEffect(() => {
    setPicked((ids) => {
      const next = ids.filter((id) => tabs.some((t) => t.tabInstanceId === id));
      return next.length === ids.length ? ids : next;
    });
  }, [tabs, setPicked]);

  const savedOf = useSavedLookup(ws.tabs);
  const domains = useMemo(() => {
    const map = new Map<string, { name: string; count: number; favicon: string | null }>();
    for (const t of tabs) {
      const name = tabDomain(t);
      if (!name) continue;
      const d = map.get(name);
      if (d) {
        d.count++;
        d.favicon ??= t.favIconUrl;
      } else map.set(name, { name, count: 1, favicon: t.favIconUrl });
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [tabs]);

  const visible = useMemo(() => {
    const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    const groupsById = new Map(groups.map((g) => [g.groupId, g]));
    const list = tabs.filter((t) => {
      if (contentFilter && !CONTENT_FILTERS[contentFilter].match(t)) return false;
      if (ws.groupFilter.length && !ws.groupFilter.includes(t.groupId ?? "none")) return false;
      if (ws.domainFilter.length && !ws.domainFilter.includes(tabDomain(t))) return false;
      const answers = (lensId: string) => {
        const r = runner.results[t.tabInstanceId]?.[lensId];
        return r?.state === "done" ? r.answer : null;
      };
      if (!matchesAllLensFilters(activeLenses, answers, Object.values(filters))) return false;
      const hay = [t.title, t.url, ws.previews[t.tabInstanceId]?.description ?? "", t.groupId !== null ? groupsById.get(t.groupId)?.title ?? "" : ""].join(" ").toLocaleLowerCase();
      return words.every((w) => hay.includes(w));
    });
    if (sortLensId)
      list.sort((a, b) => {
        const score = (t: BrowserTab) => {
          const ans = runner.results[t.tabInstanceId]?.[sortLensId]?.answer;
          return ans?.type === "score" ? ans.score : -1;
        };
        return score(b) - score(a) || a.index - b.index;
      });
    return list;
  }, [tabs, groups, query, contentFilter, ws.groupFilter, ws.domainFilter, ws.previews, filters, activeLenses, runner.results, sortLensId]);
  // What the banner counts and Load content loads: this view, scope and filters included.
  const sleepingInView = useMemo(
    () => visible.filter((t) => t.content === "sleeping" && !t.capturedAt && !(t.load && LOAD_IN_PROGRESS.includes(t.load.state))),
    [visible],
  );
  const contentCounts = useMemo(
    () => Object.fromEntries(CONTENT_FILTER_IDS.map((f) => [f, tabs.filter(CONTENT_FILTERS[f].match).length])) as Record<ContentFilter, number>,
    [tabs],
  );

  const pickedTabs = tabs.filter((t) => picked.includes(t.tabInstanceId));
  const allPicked = visible.length > 0 && visible.every((t) => picked.includes(t.tabInstanceId));
  const somePicked = visible.some((t) => picked.includes(t.tabInstanceId));
  const pickMany = (ids: string[], checked: boolean) =>
    setPicked((cur) => (checked ? [...new Set([...cur, ...ids])] : cur.filter((id) => !ids.includes(id))));
  const selectAllVisible = () => pickMany(visible.map((t) => t.tabInstanceId), true);
  const visibleIds = useMemo(() => visible.map((t) => t.tabInstanceId), [visible]);
  const paint = usePaintSelection({ picked, setPicked, count: pickedTabs.length, noun: "tab", order: visibleIds });

  // The same surfaces as Library, reading the tab registry.
  const tabStates = actionStates(TAB_ACTIONS, pickedTabs, {
    busy: actions.busy,
    jevReason: ws.jevReason,
    destinations: ws.destinations.length,
  });
  const tabRunners: TabRunners = {
    save: (ts) => void actions.save(ts),
    move: (ts, key) => {
      const d = ws.destinations.find((x) => x.key === key);
      if (d) void actions.move(ts, d);
    },
    autogroup: actions.autogroup,
    ungroup: (ts) => void actions.ungroup(ts),
    load: (ts) => actions.loadContent(ts),
    sleep: (ts) => void actions.sleep(ts),
    copy: (ts, withTitles) => void actions.copyMany(ts, withTitles),
    close: actions.requestClose,
  };
  const groupPicker: Picker = {
    placeholder: "Move to group…",
    empty: ws.destinations.length ? "No groups match" : "No groups yet",
    choices: ws.destinations.map((d) =>
      d.kind === "group"
        ? {
            id: d.key,
            label: groupTitle(d.group.title),
            icon: <span className="size-2 shrink-0 rounded-full" style={{ background: GROUP_STYLE[d.group.color].dot }} />,
          }
        : {
            id: d.key,
            label: d.pinned.name,
            description: "Pinned · creates it in this window",
            icon: <span className="size-2 shrink-0 rounded-full" style={{ boxShadow: `inset 0 0 0 1.5px ${GROUP_STYLE[d.pinned.color].dot}` }} />,
          },
    ),
    newLabel: "New group…",
    onNew: () => actions.newGroup(pickedTabs),
  };
  const openReason = openUnavailable(browser);
  const canGroup = !!browser.hello?.capabilities.includes("open-group");
  const linkEntry: LinkEntry = {
    command: { label: "Open links…", description: "Open tabs in this window, optionally in a group", icon: ExternalLink, disabled: openReason },
    submitLabel: (n) => `Open ${plural(n, "tab")}`,
    note: "Opens them as background tabs in this Chrome window. Nothing is saved to your Library.",
    problem: (urls, [pick]) =>
      openReason ??
      openLimitReason(urls.length) ??
      (pick && !pick.created && !ws.destinations.some((d) => d.key === pick.id) ? "That group is gone. Pick another one." : null),
    choice:
      canGroup && !openReason
        ? {
            heading: "Group",
            multiple: false,
            placeholder: "Put them in a group (optional)…",
            choices: groupPicker.choices,
            newLabel: (name) => `New group “${name}”`,
          }
        : null,
    hint: openReason ? null : canGroup ? "Only tabs opened now join the group; pages already open stay where they are." : "Update the Linklog extension to open links into a group.",
    onSubmit: (urls, [pick]) => {
      const destination = pick && !pick.created ? ws.destinations.find((d) => d.key === pick.id) : undefined;
      const target: MoveTarget | null = pick?.created
        ? { kind: "new", title: pick.label, color: "blue", description: "" }
        : destination
          ? actions.moveTarget(destination)
          : null;
      void actions.openUrls(urls, target, pick?.label ?? null);
    },
  };

  // One listener for the view's lifetime; it reads the latest state through a ref.
  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onKey.current = (e: KeyboardEvent) => {
    if (covered) return;
    const typing = isInput(e.target);
    if (e.key === "/" && !typing) {
      e.preventDefault();
      search.current?.focus();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a" && !typing) {
      e.preventDefault();
      selectAllVisible();
    } else if (e.key === "Escape" && !typing && !e.defaultPrevented && !document.querySelector("[role=dialog],[role=menu],[role=alertdialog]")) {
      // The Escape that closes an overlay arrives default-prevented, and must keep the selection. The overlay may be gone
      // from the page by now (the palette closes without an animation), so looking for one is not enough.
      if (ws.activeTabId) ws.setActiveTabId(null);
      else setPicked(() => []);
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && ws.activeTabId && !typing) {
      const i = visible.findIndex((t) => t.tabInstanceId === ws.activeTabId);
      const next = visible[i + (e.key === "ArrowDown" ? 1 : -1)];
      if (next) {
        e.preventDefault();
        ws.setActiveTabId(next.tabInstanceId);
        document.querySelector(`[data-tab-id="${next.tabId}"]`)?.scrollIntoView({ block: "nearest" });
      }
    }
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const snapshot = browser.snapshot;
  const filtered = !!(query || contentFilter || ws.groupFilter.length || ws.domainFilter.length || Object.values(filters).some((f) => f.keys.length || f.minLevel !== null));

  const chips = (
    <>
            {ws.groupFilter.map((g) => {
              const group = groups.find((x) => x.groupId === g);
              return (
                <span
                  key={String(g)}
                  className="inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-2xs font-medium"
                  style={group ? { background: GROUP_STYLE[group.color].bg, color: GROUP_STYLE[group.color].fg } : undefined}
                >
                  {group ? groupTitle(group.title) : "Ungrouped"}
                  <button aria-label="Remove group filter" onClick={() => ws.toggleGroupFilter(g)}>
                    <X className="size-3" />
                  </button>
                </span>
              );
            })}
            {contentFilter && (
              <span className="inline-flex h-5 items-center gap-1 rounded-md bg-muted px-1.5 text-2xs font-medium">
                {CONTENT_FILTER_ICON[contentFilter]}
                {CONTENT_FILTERS[contentFilter].chip} · {contentCounts[contentFilter]}
                <button aria-label={`Remove ${CONTENT_FILTERS[contentFilter].chip.toLowerCase()} filter`} onClick={() => setContentFilter(null)}>
                  <X className="size-3" />
                </button>
              </span>
            )}
            {ws.domainFilter.map((name) => (
              <DomainChip
                key={name}
                domain={domains.find((x) => x.name === name) ?? { name, favicon: null }}
                onRemove={() => ws.toggleDomain(name)}
              />
            ))}
            {filtered && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setContentFilter(null);
                  ws.setGroupFilter([]);
                  ws.setDomainFilter([]);
                  setFilters({});
                }}
              >
                Clear
              </Button>
            )}
              </>
  );
  return (
    <>
      <div className="shrink-0">
        <div className="flex h-12 items-center gap-2 border-b px-4">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Toggle sidebar" onClick={onToggleSidebar}>
                <PanelLeft className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              Toggle sidebar <Kbd className="ml-1">⌘\</Kbd>
            </TooltipContent>
          </Tooltip>
          {visible.length > 0 && (
            <Checkbox
              aria-label={allPicked ? "Deselect all" : `Select all ${visible.length} tabs`}
              checked={allPicked ? true : somePicked ? "indeterminate" : false}
              onCheckedChange={() => pickMany(visible.map((t) => t.tabInstanceId), !allPicked)}
            />
          )}
          <h1 className="sr-only flex shrink-0 items-center gap-1.5 text-sm font-medium @min-[34rem]:not-sr-only">
            {/* Name and count stay together; they hide together when the toolbar is too narrow for both. */}
            <span className="max-w-[max(6rem,calc(100cqw-26rem))] truncate">Browser</span>
            <span className="shrink-0 font-normal tabular text-muted-foreground">
              · {filtered ? `${visible.length} of ${tabs.length}` : tabs.length} {tabs.length === 1 ? "tab" : "tabs"}
            </span>
          </h1>
          {showsRefreshing(browser.refreshing, snapshot) && <RefreshingSign />}
          <div className="hidden min-w-0 items-center gap-1.5 overflow-hidden @min-[56rem]:flex">
            {chips}
          </div>
          <div className="ml-auto flex min-w-0 items-center gap-2">
            {CONTENT_FILTER_IDS.filter((f) => contentCounts[f] > 0 || contentFilter === f).map((f) => (
              <Tooltip key={f}>
                <TooltipTrigger asChild>
                  <Button
                    variant={contentFilter === f ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={contentFilter === f}
                    className={contentFilter === f ? "px-2" : "px-2 @max-[22.5rem]:hidden"}
                    aria-label={CONTENT_FILTERS[f].toggle(contentCounts[f])}
                    onClick={() => toggleContentFilter(f)}
                  >
                    {CONTENT_FILTER_ICON[f]}
                    <span className="tabular">{contentCounts[f]}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{CONTENT_FILTERS[f].tooltip}</TooltipContent>
              </Tooltip>
            ))}
            <div className="@container/search relative w-32 min-w-16 shrink @2xl:w-56">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={search}
                aria-label="Search tabs"
                placeholder="Search tabs"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 w-full pl-8 pr-7"
              />
              {query ? (
                <button aria-label="Clear search" className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" onClick={() => setQuery("")}>
                  <X className="size-3.5" />
                </button>
              ) : (
                <Kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 @min-[9rem]/search:sm:inline-flex">/</Kbd>
              )}
            </div>
            <DomainFilter
              domains={domains}
              selected={ws.domainFilter}
              onToggle={ws.toggleDomain}
              onClear={() => ws.setDomainFilter([])}
            />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button size="sm" aria-label="Open links" onClick={() => surfaceRef.current?.enterLinks()}>
                  <ExternalLink className="size-3.5" />
                  <span className="hidden @2xl:inline">Open links</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>Open tabs in this window, optionally in a group. Also in ⌘K.</TooltipContent>
            </Tooltip>
          </div>
        </div>
        {filtered && (
          <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-2 @min-[56rem]:hidden">{chips}</div>
        )}
        {snapshot && browser.connection !== "connected" && (
          <Banner icon={<Unplug className="size-3.5" />}>
            Reconnecting to the extension… showing the last tabs it reported.
          </Banner>
        )}
        {browser.update && <UpdateBanner update={browser.update} />}
        {snapshot && browser.hello && !browser.hello.contentAccess && (
          <Banner
            icon={<Lock className="size-3.5" />}
            action={
              <Button size="sm" variant="outline" className="h-7" onClick={() => void browser.request("openPermissions", {}).catch(() => {})}>
                Allow access
              </Button>
            }
          >
            Allow access to see previews and content of your open tabs, and let lenses read them. Previews (description and image) are read locally for every tab Linklog may access, and their images load from each site's servers. Page text is sent to your library only when a lens evaluates a tab.
          </Banner>
        )}
        {(runner.offline || (browser.backendError && browser.catalog)) && (
          <Banner icon={<CircleAlert className="size-3.5" />}>
            The local API is unavailable. Stored answers stay; new evaluations wait until it's back.
          </Banner>
        )}
        {runner.notice && (
          <Banner
            icon={<CircleAlert className="size-3.5" />}
            action={
              runner.notice.usage ? (
                <Button size="sm" variant="outline" className="h-7" onClick={() => { runner.dismissNotice(); navigate(settingsPath("usage")); }}>
                  See usage
                </Button>
              ) : (
                <Button size="sm" variant="ghost" className="h-7" onClick={() => location.reload()}>
                  Reload
                </Button>
              )
            }
          >
            {runner.notice.text}
          </Banner>
        )}
        {snapshot && (
          <LoadContentBanner
            sleeping={sleepingInView}
            run={snapshot.loadRun}
            contentFilter={contentFilter}
            onLoad={() => actions.loadContent(sleepingInView)}
            onControl={actions.loadControl}
            onToggleFilter={toggleContentFilter}
          />
        )}
        {snapshot && activeLenses.length > 0 && (
          <LensFilterBar
            lenses={activeLenses}
            tabs={tabs}
            results={runner.results}
            filters={filters}
            sortLensId={sortLensId}
            onFilter={(f) => setFilters((cur) => ({ ...cur, [f.lensId]: f }))}
            onSort={setSortLensId}
            onRetryFailed={(lens) =>
              actions.reevaluate(
                lens,
                // Same set the button counts: failed and expired (unreadable tabs have "Use title").
                tabs.filter((t) => ["failed", "expired"].includes(runner.results[t.tabInstanceId]?.[lens.id]?.state ?? "")),
              )
            }
            onLoadSleeping={(lens) => actions.loadContent(tabs.filter((t) => isSleepingWait(t, runner.results[t.tabInstanceId]?.[lens.id])))}
            onReevaluate={(lens) => actions.reevaluate(lens)}
            onClean={actions.requestClean}
            onEdit={onEditLens}
            onDeactivate={(lens) => ws.deactivate([lens.id])}
            jevReason={ws.jevReason}
          />
        )}
      </div>
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto", picked.length && "pb-24 max-[700px]:pb-32")}>
        {!snapshot ? (
          <Connect ws={ws} />
        ) : !visible.length ? (
          <div className="flex flex-1 items-center justify-center p-8">
            <div className="flex max-w-sm flex-col items-center gap-2 text-center">
              <div className="flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                {filtered ? <Search className="size-5" /> : <Globe className="size-5" />}
              </div>
              <h2 className="text-sm font-medium">{filtered ? "No tabs match" : "No other tabs in this window"}</h2>
              <p className="text-[13px] text-muted-foreground">
                {filtered
                  ? "Filters only change what you see; active lenses still cover every tab."
                  : "Open pages in this window and they appear here. Linklog's own tabs are not listed."}
              </p>
            </div>
          </div>
        ) : (
          <div ref={paint.listRef} className="divide-y" role="list">
            {visible.map((tab) => (
              <TabRow
                key={tab.tabInstanceId}
                tab={tab}
                group={groups.find((g) => g.groupId === tab.groupId)}
                saved={savedOf(tab)}
                preview={ws.previews[tab.tabInstanceId]}
                domain={tabDomain(tab)}
                active={ws.activeTabId === tab.tabInstanceId}
                onActivate={() => ws.setActiveTabId(tab.tabInstanceId)}
                onDomainFilter={ws.toggleDomain}
                lenses={activeLenses}
                records={runner.results[tab.tabInstanceId]}
                picked={picked.includes(tab.tabInstanceId)}
                stale={browser.connection !== "connected"}
                onPicked={(checked, shift) => paint.toggle(tab.tabInstanceId, checked, shift)}
                onFocus={() => actions.focus(tab)}
                onToggleGroup={ws.toggleGroupFilter}
                onRetry={(lens) => actions.reevaluate(lens, [tab])}
                onMetadata={(lens) => actions.evaluateMetadata(lens, tab)}
                onSave={() => void actions.save([tab])}
                onClose={() => actions.requestClose([tab])}
                onMove={() => actions.chooseMove([tab])}
                onUngroup={() => void actions.ungroup([tab])}
                onCopy={() => actions.copy(tab)}
                onLoad={() => actions.loadContent([tab])}
                onSleep={() => void actions.sleep([tab])}
                jevReason={ws.jevReason}
              />
            ))}
          </div>
        )}
        <p role="status" className="sr-only">{paint.live}</p>
      </div>
      <SelectionSurface
        noun="tab"
        narrow={narrow}
        mobile={mobile}
        selected={pickedTabs.length}
        visibleCount={visible.length}
        allVisibleSelected={allPicked}
        states={tabStates}
        ref={surfaceRef}
        entry={linkEntry}
        commands={[
          {
            id: "select-all",
            label: `Select all ${visible.length} visible`,
            description: "Then pick an action here",
            icon: ListChecks,
            shortcut: "⌘A",
            keepOpen: true,
            disabled: visible.length ? null : "No tabs to select",
            onSelect: selectAllVisible,
          },
        ]}
        picker={(id) => (id === "group" ? groupPicker : null)}
        onRun={runAction(TAB_ACTIONS, tabStates, tabRunners)}
        onSelectAll={selectAllVisible}
        onClear={() => setPicked(() => [])}
      />
    </>
  );
}
