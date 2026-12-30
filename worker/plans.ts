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

/** An account's row in `user_plans`, and until when the plan lasts because its renewal failed. Times are Unix milliseconds. */
export type PlanRow = { plan: string; started_at: number; ends_at: number | null; grace_ends_at?: number | null };

const DAY_MS = 86_400_000;
/** How long a plan lasts after the end of what was paid when its renewal fails (ADR 0016). */
export const GRACE_MS = 3 * DAY_MS;
/**
 * SQL: whether the renewal due at `end` of a subscription failed. One that failed more than a day before was another charge, and
 * one after the time a plan lasts is too late for it.
 */
export const renewalFailed = (subscription: string, end: string) =>
  `EXISTS(SELECT 1 FROM payment_failures WHERE subscription_id=${subscription} AND at>=${end}-${DAY_MS} AND at<${end}+${GRACE_MS})`;
/**
 * Reads a `PlanRow`. The extra time counts from the end of the last period charged, and only while that subscription goes on:
 * not for one that is ending, or whose user chose to pay by hand from then on. Nor, with several, for one that isn't the one
 * that names the plan. It isn't written down as time paid, so nothing has to be taken back when a payment arrives.
 */
export const PLAN_ROW = `SELECT plan,started_at,ends_at,(
    SELECT iif(s.plan=user_plans.plan AND s.status IN ('active','past_due','unpaid') AND s.asked_every IS NULL AND ${renewalFailed("s.id", "p.ends_at")},p.ends_at+${GRACE_MS},NULL)
    FROM payment_periods p JOIN payment_subscriptions s ON s.id=p.subscription_id
    WHERE s.user_id=user_plans.user_id AND NOT p.granted ORDER BY p.ends_at DESC,s.plan DESC LIMIT 1
  ) grace_ends_at FROM user_plans WHERE user_id=?`;
/** From when on the account is on Free. Null: no end is known. */
export const planEnd = ({ ends_at, grace_ends_at }: PlanRow) => (ends_at === null ? null : Math.max(ends_at, grace_ends_at ?? 0));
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
  const known = row && row.plan !== "free" && Object.hasOwn(PLANS, row.plan), end = row && planEnd(row);
  if (known && row.started_at <= now && (end === null || now < end))
    return { id: row.plan as PlanId, period: monthFrom(row.started_at, now) };
  return { id: "free", period: monthFrom(Date.UTC(new Date(now).getUTCFullYear(), 0, 1), now) };
}
