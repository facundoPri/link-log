import type { PointerEvent as ReactPointerEvent } from "react";

/**
 * Drag a panel's edge. Starts from a pointerdown on the handle and writes the width straight to `panel`, once per frame;
 * React hears about it only when the drag ends (`commit`, once, on pointerup, pointercancel or lostpointercapture).
 * `widthAt` turns a pointer event into the panel's width. While the drag runs the panel has `data-dragging`, so
 * its width transition can switch off, and `onFrame` runs after each painted frame.
 */
export function dragEdge(
  e: ReactPointerEvent<HTMLElement>,
  panel: HTMLElement | null,
  widthAt: (ev: PointerEvent) => number,
  commit: (width: number) => void,
  onFrame?: (width: number) => void,
) {
  e.preventDefault();
  const handle = e.currentTarget;
  if (!panel) return;
  handle.setPointerCapture(e.pointerId);
  panel.dataset.dragging = "";
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  let width = panel.getBoundingClientRect().width;
  let frame = 0;
  let moved = false;
  const paint = () => {
    frame = 0;
    panel.style.width = `${width}px`;
    onFrame?.(width);
  };
  const move = (ev: PointerEvent) => {
    moved = true;
    width = widthAt(ev);
    if (!frame) frame = requestAnimationFrame(paint);
  };
  const end = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", end);
    handle.removeEventListener("pointercancel", end);
    handle.removeEventListener("lostpointercapture", end);
    if (frame) cancelAnimationFrame(frame);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    delete panel.dataset.dragging;
    // A click that never moved keeps what was stored: the rendered width may be a cap (FAC-568), not the saved one.
    if (!moved) return;
    panel.style.width = `${width}px`;
    commit(width);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("lostpointercapture", end);
}
