// FAC-648: what Activity lists where, and what the sidebar says about it. Clicks, focus and layout are in the
// verify-linklog journey activity-panel.ts.
import { describe, expect, test } from "bun:test";
import { activityGroups } from "../src/activity";
import type { Batch, OpenFailures } from "../src/types";

const batch = (id: string, over: Partial<Batch> = {}): Batch => ({
  id, kind: "autotag", config: "{}", created_at: `2026-12-24T10:0${id.slice(1)}:00.000Z`, total: 2, done: 2, failed: 0, retryable_failed: 0, cancelled: 0, active: 0, waiting: 0, ...over,
});
const opened = (...batches: Batch[]): OpenFailures => ({ batches, failures: batches.map((b) => ({ id: `${b.id}-j`, batch_id: b.id, error: null, reason: "unknown" })) });
const ids = (groups: ReturnType<typeof activityGroups>) => ({ running: groups.running.map((b) => b.id), attention: groups.attention.map((b) => b.id), earlier: groups.earlier.map((b) => b.id) });

describe("Activity's groups", () => {
  test("each batch is in one of them, newest first", () => {
    const list = [batch("b1"), batch("b2", { failed: 1 }), batch("b3", { active: 1, done: 1 }), batch("b4")];
    expect(ids(activityGroups(list, opened(list[1]!)))).toEqual({ running: ["b3"], attention: ["b2"], earlier: ["b4", "b1"] });
  });
  test("an open failure older than the library's batches is listed too", () => {
    expect(ids(activityGroups([batch("b5")], opened(batch("b1", { failed: 1 }))))).toEqual({ running: [], attention: ["b1"], earlier: ["b5"] });
  });
  test("failures of a batch still running wait in it, and recovered ones are history", () => {
    const running = batch("b2", { failed: 1, active: 1 }), recovered = batch("b1", { failed: 1 });
    expect(ids(activityGroups([running, recovered], opened(running)))).toEqual({ running: ["b2"], attention: [], earlier: ["b1"] });
  });
  test("the library's copy of a batch wins: a poll keeps it current", () => {
    const { running, attention } = activityGroups([batch("b1", { failed: 1 })], opened(batch("b1", { failed: 1, active: 1 })));
    expect([running.length, attention.length]).toEqual([0, 1]);
  });
  test("before the failures are read nothing is said to need attention", () => {
    expect(ids(activityGroups([batch("b1", { failed: 1 })], undefined))).toEqual({ running: [], attention: [], earlier: ["b1"] });
  });
});
