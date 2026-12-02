import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";

/** The rows a virtual list draws: the visible range with its overscan, plus `pinned` rows wherever they are. */
export function keepMounted(range: Range, ...pinned: (number | undefined)[]): number[] {
  const rows = defaultRangeExtractor(range);
  // The range is contiguous, so a row outside its ends is not in it.
  const outside = pinned.filter((i): i is number => i !== undefined && i >= 0 && i < range.count && !(i >= rows[0]! && i <= rows.at(-1)!));
  return outside.length ? [...new Set([...rows, ...outside])].sort((a, b) => a - b) : rows;
}
