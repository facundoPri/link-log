import type { PlanLimit, PlanLimitKey, PlanUsage } from "../types";
import { plural } from "./format";

const clock = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" });
/** "2:23 PM", in the user's own time zone. */
export const timeOf = (at: string | number) => clock.format(new Date(at));

const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** "Dec 31, 9:00 PM", in the user's own time zone. */
export const dayAndTimeOf = (at: string) => day.format(new Date(at));

export type LimitCounts = { saved: number; existing: number; left: number };
function whatWasSaved({ saved, existing, left }: LimitCounts) {
  const were = (n: number) => (n === 1 ? "was" : "were");
  if (existing) return `${saved ? `${plural(saved, "link")} ${were(saved)} saved, ${existing}` : plural(existing, "link")} moved to the top and ${left} ${were(left)} not saved.`;
  if (saved) return `${plural(saved, "link")} ${were(saved)} saved and ${left} ${were(left)} not.`;
  return left === 1 ? "This link was not saved." : "These links were not saved.";
}
/**
 * What to say when a save was refused by the hourly limit of links (a 429 whose code is `links`, worker/limits.ts), or
 * null for any other error. `saved`, `existing` and `left`: of the links sent together, how many were new, were already in the library,
 * and were refused.
 */
export function linkLimitText(error: unknown, { saved, existing, left }: LimitCounts, now = Date.now()) {
  const { status, data, retryAfter } = (error ?? {}) as { status?: number; data?: { code?: string }; retryAfter?: number };
  if (status !== 429 || data?.code !== "links") return null;
  return {
    title: "Hourly link limit reached",
    description: `${whatWasSaved({ saved, existing, left })} Save ${left === 1 ? "it" : "them"} again ${retryAfter ? `after ${timeOf(now + retryAfter * 1000)}` : "later"}.`,
  };
}

/**
 * The refusal the server would give `needed` units that don't fit, for planLimitText, or null. For work that already
 * changes something before the server is asked. No plan (its limits are off, or Usage could not be read): it decides.
 */
export function planRefusal(plan: PlanUsage | undefined, meter: PlanLimitKey, needed: number) {
  const limit = plan?.limits.find((l) => l.meter === meter);
  if (!needed || !limit || limit.used + needed <= limit.max) return null;
  return { status: 403, data: { code: "plan-limit", limit: { meter, max: limit.max, left: Math.max(0, limit.max - limit.used), needed, resetsAt: plan!.resetsAt } } };
}

const FULL: Record<PlanLimitKey, string> = {
  links: "Monthly link limit reached",
  saved: "Your library is full",
  autotags: "Monthly auto-tag limit reached",
  lenses: "Monthly lens limit reached",
  tags: "Tag limit reached",
};
/**
 * What to say when a plan's limit refused a request (a 403 whose code is `plan-limit`, worker/quotas.ts), or null for
 * any other error. `counts`: what became of the links sent together, when it was a save. An error marked `started` ended
 * a run whose first requests did go through.
 */
export function planLimitText(error: unknown, counts?: LimitCounts) {
  const { status, data, message, started } = (error ?? {}) as { status?: number; data?: { code?: string; error?: string; limit?: PlanLimit }; message?: string; started?: boolean };
  const limit = data?.code === "plan-limit" && status === 403 ? data.limit : undefined;
  if (!limit) return null;
  const { meter, max, left, needed, resetsAt } = limit;
  const title = left ? "Not enough room on your plan" : FULL[meter];
  if (meter === "tags") return { title: FULL.tags, description: message ?? data?.error ?? "" };
  const until = resetsAt ? ` until ${dayAndTimeOf(resetsAt)}` : "";
  if (meter === "links" || meter === "saved") {
    const room = left
      ? `Your plan has room for ${left.toLocaleString("en")} more${until}.`
      : resetsAt ? `Your plan has room again after ${dayAndTimeOf(resetsAt)}.` : `Your plan keeps up to ${max.toLocaleString("en")} links. Delete some to make room.`;
    return { title, description: `${whatWasSaved(counts ?? { saved: 0, existing: 0, left: needed })} ${room}` };
  }
  const units = (n: number) => `${n.toLocaleString("en")} ${meter === "autotags" ? "auto-tag" : "lens evaluation"}${n === 1 ? "" : "s"}`;
  const room = left
    ? `This needs ${units(needed)} and your plan has ${left.toLocaleString("en")} left${until}.`
    : `You have used this month's ${units(max)}. Your plan has room again after ${dayAndTimeOf(resetsAt!)}.`;
  return { title, description: `${room} Nothing ${started ? "else " : ""}was started.` };
}
