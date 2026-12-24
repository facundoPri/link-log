import { useEffect, useRef } from "react";
import { useInvalidateUsage, useOpenFailures } from "./entities";
import { useLibrary } from "./library";
import type { Batch, OpenFailures } from "./types";

/**
 * Activity's three lists, newest first: what runs, what has open failures, and the rest of the library's batches. An
 * open failure may be older than the batches the library lists; its batch comes with it.
 */
export function activityGroups(listed: Batch[], open: OpenFailures | undefined) {
  const failing = new Set(open?.failures.map((f) => f.batch_id));
  const known = new Set(listed.map((b) => b.id));
  const all = [...listed, ...(open?.batches ?? []).filter((b) => !known.has(b.id))].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const running = all.filter((b) => b.active > 0);
  const settled = all.filter((b) => !b.active);
  return { running, attention: settled.filter((b) => failing.has(b.id)), earlier: settled.filter((b) => !failing.has(b.id)) };
}

/** What the sidebar says about Activity: whether something runs, and whether a failure is open. */
export function useActivityMark() {
  const running = !!useLibrary().data?.batches.some((b) => b.active);
  const failed = !!useOpenFailures().data?.failures.length;
  const invalidateUsage = useInvalidateUsage();
  // A batch settling adds to the month's runs in Settings.
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current && !running) invalidateUsage();
    ran.current = running;
  }, [running, invalidateUsage]);
  return { running, failed };
}
