import type { AdminUsageRow } from "../types";

type Totals = Omit<AdminUsageRow, "day" | "service" | "feature">;

const add = (a: Totals, b: Totals): Totals => ({
  calls: a.calls + b.calls,
  failed: a.failed + b.failed,
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  browserMs: a.browserMs + b.browserMs,
  usd: a.usd + b.usd,
  unpricedCalls: a.unpricedCalls + b.unpricedCalls,
});
const NONE: Totals = { calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, browserMs: 0, usd: 0, unpricedCalls: 0 };

export const totalOf = (rows: readonly AdminUsageRow[]) => rows.reduce<Totals>(add, NONE);

/** The rows added up per value of `field`, in the order each value first appears. */
export function totalsBy(rows: readonly AdminUsageRow[], field: "day" | "feature") {
  const groups = new Map<string, Totals>();
  for (const row of rows) groups.set(row[field], add(groups.get(row[field]) ?? NONE, row));
  return [...groups];
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The last `days` UTC days, today included, as the report's `from` and `to`. */
export const lastDays = (days: number, now = Date.now()) => ({ from: utcDay(now - (days - 1) * 86_400_000), to: utcDay(now) });
