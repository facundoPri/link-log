/** The ids still in `known`. Returns `ids` itself when none is gone, so a state update with it changes nothing. */
export function keepKnown(ids: string[], known: ReadonlySet<string>): string[] {
  const kept = ids.filter((id) => known.has(id));
  return kept.length === ids.length ? ids : kept;
}
