// Feedback reports (FAC-639): the limits and rules the page and the Worker share.
export const FEEDBACK_KINDS = ["bug", "idea", "other"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const MAX_MESSAGE = 4000;

export const FEEDBACK_SCREENS = ["library", "browser", "settings"] as const;
/** What a report says about where it was written. The page shows it before sending; the Worker drops anything else. */
export type FeedbackContext = {
  screen?: (typeof FEEDBACK_SCREENS)[number];
  /** The browser's family and major version, such as "Chrome 140". */
  browser?: string;
  /** Width of the page in CSS pixels. */
  width?: number;
};
export function readContext(value: unknown): FeedbackContext {
  const { screen, browser, width } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const known = FEEDBACK_SCREENS.find((s) => s === screen);
  return {
    ...(known && { screen: known }),
    ...(typeof browser === "string" && /^(Chrome|Edge|Firefox|Safari) \d{1,4}$/.test(browser) && { browser }),
    ...(Number.isInteger(width) && (width as number) > 0 && (width as number) < 20_000 && { width: width as number }),
  };
}

export const FEEDBACK_STATUSES = ["new", "triaged", "planned", "closed"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
export const MAX_NOTE = 2000;
export const MAX_ISSUE_TITLE = 120;
/** Text its author or an operator agreed to publish as a GitHub issue. */
export type PublicText = { title: string; body: string };
/** Why this text can't be public, or null. The page checks it while the user writes; the Worker checks it again. */
export function publicTextProblem({ title, body }: PublicText) {
  const text = `${title}\n${body}`;
  if (/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i.test(text)) return "Remove the email address from the public text.";
  if (/lks?_[A-Za-z]{20,}/.test(text)) return "Remove the API key from the public text, and revoke that key in Settings.";
  return null;
}
/** The text as GitHub gets it: a zero-width space keeps it from notifying people, linking issues, loading HTML and images, or hiding where a link goes. */
export const inertText = (text: string) => text.replace(/[@<]|#(?=\d)|!(?=\[)|\](?=[([:])/g, "$&\u200b");

/** `unknown`: GitHub's answer got lost, so the issue may exist. */
export type IssueState = "sending" | "published" | "failed" | "unknown";
/** Why there is no issue. The first four are GitHub's refusals; `limit` is Linklog's own cap on public issues. */
export type IssueError = "access" | "issues_disabled" | "rejected" | "rate_limited" | "not_configured" | "limit";
/** What the author learns about the issue they asked for. */
export type SentIssue = { state: IssueState; url: string | null };
const KIND_WORDS: Record<FeedbackKind, string> = { bug: "Bug report", idea: "Idea", other: "Feedback" };
/** The line Linklog adds under the public text. The reference is random: it says nothing about the author or the report. */
export const issueFooter = (kind: FeedbackKind, ref: string) => `${KIND_WORDS[kind]} sent from Linklog. Reference: ${ref}`;

/** A report as the operators' inbox lists it. */
export type FeedbackItem = {
  id: string;
  kind: FeedbackKind;
  message: string;
  context: FeedbackContext;
  /** The author's address, only when they agreed to be contacted. */
  email: string | null;
  status: FeedbackStatus;
  note: string;
  /** Who marked the report as never to be published. `admin` is an operator, here and below. */
  sensitive: "author" | "admin" | null;
  createdAt: string;
  /** The public issue, once someone asked for one. `by`: who agreed to its text. */
  issue: (SentIssue & PublicText & { number: number | null; by: "author" | "admin"; error: IssueError | null }) | null;
};
