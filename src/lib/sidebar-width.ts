export const SIDEBAR_MAX = 216;
export const SIDEBAR_MIN = 168;
/** A drag whose pointer goes below this collapses the sidebar to the rail; a drag on the rail past it expands it. */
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

/** The sidebar: the icon rail (48px) or the expanded sidebar at `width`. `width` is kept while on the rail, so expanding returns to it. */
export type SidebarState = { rail: boolean; width: number };

/** What a drag shows at one pointer position. `holding` means releasing now collapses to the rail (the edge turns red). */
export type DragState = { rail: boolean; width: number; holding: boolean };

/** The sidebar's state for a pointer `raw` px from the sidebar's left edge, dragged from the sidebar or from the rail. */
export const dragState = (raw: number, fromRail: boolean): DragState =>
  raw < SIDEBAR_COLLAPSE
    ? fromRail
      ? { rail: true, width: SIDEBAR_RAIL, holding: false }
      : { rail: false, width: SIDEBAR_MIN, holding: true }
    : { rail: false, width: clampSidebar(raw), holding: false };

/** The state after the pointer is released on `drag`. A collapse keeps the width from before the drag. */
export const settleDrag = (state: SidebarState, drag: DragState): SidebarState =>
  drag.rail || drag.holding ? { rail: true, width: state.width } : { rail: false, width: drag.width };

export const toggleRail = (state: SidebarState): SidebarState => ({ ...state, rail: !state.rail });

/** A double-click on the edge: the full sidebar. */
export const resetState = (): SidebarState => ({ rail: false, width: SIDEBAR_MAX });

/** The state after a key press on the focused handle: ← → resize, Enter toggles the rail, → on the rail expands it. */
export const keyState = (state: SidebarState, key: string): SidebarState => {
  if (key === "Enter") return toggleRail(state);
  if (state.rail) return key === "ArrowRight" ? { ...state, rail: false } : state;
  const width = stepKey(state.width, key);
  return width === state.width ? state : { rail: false, width };
};

export const shownWidth = (state: SidebarState) => (state.rail ? SIDEBAR_RAIL : state.width);

/** The `linklog.sidebar` value. Before the rail it was "open" or "closed"; closed now means the rail. */
export const parseRail = (raw: string | null) => raw === "rail" || raw === "closed";

export const serializeRail = (rail: boolean) => (rail ? "rail" : "open");
