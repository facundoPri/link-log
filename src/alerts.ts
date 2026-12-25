import { failureMessage } from "./failures";
import type { Alert } from "./types";

/** Work is stalled when a job has waited or run for `STALL_AGE_MIN` minutes and none has finished for `STALL_IDLE_MIN`. */
export const STALL_AGE_MIN = 20;
export const STALL_IDLE_MIN = 10;

// Proposed thresholds (FAC-177), to adjust once there is real data. Every day here is a UTC day.
/** A day whose estimated cost goes over this is an alert, whatever other days cost. */
export const DAY_LIMIT_USD = 5;
/** Below that, a day is an alert when it goes over this and over `USUAL_FACTOR` times the median of the `USUAL_DAYS` before it. */
export const DAY_FLOOR_USD = 1;
export const USUAL_FACTOR = 3;
export const USUAL_DAYS = 7;
/** Sign-in emails are an alert from this share of their daily limit (`AUTH_EMAIL_DAILY_LIMIT`) on. */
export const NEAR_LIMIT = 0.8;
/** The same share in words, for the alert. */
const NEAR_LIMIT_PERCENT = Math.round(NEAR_LIMIT * 100);

const WORK: Record<string, string> = {
  extract: "Reading pages",
  preview: "Reading previews",
  autotag: "Auto-tag",
  lens: "Lenses",
  query: "Ask (legacy)",
  "browser-lens": "Browser lenses",
  "browser-autogroup": "Browser auto-group",
};

/** An alert in words, for the panel, the email and the Slack notice. */
export function alertTitle({ kind, subject }: Pick<Alert, "kind" | "subject">) {
  if (kind === "stalled") return "Jobs are waiting and none is finishing";
  if (kind === "request") return `${subject} is failing`;
  if (kind === "background") return `${subject} is failing in the background`;
  if (kind === "spend") return "A day's estimated cost is too high";
  if (kind === "unpriced") return `Calls without a price (${subject})`;
  if (kind === "limit") return "Sign-in emails are close to their daily limit";
  const [work, adapter] = subject.split("/");
  return `${WORK[work!] ?? work} is failing${adapter ? ` (${adapter})` : ""}`;
}

const CAUSES: Record<string, string> = {
  "spend/over_limit": `Provider calls cost more than $${DAY_LIMIT_USD} in one UTC day. See Usage and costs.`,
  "spend/over_usual": `Provider calls cost more than $${DAY_FLOOR_USD} in one UTC day, and over ${USUAL_FACTOR} times the median of the ${USUAL_DAYS} days before. See Usage and costs.`,
  "unpriced/done": "The provider answered, but there is no rate or no usage to estimate the cost with. Usage and costs is missing it.",
  "unpriced/failed": "The call failed without saying what it used. Usage and costs is missing what it may have cost.",
  "unpriced/interrupted": "The call was cut short, and no earlier call says what it may have cost. Usage and costs is missing it.",
  "limit/near_daily_limit": `At least ${NEAR_LIMIT_PERCENT}% of the UTC day's emails are used. At the limit nobody gets one until 00:00 UTC.`,
  "request/slack-unavailable": "Slack did not answer.",
  "background/slack-unavailable": "Slack did not answer.",
  "background/slack-refused": "Slack refused the call. Its error name is in the logs.",
  "background/slack-token-unreadable": "Linklog can't read a stored Slack token. It is sealed with BETTER_AUTH_SECRET.",
  "background/interrupted": "The run died before it finished.",
};

/** What is known of the cause, or the cause's own label. */
export function alertCause({ kind, cause }: Pick<Alert, "kind" | "cause">) {
  if (kind === "stalled") return `A job has waited or run for over ${STALL_AGE_MIN} minutes, and none finished in the last ${STALL_IDLE_MIN}.`;
  const known = CAUSES[`${kind}/${cause}`];
  if (known) return known;
  return kind === "job" && cause !== "unknown" ? (failureMessage(cause) ?? cause) : cause;
}
