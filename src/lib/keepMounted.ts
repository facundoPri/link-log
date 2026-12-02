import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";

/** The rows a virtual list draws: the visible range with its overscan, plus `pinned` rows wherever they are. */
export function keepMounted(range: Range, ...pinned: (number | undefined)[]): number[] {
  const rows = defaultRangeExtractor(range);
  const extra = pinned.filter((i): i is number => i !== undefined && i >= 0 && i < range.count && !rows.includes(i));
  return extra.length ? [...new Set([...rows, ...extra])].sort((a, b) => a - b) : rows;
}
