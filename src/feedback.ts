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
/** A report as the admin's inbox lists it. */
export type FeedbackItem = {
  id: string;
  kind: FeedbackKind;
  message: string;
  context: FeedbackContext;
  /** The author's address, only when they agreed to be contacted. */
  email: string | null;
  status: FeedbackStatus;
  note: string;
  createdAt: string;
};
