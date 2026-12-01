export const SIDEBAR_MAX = 216;
export const SIDEBAR_MIN = 168;
/** Reserved for the icon rail (FAC-561 S2). The sidebar doesn't collapse yet. */
export const SIDEBAR_COLLAPSE = 120;
export const SIDEBAR_RAIL = 48;
const STEP = 8;

/** A sidebar width within 168–216px, in whole pixels. A pointer position that isn't a number gives the full width. */
export const clampSidebar = (raw: number) =>
  Number.isNaN(raw) ? SIDEBAR_MAX : Math.round(Math.min(Math.max(raw, SIDEBAR_MIN), SIDEBAR_MAX));

/** The width after a key press on the focused handle: ← narrows and → widens by 8px; other keys change nothing. */
export const stepKey = (width: number, key: string) =>
  key === "ArrowLeft" ? clampSidebar(width - STEP) : key === "ArrowRight" ? clampSidebar(width + STEP) : width;

/** The width saved in localStorage, or the full width when it is missing or junk. */
export const parseStored = (raw: string | null) => {
  const v = Number(raw);
  return raw?.trim() && Number.isFinite(v) ? clampSidebar(v) : SIDEBAR_MAX;
};

export const serialize = (width: number) => String(clampSidebar(width));
