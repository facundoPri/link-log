import { plural } from "./format";

const clock = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" });
/** "2:23 PM", in the user's own time zone. */
export const timeOf = (at: string | number) => clock.format(new Date(at));

export type LimitCounts = { saved: number; existing: number; left: number };
/**
 * What to say when a save was refused by the hourly limit of links (a 429 whose code is `links`, worker/limits.ts), or
 * null for any other error. `saved`, `existing` and `left`: of the links sent together, how many were new, were already in the library,
 * and were refused.
 */
export function linkLimitText(error: unknown, { saved, existing, left }: LimitCounts, now = Date.now()) {
  const { status, data, retryAfter } = (error ?? {}) as { status?: number; data?: { code?: string }; retryAfter?: number };
  if (status !== 429 || data?.code !== "links") return null;
  const were = (n: number) => (n === 1 ? "was" : "were");
  const what = existing
    ? `${saved ? `${plural(saved, "link")} ${were(saved)} saved, ${existing}` : plural(existing, "link")} moved to the top and ${left} ${were(left)} not saved.`
    : saved
      ? `${plural(saved, "link")} ${were(saved)} saved and ${left} ${were(left)} not.`
      : left === 1 ? "This link was not saved." : "These links were not saved.";
  return {
    title: "Hourly link limit reached",
    description: `${what} Save ${left === 1 ? "it" : "them"} again ${retryAfter ? `after ${timeOf(now + retryAfter * 1000)}` : "later"}.`,
  };
}
