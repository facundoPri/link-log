import { SIDEBAR_MAX } from "./sidebar-width";

export const DEFAULT_INSPECTOR_WIDTH = 400;
const MIN = 320;
const MAX = 720;
/** The room the list keeps beside the panel: enough for the toolbar (title, search, filter, Add link). */
export const LIST_MIN = 420;

/** The widest the panel may be: 720px or 60% of the window, and never so wide that the list drops below 420px beside the sidebar. At least 320px. */
export const maxInspectorWidth = (innerWidth: number, sidebarWidth = SIDEBAR_MAX) =>
  Math.max(MIN, Math.min(MAX, innerWidth * 0.6, innerWidth - sidebarWidth - LIST_MIN));

/** Inspector width for a pointer at `clientX`: pinned to the right edge, kept within 320px to `maxInspectorWidth`. */
export const clampInspectorWidth = (clientX: number, innerWidth: number, sidebarWidth = SIDEBAR_MAX) =>
  Math.min(Math.max(innerWidth - clientX, MIN), maxInspectorWidth(innerWidth, sidebarWidth));

/** The width saved in localStorage, or the default when it is missing, junk or out of range. */
export const storedInspectorWidth = (raw: string | null) => {
  const v = Number(raw);
  return v >= MIN && v <= MAX ? v : DEFAULT_INSPECTOR_WIDTH;
};
