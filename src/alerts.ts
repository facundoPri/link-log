import { failureMessage } from "./failures";
import type { Alert } from "./types";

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
  const [work, adapter] = subject.split("/");
  return `${WORK[work!] ?? work} is failing${adapter ? ` (${adapter})` : ""}`;
}

/** What is known of the cause, or the cause's own label. */
export function alertCause({ kind, cause }: Pick<Alert, "kind" | "cause">) {
  if (kind === "stalled") return "A job has waited or run for over 20 minutes, and none finished in the last 10.";
  return kind === "job" && cause !== "unknown" ? (failureMessage(cause) ?? cause) : cause;
}
