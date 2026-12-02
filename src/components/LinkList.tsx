import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useVirtualizer, type Range } from "@tanstack/react-virtual";
import { Link2, Search } from "lucide-react";
import type { Lens, Link } from "../types";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { LinkRow, type LinkJob, type RowActions } from "./LinkRow";
import { usePaintSelection } from "../lib/usePaintSelection";
import { keepMounted } from "../lib/keepMounted";
import { cn } from "../lib/utils";

const estimateSize = () => 76;
const rowOf = (el: EventTarget | null) => (el instanceof Element ? (el.closest<HTMLElement>("[data-pick-id]")?.dataset.pickId ?? null) : null);

/** Rows from the end of the loaded ones at which the next page is asked for. */
const LOAD_AHEAD = 10;

export function LinkList({
  links,
  total,
  hasMore,
  moreError,
  onLoadMore,
  loaded,
  filtered,
  jobsByLink,
  lens,
  activeId,
  picked,
  pickedSet,
  setPicked,
  onAdd,
  onClearFilters,
  rowActions,
  scrollRef,
  mobile,
}: {
  /** The loaded rows, in order. */
  links: Link[];
  /** Every match, loaded or not. */
  total: number;
  /** More pages follow the loaded rows: a quiet loading row closes the list, and nearing it reads the next page. */
  hasMore: boolean;
  /** Reading the next page failed: the closing row offers to try again. */
  moreError: boolean;
  onLoadMore: () => void;
  loaded: boolean;
  filtered: boolean;
  jobsByLink: Map<string, LinkJob>;
  lens?: Lens | null;
  activeId: string | null;
  picked: string[];
  pickedSet: ReadonlySet<string>;
  setPicked: (fn: (ids: string[]) => string[]) => void;
  onAdd: () => void;
  onClearFilters: () => void;
  /** Must keep its identity between renders, or every row renders again. */
  rowActions: Omit<RowActions, "onPicked">;
  /** The element that scrolls the list. Content above the list inside it (saves in flight) is allowed. */
  scrollRef: RefObject<HTMLDivElement | null>;
  mobile: boolean;
}) {
  const order = useMemo(() => links.map((l) => l.id), [links]);
  const indexOf = useMemo(() => new Map(order.map((id, i) => [id, i])), [order]);
  const listEl = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [touch] = useState(() => matchMedia("(pointer: coarse)").matches);

  // The row that holds focus and the row open in the inspector stay drawn wherever the list scrolls.
  const activeIndex = activeId === null ? undefined : indexOf.get(activeId);
  const focusedIndex = focusedId === null ? undefined : indexOf.get(focusedId);
  const rangeExtractor = useCallback((range: Range) => keepMounted(range, activeIndex, focusedIndex), [activeIndex, focusedIndex]);
  const getItemKey = useCallback((i: number) => links[i]?.id ?? "more", [links]);
  const virtualizer = useVirtualizer({
    count: links.length + (hasMore ? 1 : 0),
    getScrollElement: () => scrollRef.current,
    estimateSize,
    overscan: mobile ? 5 : 8,
    scrollMargin,
    getItemKey,
    rangeExtractor,
  });
  // A touch scroll keeps its momentum only if nothing writes scrollTop under it, so rows measured mid-scroll don't
  // shift the offset until the finger and the fling are done.
  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = touch
      ? (item, _delta, v) => !v.isScrolling && item.start < (v.scrollOffset ?? 0)
      : undefined;
  }, [virtualizer, touch]);

  const reveal = useCallback(
    (id: string) => {
      const i = indexOf.get(id);
      if (i !== undefined) virtualizer.scrollToIndex(i, { align: "auto" });
    },
    [indexOf, virtualizer],
  );
  const paint = usePaintSelection({ picked, setPicked, count: picked.length, noun: "link", order, reveal });
  const actions = useMemo<RowActions>(() => ({ ...rowActions, onPicked: paint.toggle }), [rowActions, paint.toggle]);
  const listRef = useCallback(
    (el: HTMLDivElement | null) => {
      paint.listRef(el);
      listEl.current = el;
    },
    [paint.listRef],
  );

  // Saves in flight render above the list, inside the same scroller.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const list = listEl.current;
    if (!list || !scroller) return;
    const margin = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    setScrollMargin((m) => (Math.abs(m - margin) < 1 ? m : margin));
  });

  // Opening a row, moving through rows with the inspector's arrow keys, or narrowing the list keeps the open row on screen.
  const revealActive = useEffectEvent(() => {
    if (activeId) reveal(activeId);
  });
  useEffect(() => revealActive(), [activeId]);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let width = scroller.clientWidth;
    const observer = new ResizeObserver(() => {
      if (scroller.clientWidth === width) return;
      width = scroller.clientWidth;
      revealActive();
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollRef]);

  // Drawing a row within LOAD_AHEAD of the loaded end reads the next page, so it is there before the user gets to it.
  const lastDrawn = virtualizer.getVirtualItems().at(-1)?.index ?? -1;
  const nearEnd = hasMore && !moreError && lastDrawn >= links.length - LOAD_AHEAD;
  useEffect(() => {
    if (nearEnd) onLoadMore();
  }, [nearEnd, links.length, onLoadMore]);

  if (!loaded) {
    return (
      <div className="divide-y">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="flex items-start gap-3 px-4 py-3">
            <Skeleton className="mt-1 size-4" />
            <Skeleton className="h-12 w-[72px] rounded-md" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-1/2" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (!links.length) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="flex max-w-sm flex-col items-center gap-2 text-center">
          <div className="flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            {filtered ? (
              <Search className="size-5" />
            ) : (
              <Link2 className="size-5" />
            )}
          </div>
          <h2 className="text-sm font-medium">
            {lens ? `No results for ${lens.name}` : filtered ? "No links match" : "Save your first link"}
          </h2>
          <p className="text-[13px] text-muted-foreground">
            {lens
              ? `No links analyzed with this lens yet — select links and choose Lens → ${lens.name}.`
              : filtered
                ? "Try a different title, domain or tag."
                : "Paste a URL anywhere on this page or drag one from another tab, then add tags if you like."}
          </p>
          {lens ? null : filtered ? (
            <Button variant="ghost" size="sm" onClick={onClearFilters}>
              Clear filters
            </Button>
          ) : (
            <Button size="sm" onClick={onAdd}>
              Add link
            </Button>
          )}
        </div>
      </div>
    );
  }
  return (
    <>
    <div
      ref={listRef}
      role="list"
      className="relative"
      style={{ height: virtualizer.getTotalSize() }}
      onFocus={(e) => setFocusedId(rowOf(e.target))}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusedId(null);
      }}
    >
      {virtualizer.getVirtualItems().map((item) => {
        const link = links[item.index];
        if (!link)
          return (
            <div
              key={item.key}
              ref={virtualizer.measureElement}
              role="none"
              data-index={item.index}
              className="absolute inset-x-0 top-0 border-t"
              style={{ transform: `translateY(${item.start - virtualizer.options.scrollMargin}px)` }}
            >
              <MoreRow error={moreError} onRetry={onLoadMore} />
            </div>
          );
        return (
          <div
            key={item.key}
            ref={virtualizer.measureElement}
            role="listitem"
            aria-setsize={Math.max(total, links.length)}
            aria-posinset={item.index + 1}
            data-index={item.index}
            className={cn("absolute inset-x-0 top-0", item.index > 0 && "border-t")}
            style={{ transform: `translateY(${item.start - virtualizer.options.scrollMargin}px)` }}
          >
            <LinkRow
              link={link}
              job={jobsByLink.get(link.id)}
              lens={lens}
              active={activeId === link.id}
              picked={pickedSet.has(link.id)}
              actions={actions}
            />
          </div>
        );
      })}
    </div>
    <p role="status" className="sr-only">{paint.live}</p>
    </>
  );
}

/** The list's last row while more pages follow: a quiet placeholder the size of a row, or a retry when reading failed. */
function MoreRow({ error, onRetry }: { error: boolean; onRetry: () => void }) {
  return (
    <div role="status" className="flex min-h-[76px] items-center gap-3 px-4 py-3 text-[13px] text-muted-foreground">
      {error ? (
        <>
          <span>Couldn't load more links.</span>
          <Button variant="ghost" size="sm" onClick={onRetry}>
            Try again
          </Button>
        </>
      ) : (
        <>
          <Skeleton className="size-4" />
          <Skeleton className="h-12 w-[72px] rounded-md" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/2" />
          </div>
          <span className="sr-only">Loading more links…</span>
        </>
      )}
    </div>
  );
}
