// The plans and their limits (docs/plans-and-quotas.md). Prices are not here: they belong to the payment provider.

/** What a plan limits per month. Each unit is one job: a link saved, a link auto-tagged, a lens run on a link or a tab, a tab Autogroup asks about. */
export type Meter = "links" | "autotags" | "lenses";
type Plan = {
  name: string;
  monthly: Record<Meter, number>;
  /** Links in the library at once. */
  savedLinks: number;
  /** Tags kept, which are also the ones an auto-tag evaluates. */
  tags: number;
};

export const PLANS = {
  free: { name: "Free", monthly: { links: 100, autotags: 100, lenses: 200 }, savedLinks: 1000, tags: 10 },
  plus: { name: "Plus", monthly: { links: 1000, autotags: 3000, lenses: 4000 }, savedLinks: 10_000, tags: 30 },
  pro: { name: "Pro", monthly: { links: 2500, autotags: 6000, lenses: 8000 }, savedLinks: 50_000, tags: 50 },
} satisfies Record<string, Plan>;
export type PlanId = keyof typeof PLANS;

/** Whether plans limit anything. Off unless PLAN_LIMITS is exactly "1": then nothing is counted, refused or shown. */
export const planLimitsOn = (env: Env) => env.PLAN_LIMITS === "1";

/** An account's row in `user_plans`. Times are Unix milliseconds. */
export type PlanRow = { plan: string; started_at: number; ends_at: number | null };
/** Unix milliseconds: from `start`, up to but not including `end`. */
export type Period = { start: number; end: number };

/** `anchor` moved `months` ahead, on the last day of a month that has no such day (UTC). */
export function addMonths(anchor: number, months: number) {
  const d = new Date(anchor), day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return d.setUTCDate(Math.min(day, lastDay));
}

/** The month `now` falls in, of those that start at `anchor` and at the same day and time of each month after it. */
function monthFrom(anchor: number, now: number): Period {
  const a = new Date(anchor), n = new Date(now);
  let months = (n.getUTCFullYear() - a.getUTCFullYear()) * 12 + n.getUTCMonth() - a.getUTCMonth();
  if (addMonths(anchor, months) > now) months--;
  return { start: addMonths(anchor, months), end: addMonths(anchor, months + 1) };
}

/** An account's plan at `now` and the month its limits count in. No row, or one not in force, is Free: UTC calendar months. */
export function planAt(row: PlanRow | null, now: number): { id: PlanId; period: Period } {
  const known = row && row.plan !== "free" && Object.hasOwn(PLANS, row.plan);
  if (known && row.started_at <= now && (row.ends_at === null || now < row.ends_at))
    return { id: row.plan as PlanId, period: monthFrom(row.started_at, now) };
  return { id: "free", period: monthFrom(Date.UTC(new Date(now).getUTCFullYear(), 0, 1), now) };
}
