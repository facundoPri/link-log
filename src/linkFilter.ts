import { lensBucket, lensSelectedKeys } from "@linklog/browser-protocol";
import type { Lens, Link } from "./types";
import type { View } from "./components/Sidebar";
import type { ContextFilter } from "./components/Toolbar";
import { needsAttention } from "./attention";

/** What the library list is filtered and sorted by. */
export type LinkFilters = {
  query: string;
  domainFilter: readonly string[];
  context: ContextFilter;
  view: View;
  tagIds: readonly string[];
  ascending: boolean;
  activeLens: Lens | null;
  lensFilter: ReadonlySet<string>;
  lensMinLevel: number | null;
  lensScoreSort: boolean;
};

/**
 * The links the list shows, in its order. The server's paged list (`GET /api/links`) answers the same links in the
 * same order; tests/paged-links.test.ts compares the two.
 */
export function filterLinks(
  links: readonly Link[],
  { query, domainFilter, context, view, tagIds, ascending, activeLens, lensFilter, lensMinLevel, lensScoreSort }: LinkFilters,
): Link[] {
  const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const resultOf = (l: Link) =>
    activeLens
      ? l.lens_results.find((r) => r.lens_id === activeLens.id)
      : undefined;
  return links
    .filter(
      (l) =>
        (!domainFilter.length || domainFilter.includes(l.domain)) &&
        (context === "any" ||
          (context === "with" ? !!l.content_key : !l.content_key)) &&
        (view !== "untagged" || !l.tags.length) &&
        (view !== "attention" || needsAttention(l)) &&
        (!activeLens ||
          (() => {
            const r = resultOf(l);
            if (!r) return false;
            const a = r.answer;
            if (activeLens.type === "noul")
              return (
                !lensFilter.size ||
                lensFilter.has(lensBucket(activeLens, r))
              );
            if (activeLens.type === "choice")
              return (
                !lensFilter.size ||
                (a.type === "choice" && lensFilter.has(a.choice))
              );
            if (activeLens.type === "multi") {
              if (!lensFilter.size) return true;
              const keys = lensSelectedKeys(activeLens, r);
              return (
                (lensFilter.has("none") && !keys.length) ||
                keys.some((k) => lensFilter.has(k))
              );
            }
            if (activeLens.type === "score" && lensMinLevel !== null)
              return a.type === "score" && a.score >= lensMinLevel;
            return true;
          })()) &&
        tagIds.every((id) => l.tags.some((t) => t.id === id)) &&
        words.every((word) =>
          [l.title, l.description, l.domain, l.url, l.original_url, ...l.tags.map((t) => t.name)]
            .join(" ")
            .toLocaleLowerCase()
            .includes(word),
        ),
    )
    .sort((a, b) => {
      if (activeLens?.type === "score" && lensScoreSort) {
        const sa = resultOf(a)?.answer;
        const sb = resultOf(b)?.answer;
        const va = sa?.type === "score" ? sa.score : -1;
        const vb = sb?.type === "score" ? sb.score : -1;
        if (vb !== va) return vb - va;
      }
      return ascending
        ? (a.last_saved_at ?? a.created_at).localeCompare(b.last_saved_at ?? b.created_at)
        : (b.last_saved_at ?? b.created_at).localeCompare(a.last_saved_at ?? a.created_at);
    });
}
