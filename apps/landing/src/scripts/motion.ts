export const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Suspend scripted steps and in-flight FLIP animations with the same controls as CSS loops. */
export function demoClock(root: Element, showStill: () => void, play: (wait: Wait) => Promise<void>) {
  const region = root.closest<HTMLElement>("[data-demo]")!;
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  let controller: AbortController | undefined;
  const blocked = () => document.hidden || region.matches("[data-paused], [data-offscreen]");
  const resume = new Set<() => void>();
  const sync = () => {
    for (const animation of root.getAnimations({ subtree: true })) {
      if (animation instanceof CSSAnimation) continue;
      if (preference.matches) animation.cancel();
      else if (blocked()) animation.pause();
      else if (animation.playState === "paused") animation.play();
    }
    if (!blocked() || preference.matches) {
      for (const wake of resume) wake();
      resume.clear();
    }
  };
  new MutationObserver(sync).observe(region, { attributeFilter: ["data-paused", "data-offscreen"] });
  document.addEventListener("visibilitychange", sync);

  const start = () => {
    controller?.abort();
    sync();
    if (preference.matches) {
      showStill();
      return;
    }
    controller = new AbortController();
    const { signal } = controller;
    const wait = async (ms: number) => {
      await new Promise<void>(resolve => setTimeout(resolve, ms));
      if (!signal.aborted && blocked()) await new Promise<void>(resolve => resume.add(resolve));
      signal.throwIfAborted();
    };
    play(wait).catch(error => {
      if (!signal.aborted) throw error;
    });
  };
  preference.addEventListener("change", start);
  start();
}

export type Wait = (ms: number) => Promise<void>;

/**
 * FLIP: measure, let `mutate` move nodes in the DOM, then animate each node
 * from its old position with a transform only.
 */
export function flip(nodes: HTMLElement[], mutate: () => void, duration = 600) {
  const before = new Map(nodes.map((n) => [n, n.getBoundingClientRect()]));
  mutate();
  if (reducedMotion()) return;
  const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
  const hiddenRect = (r: DOMRect) => r.width === 0 && r.height === 0;
  let entering = 0;
  for (const n of nodes) {
    const a = before.get(n);
    if (!a || !n.isConnected) continue;
    const b = n.getBoundingClientRect();
    if (hiddenRect(b)) continue;
    // A node that was hidden has no old position (its rect sits at 0,0), so
    // sliding it from there would fly it in from the top of the page. Fade it
    // in where it lands instead, staggered with the other new nodes.
    if (hiddenRect(a)) {
      n.animate(
        [
          { opacity: 0, transform: "translateY(8px) scale(0.98)" },
          { opacity: 1, transform: "none" },
        ],
        { duration, easing, delay: 80 * entering++, fill: "backwards" },
      );
      continue;
    }
    const dx = a.left - b.left;
    const dy = a.top - b.top;
    if (!dx && !dy) continue;
    n.animate(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
      { duration, easing },
    );
  }
}
