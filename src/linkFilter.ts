import { lensBucket, lensSelectedKeys } from "@linklog/browser-protocol";
import type { Answer, Lens, Link } from "./types";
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

/** Whether a lens view's own filters (verdict buckets, choices, options, minimum score) keep a link with this result. */
export function lensKeeps(lens: Lens, r: { answer: Answer }, lensFilter: ReadonlySet<string>, lensMinLevel: number | null) {
  const a = r.answer;
  if (lens.type === "noul") return !lensFilter.size || lensFilter.has(lensBucket(lens, r));
  if (lens.type === "choice") return !lensFilter.size || (a.type === "choice" && lensFilter.has(a.choice));
  if (lens.type === "multi") {
    if (!lensFilter.size) return true;
    const keys = lensSelectedKeys(lens, r);
    return (lensFilter.has("none") && !keys.length) || keys.some((k) => lensFilter.has(k));
  }
  if (lens.type === "score" && lensMinLevel !== null) return a.type === "score" && a.score >= lensMinLevel;
  return true;
}

/** Lower case for ASCII letters only, as SQLite's lower() folds: the server's search ("Ñ" stays "Ñ"). */
export const asciiLower = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

/**
 * The links the list shows, in its order. The server's paged list (`GET /api/links`) answers the same links in the
 * same order; tests/paged-links.test.ts compares the two. `fold` is how search folds case: the locale's by default,
 * `asciiLower` to decide as the server does.
 */
export function filterLinks(
  links: readonly Link[],
  { query, domainFilter, context, view, tagIds, ascending, activeLens, lensFilter, lensMinLevel, lensScoreSort }: LinkFilters,
  fold: (s: string) => string = (s) => s.toLocaleLowerCase(),
): Link[] {
  const words = fold(query).trim().split(/\s+/).filter(Boolean);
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
        (!activeLens || (() => {
          const r = resultOf(l);
          return !!r && lensKeeps(activeLens, r, lensFilter, lensMinLevel);
        })()) &&
        tagIds.every((id) => l.tags.some((t) => t.id === id)) &&
        words.every((word) =>
          fold([l.title, l.description, l.domain, l.url, l.original_url, ...l.tags.map((t) => t.name)].join(" ")).includes(word),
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
