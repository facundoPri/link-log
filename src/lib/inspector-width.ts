export const DEFAULT_INSPECTOR_WIDTH = 400;
const MIN = 320;
const MAX = 720;

/** Inspector width for a pointer at `clientX`: pinned to the right edge, kept within 320px to min(720px, 60% of the window). */
export const clampInspectorWidth = (clientX: number, innerWidth: number) =>
  Math.min(Math.max(innerWidth - clientX, MIN), Math.min(MAX, innerWidth * 0.6));

/** The width saved in localStorage, or the default when it is missing, junk or out of range. */
export const storedInspectorWidth = (raw: string | null) => {
  const v = Number(raw);
  return v >= MIN && v <= MAX ? v : DEFAULT_INSPECTOR_WIDTH;
};
