import type { Link } from "../types";

/** Compares two strings by code unit, as SQLite orders text. */
export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** When a link was last saved: the list's order (FAC-599), newest first by default. */
export const recency = (l: Pick<Link, "last_saved_at" | "created_at">) => l.last_saved_at ?? l.created_at;
