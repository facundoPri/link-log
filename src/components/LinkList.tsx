import { useMemo } from "react";
import { Link2, Search } from "lucide-react";
import type { Lens, Link } from "../types";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { LinkRow, type LinkJob, type RowActions } from "./LinkRow";
import { usePaintSelection } from "../lib/usePaintSelection";

export function LinkList({
  links,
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
}: {
  links: Link[];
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
}) {
  const paint = usePaintSelection({ picked, setPicked, count: picked.length, noun: "link" });
  const actions = useMemo<RowActions>(() => ({ ...rowActions, onPicked: paint.toggle }), [rowActions, paint.toggle]);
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
    <div ref={paint.listRef} className="divide-y" role="list">
      {links.map((link) => (
        <LinkRow
          key={link.id}
          link={link}
          job={jobsByLink.get(link.id)}
          lens={lens}
          active={activeId === link.id}
          picked={pickedSet.has(link.id)}
          actions={actions}
        />
      ))}
    </div>
    <p role="status" className="sr-only">{paint.live}</p>
    </>
  );
}
