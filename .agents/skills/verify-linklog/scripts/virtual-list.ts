// In-page helpers for journeys that exercise the virtualized library list (FAC-599): the list's state, which row is
// where, which row holds focus, whether rows sit edge to edge, and a per-frame sampler (blank gaps, rows that jump,
// focus lost, scroll height). Every function here is serialised by Playwright and runs in Chromium: use nothing from
// this file inside them.

/** In the page: the list's scroller, its drawn rows, and where they are. */
export function listState() {
  const list = document.querySelector<HTMLElement>("main [role=list]")!;
  const scroller = list.parentElement!;
  const s = scroller.getBoundingClientRect();
  const items = [...list.querySelectorAll<HTMLElement>("[role=listitem]")];
  const visible = items.filter((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= s.top && r.bottom <= s.bottom;
  });
  return {
    nodes: document.querySelectorAll("*").length,
    mounted: list.querySelectorAll("[data-pick-id]").length,
    setsize: Number(items[0]?.getAttribute("aria-setsize") ?? 0),
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    top: s.top,
    bottom: s.bottom,
    firstVisible: Number(visible[0]?.getAttribute("aria-posinset") ?? 0),
    lastVisible: Number(visible.at(-1)?.getAttribute("aria-posinset") ?? 0),
  };
}

/** In the page: the row (aria-posinset) at a viewport point, or 0. */
export function posAt([x, y]: [number, number]) {
  return Number(document.elementFromPoint(x, y)?.closest("[role=listitem]")?.getAttribute("aria-posinset") ?? 0);
}

/** In the page: the row that holds focus (by aria-posinset), its label, and whether it is inside the scroller's box. */
export function focused() {
  const el = document.activeElement as HTMLElement | null;
  const item = el?.closest("[role=listitem]");
  const scroller = document.querySelector("main [role=list]")!.parentElement!.getBoundingClientRect();
  const r = el?.getBoundingClientRect();
  return {
    label: el?.getAttribute("aria-label") ?? "",
    pos: Number(item?.getAttribute("aria-posinset") ?? 0),
    inView: !!r && r.top >= scroller.top && r.bottom <= scroller.bottom,
    isBody: el === document.body,
  };
}

/** In the page: the rows whose rect lies on top of or apart from the row before it (a wrong measured height). */
export function layoutFaults() {
  const items = [...document.querySelectorAll<HTMLElement>("main [role=list] [role=listitem]")]
    .map((el) => ({ i: Number(el.dataset.index), r: el.getBoundingClientRect() }))
    .sort((a, b) => a.i - b.i);
  const faults: { index: number; delta: number }[] = [];
  for (let k = 1; k < items.length; k++) {
    if (items[k]!.i !== items[k - 1]!.i + 1) continue; // not neighbours: the focused or open row kept drawn far away
    const delta = Math.round(items[k]!.r.top - items[k - 1]!.r.bottom);
    if (Math.abs(delta) > 1) faults.push({ index: items[k]!.i, delta });
  }
  return { rows: items.length, faults };
}

/** In the page: every frame from now on is measured until `__qa.stop()`: blank gaps, rows that jump, focus lost, scroll height. */
export function startSampler() {
  type Frame = { gap: number; jump: number; lost: boolean; height: number; top: number };
  const w = window as unknown as { __qa?: { frames: Frame[]; stop: () => Frame[]; expectFocus: boolean; drive: number } };
  const list = document.querySelector<HTMLElement>("main [role=list]")!;
  const scroller = list.parentElement!;
  let prev: { top: number; rows: Map<number, number> } | null = null;
  let running = true;
  // `drive` px added to scrollTop each frame, after measuring: then a row's on-screen move must equal it exactly, and
  // anything else is a visible jump (rows measured above the viewport must be compensated by the scroll offset).
  const qa = { frames: [] as Frame[], expectFocus: false, drive: 0, stop: () => ((running = false), qa.frames) };
  let applied = 0;
  w.__qa = qa;
  const tick = () => {
    if (!running) return;
    const s = scroller.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    const lo = Math.max(s.top, l.top);
    const hi = Math.min(s.bottom, l.bottom);
    const rects = [...list.querySelectorAll<HTMLElement>(":scope > [role=listitem]")]
      .map((el) => ({ i: Number(el.dataset.index), t: el.getBoundingClientRect().top, b: el.getBoundingClientRect().bottom }))
      .sort((a, b) => a.t - b.t);
    // Blank space: part of the list's visible box that no drawn row covers.
    let cursor = lo;
    let gap = 0;
    for (const r of rects) {
      if (r.b <= lo || r.t >= hi) continue;
      if (r.t > cursor) gap += r.t - cursor;
      cursor = Math.max(cursor, r.b);
    }
    if (cursor < hi) gap += hi - cursor;
    // A row that moved on screen by something other than the scroll offset's own change.
    // Only rows on screen count: rows measured in the overscan, below the fold, shift their neighbours unseen.
    const rows = new Map(rects.filter((r) => r.b > s.top && r.t < s.bottom).map((r) => [r.i, r.t] as const));
    let jump = 0;
    if (prev) {
      // Driven: the commanded step. Wheel: the offset's own change (then it measures layout shift in the content, which
      // the scroll offset may or may not have compensated).
      const dTop = applied !== 0 ? applied : scroller.scrollTop - prev.top;
      for (const [i, t] of rows) {
        const before = prev.rows.get(i);
        if (before !== undefined) jump = Math.max(jump, Math.abs(t - before + dTop));
      }
    }
    prev = { top: scroller.scrollTop, rows };
    const el = document.activeElement;
    qa.frames.push({ gap: Math.round(gap), jump: Math.round(jump * 10) / 10, lost: qa.expectFocus && el === document.body, height: scroller.scrollHeight, top: scroller.scrollTop });
    applied = 0;
    if (qa.drive) {
      const before = scroller.scrollTop;
      scroller.scrollTop += qa.drive;
      applied = scroller.scrollTop - before;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export const stopSampler = () => {
  const qa = (window as unknown as { __qa: { stop: () => { gap: number; jump: number; lost: boolean; height: number; top: number }[] } }).__qa;
  const frames = qa.stop();
  const heights = frames.map((f) => f.height);
  return {
    frames: frames.length,
    gapFrames: frames.filter((f) => f.gap > 2).length,
    maxGap: Math.max(0, ...frames.map((f) => f.gap)),
    jumpFrames: frames.filter((f) => f.jump > 2).length,
    maxJump: Math.max(0, ...frames.map((f) => f.jump)),
    lostFocusFrames: frames.filter((f) => f.lost).length,
    heightMin: Math.min(...heights),
    heightMax: Math.max(...heights),
    // The scrollbar thumb moves when the total height changes under a still scroll offset.
    biggestHeightStep: Math.max(0, ...heights.slice(1).map((h, k) => Math.abs(h - heights[k]!))),
    topMax: Math.max(...frames.map((f) => f.top)),
  };
};

