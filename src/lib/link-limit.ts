import { plural } from "./format";

const clock = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" });
/** "2:23 PM", in the user's own time zone. */
export const timeOf = (at: string | number) => clock.format(new Date(at));

/**
 * What to say when a save was refused by the hourly limit of links (a 429 whose code is `links`, worker/limits.ts), or
 * null for any other error. `saved` and `left`: how many links the same request saved before the refusal, and did not.
 */
export function linkLimitText(error: unknown, { saved, left }: { saved: number; left: number }, now = Date.now()) {
  const { status, data, retryAfter } = (error ?? {}) as { status?: number; data?: { code?: string }; retryAfter?: number };
  if (status !== 429 || data?.code !== "links") return null;
  const what = saved
    ? `${plural(saved, "link")} ${saved === 1 ? "was" : "were"} saved and ${left} ${left === 1 ? "was" : "were"} not.`
    : left === 1 ? "This link was not saved." : "These links were not saved.";
  return {
    title: "Hourly link limit reached",
    description: `${what} Save ${left === 1 ? "it" : "them"} again ${retryAfter ? `after ${timeOf(now + retryAfter * 1000)}` : "later"}.`,
  };
}
