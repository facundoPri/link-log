import { useEffect, useRef } from "react";
import { useInvalidateUsage } from "./entities";
import { heldBatches, useLibrary, useOpenFailures } from "./library";
import type { Batch, OpenFailures } from "./types";

/**
 * Activity's three lists, newest first: what runs, what has open failures, and the rest of the library's batches. An
 * open failure may be older than the batches the library lists; its batch comes with it.
 */
export function activityGroups(listed: Batch[], open: OpenFailures | undefined) {
  const failing = new Set(open?.failures.map((f) => f.batch_id));
  const all = heldBatches(listed, open).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const running = all.filter((b) => b.active > 0);
  const settled = all.filter((b) => !b.active);
  return { running, attention: settled.filter((b) => failing.has(b.id)), earlier: settled.filter((b) => !failing.has(b.id)) };
}

/** What the sidebar says about Activity: whether something runs, and whether a failure is open. */
export function useActivityMark() {
  const open = useOpenFailures().data;
  const running = heldBatches(useLibrary().data?.batches ?? [], open).some((b) => b.active > 0);
  const failed = !!open?.failures.length;
  const invalidateUsage = useInvalidateUsage();
  // A batch settling adds to the month's runs in Settings.
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current && !running) invalidateUsage();
    ran.current = running;
  }, [running, invalidateUsage]);
  return { running, failed };
}
