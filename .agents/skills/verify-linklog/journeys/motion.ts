// motion: the animation fixes of FAC-604, measured in Chromium (the numbers go to motion-metrics.json, so the same journey
// run on origin/main gives the "before"). Sidebar toggle at 1280 px: layouts per toggle and frame times, one-frame width,
// content fade. Sheets at 390 px: 300 ms open, 200 ms close, drawer curve. ⌘K palette: no animation. An alert dialog, the row
// menu, the link panel and the selection bar: 150-200 ms on --ease-out-strong. Button: transition-property has scale,
// and the press passes through values. Resize handle: no left or width transition. Tooltips across the rail: the first
// is delayed-open and animates, the next ones are instant-open and don't. Reduced motion: pulses play once, spinners keep
// turning, scroll-behavior is auto.
// Run it with the perf seed (scripts/seed-perf-library.ts) for the numbers in the PR; it also works on a fresh instance.
// MOTION_BASELINE=1 records the numbers and skips the final checks (for a run on a commit before the fixes).
import type { Journey } from "../scripts/journey";

type Anim = { name: string; duration: number; easing: string };
type Rec = { slot: string; state: string | null; opacity: string; anims: Anim[] };

/** In the page: records every popup, panel and bar as it appears or changes state, with its animations at that moment. */
function installRecorder() {
  const w = window as unknown as { __rec: Rec[] };
  w.__rec = [];
  const SLOTS = ["sheet-content", "sheet-overlay", "dialog-content", "dialog-overlay", "alert-dialog-content", "tooltip-content", "dropdown-menu-content", "popover-content"];
  const keyOf = (el: Element) => {
    const slot = el.getAttribute("data-slot");
    if (slot && SLOTS.includes(slot) && el.hasAttribute("data-state")) return slot;
    if (el.matches("[role=toolbar]")) return "toolbar";
    if (el.matches("main + aside")) return "inspector";
    return null;
  };
  // The curve is on the keyframes, not the effect. Radix leaves a positioned popup at `animation: none` for its first
  // frame, so a popup is read again two frames later.
  const snap = (el: Element) => ({
    opacity: getComputedStyle(el).opacity,
    anims: el.getAnimations().map((a) => {
      const effect = a.effect as KeyframeEffect;
      return { name: (a as CSSAnimation).animationName, duration: Number(effect.getComputedTiming().duration), easing: (effect.getKeyframes()[0]?.easing as string | undefined) ?? (effect.getTiming().easing as string) };
    }),
  });
  const visit = (el: Element) => {
    const slot = keyOf(el);
    if (!slot) return;
    const state = el.getAttribute("data-state");
    const rec: Rec = { slot, state, ...snap(el) };
    w.__rec.push(rec);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!el.isConnected || el.getAttribute("data-state") !== state) return;
        const later = snap(el);
        if (later.anims.length) Object.assign(rec, later);
      }),
    );
  };
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "attributes") visit(m.target as Element);
      else
        m.addedNodes.forEach((n) => {
          if (!(n instanceof Element)) return;
          visit(n);
          n.querySelectorAll("[data-slot][data-state], [role=toolbar]").forEach(visit);
        });
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
}

/** In the page: frame gaps (ms) from now until `stopFrames`. */
function startFrames() {
  const w = window as unknown as { __frames: number[]; __frameOn: boolean };
  w.__frames = [];
  w.__frameOn = true;
  let last = performance.now();
  const tick = (t: number) => {
    w.__frames.push(t - last);
    last = t;
    if (w.__frameOn) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function stopFrames() {
  const w = window as unknown as { __frames: number[]; __frameOn: boolean };
  w.__frameOn = false;
  return w.__frames.slice(1);
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
const STRONG = "cubic-bezier(0.2, 0, 0, 1)";
const DRAWER = "cubic-bezier(0.32, 0.72, 0, 1)";

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const baseline = !!process.env.MOTION_BASELINE;
  const verdicts: { name: string; ok: boolean; detail?: unknown }[] = [];
  const verdict = (name: string, ok: boolean, detail?: unknown) => verdicts.push({ name, ok, detail });
  const metrics: Record<string, unknown> = {};

  await page.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, body: "{}" }));
  await page.setViewportSize({ width: 1280, height: 820 });
  if ((await api.library()).links.length < 3) {
    const urls = ["one", "two", "three"].map((p) => fixture("article", p));
    for (const url of urls) await api.send("POST", "/links", { url });
    await check("API: three links ready", async () => (await Promise.all(urls.map((u) => api.link(u)))).every((l) => l && !l.processing), { timeout: 60_000 });
  }
  await page.reload();
  const toggle = page.getByRole("button", { name: "Toggle sidebar" }).first();
  const aside = page.locator("aside").first();
  const width = () => aside.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await check("The library is listed", () => page.getByRole("checkbox", { name: /^Select / }).first().isVisible(), { timeout: 30_000 });
  if ((await width()) === 48) await page.keyboard.press("ControlOrMeta+\\");
  await check("Sidebar starts expanded", async () => (await width()) > 100);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const layouts = async () => ((await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "LayoutCount")?.value ?? NaN);
  await page.evaluate(installRecorder);
  const mark = () => page.evaluate(() => (window as unknown as { __rec: Rec[] }).__rec.length);
  const since = (from: number, slot: string, state?: string) =>
    page.evaluate(([from, slot, state]) => (window as unknown as { __rec: Rec[] }).__rec.slice(from as number).filter((r) => r.slot === slot && (!state || r.state === state)), [from, slot, state] as const);
  const park = () => page.mouse.move(1270, 810);

  // ── 1 ── Desktop sidebar at 1280 px: layouts per toggle, frames, one-frame width
  console.error("motion:", "Sidebar toggle at 1280 px: layouts, frame times, width in one frame, content fade");
  await step("Sidebar toggle at 1280 px: layouts, frame times, width in one frame, content fade");
  await park();
  const toggles: { to: string; layouts: number; maxFrame: number; slowFrames: number }[] = [];
  for (let i = 0; i < 3; i++) {
    for (const to of ["rail", "full"]) {
      await page.evaluate(startFrames);
      const before = await layouts();
      await page.keyboard.press("ControlOrMeta+\\");
      await page.waitForTimeout(450);
      const after = await layouts();
      const frames = await page.evaluate(stopFrames);
      toggles.push({ to, layouts: after - before, maxFrame: Math.round(Math.max(...frames)), slowFrames: frames.filter((f) => f > 50).length });
    }
  }
  const sampleWidths = (ms: number) =>
    page.evaluate(
      (ms) =>
        new Promise<number[]>((resolve) => {
          const el = document.querySelector("aside")!;
          const out: number[] = [];
          const t0 = performance.now();
          const tick = () => {
            out.push(Math.round(el.getBoundingClientRect().width));
            if (performance.now() - t0 < ms) requestAnimationFrame(tick);
            else resolve(out);
          };
          tick();
        }),
      ms,
    );
  const feel: Record<string, unknown> = {};
  for (const to of ["rail", "full"]) {
    const widths = sampleWidths(500);
    await page.keyboard.press("ControlOrMeta+\\");
    feel[`${to}Content`] = await page.evaluate(() => {
      const el = document.querySelector("aside > div")!;
      const a = el.getAnimations().find((a) => (a as CSSAnimation).animationName === "enter");
      const effect = a?.effect as KeyframeEffect | undefined;
      const first = effect?.getKeyframes()[0] as Record<string, string> | undefined;
      return { duration: effect ? Number(effect.getComputedTiming().duration) : null, easing: first?.easing ?? null, from: first?.transform ?? null, opacity: first?.opacity ?? null, widthTransitionDuration: getComputedStyle(document.querySelector("aside")!).transitionDuration };
    });
    feel[`${to}Widths`] = [...new Set(await widths)];
  }
  metrics.sidebar = {
    toggles,
    layoutsMedian: { rail: median(toggles.filter((t) => t.to === "rail").map((t) => t.layouts)), full: median(toggles.filter((t) => t.to === "full").map((t) => t.layouts)) },
    maxFrameMs: Math.max(...toggles.map((t) => t.maxFrame)),
    slowFrames: toggles.reduce((n, t) => n + t.slowFrames, 0),
    ...feel,
  };
  const sb = metrics.sidebar as any;
  verdict("Sidebar toggle: at most 2 layouts (13 before)", sb.layoutsMedian.rail <= 2 && sb.layoutsMedian.full <= 2, sb.layoutsMedian);
  verdict("Sidebar toggle: no frame over 50 ms", sb.maxFrameMs <= 50, sb.maxFrameMs);
  verdict("Sidebar width changes in one frame (the widths seen are the two ends only)", sb.railWidths.length === 2 && sb.fullWidths.length === 2, { rail: sb.railWidths, full: sb.fullWidths });
  verdict("Expanding fades the labels in over 150 ms and slides them 8 px from the rail side", sb.fullContent.duration === 150 && sb.fullContent.easing === STRONG && sb.fullContent.opacity === "0" && /translate3d\(-8px/.test(sb.fullContent.from ?? ""), sb.fullContent);
  verdict("Collapsing only fades", sb.railContent.duration === 150 && sb.railContent.opacity === "0" && /translate3d\(0px, 0px/.test(sb.railContent.from ?? ""), sb.railContent);

  // ── 2 ── The resize handle's line
  console.error("motion:", "Resize handle: the line scales, it does not animate left or width");
  await step("Resize handle: the line scales, it does not animate left or width");
  const handleLine = page.getByRole("separator", { name: "Resize sidebar" }).locator("span");
  const line = () => handleLine.evaluate((el) => { const cs = getComputedStyle(el); return { property: cs.transitionProperty, duration: cs.transitionDuration, scale: cs.scale, width: cs.width, left: cs.left }; });
  await park();
  metrics.handleRest = await line();
  await page.getByRole("separator", { name: "Resize sidebar" }).hover();
  await page.waitForTimeout(300);
  metrics.handleHover = await line();
  await park();
  const hr = metrics.handleRest as any;
  verdict("Handle line: 3 px wide, scaled to 0.34 at rest, 1 on hover, transitions scale and color only", hr.width === "3px" && parseFloat(hr.scale) < 0.4 && parseFloat((metrics.handleHover as any).scale) === 1 && /scale/.test(hr.property) && !/left|width/.test(hr.property), { rest: metrics.handleRest, hover: metrics.handleHover });

  // ── 3 ── Button
  console.error("motion:", "Button: scale is transitioned, and the press passes through values");
  await step("Button: scale is transitioned, and the press passes through values");
  const add = page.getByRole("button", { name: "Add link" });
  metrics.buttonTransition = await add.evaluate((el) => { const cs = getComputedStyle(el); return { property: cs.transitionProperty, duration: cs.transitionDuration, timing: cs.transitionTimingFunction }; });
  const box = (await add.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const scales = page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const btn = [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.getAttribute("aria-label") === "Add link")!;
        const out: string[] = [];
        const t0 = performance.now();
        const tick = () => {
          out.push(getComputedStyle(btn).scale);
          if (performance.now() - t0 < 350) requestAnimationFrame(tick);
          else resolve(out);
        };
        tick();
      }),
  );
  await page.mouse.down();
  const seen = [...new Set(await scales)];
  await page.mouse.move(box.x - 40, box.y - 40);
  await page.mouse.up();
  metrics.buttonPressScales = seen;
  const bt = metrics.buttonTransition as any;
  verdict("Button transition-property includes scale, not transform, over 150 ms", /\bscale\b/.test(bt.property) && !/transform/.test(bt.property) && bt.duration.split(", ").every((d: string) => d === "0.15s"), bt);
  verdict("The press animates: at least 3 distinct scales on the way to 0.96", seen.length >= 3 && seen.at(-1) === "0.96", seen);

  // ── 4 ── ⌘K palette
  console.error("motion:", "⌘K: open and closed in the same frame, with no animation");
  await step("⌘K: open and closed in the same frame, with no animation");
  await park();
  await page.evaluate(() => {
    (window as any).__palette = new Promise((resolve) => {
      const onKey = (e: KeyboardEvent) => {
        if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey)) return;
        document.removeEventListener("keydown", onKey, true);
        requestAnimationFrame(() => {
          const c = document.querySelector<HTMLElement>('[role="dialog"]');
          const o = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]');
          resolve({ open: !!c, contentOpacity: c && getComputedStyle(c).opacity, contentAnims: c?.getAnimations().length, overlayOpacity: o && getComputedStyle(o).opacity, overlayAnims: o?.getAnimations().length });
        });
      };
      document.addEventListener("keydown", onKey, true);
      setTimeout(() => resolve({ open: false, timedOut: true }), 5000);
    });
  });
  await page.keyboard.press("ControlOrMeta+k");
  metrics.paletteOpen = await page.evaluate(() => (window as any).__palette);
  await page.getByRole("dialog", { name: "Commands" }).waitFor();
  await page.keyboard.press("Escape");
  metrics.paletteGoneRightAfterEscape = await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length === 0);
  const po = metrics.paletteOpen as any;
  verdict("⌘K: in the first frame after the key the palette is fully opaque with nothing animating", po.open && po.contentOpacity === "1" && po.contentAnims === 0 && po.overlayAnims === 0 && po.overlayOpacity === "1", po);
  verdict("Escape removes the palette at once", metrics.paletteGoneRightAfterEscape === true);

  // ── 5 ── A dialog, the row menu, the link panel, the selection bar
  console.error("motion:", "Dialog, row menu, link panel and selection bar on --ease-out-strong");
  await step("Dialog, row menu, link panel and selection bar on --ease-out-strong");
  let m = await mark();
  await page.getByRole("button", { name: "Link actions" }).first().click();
  await page.getByRole("menu").waitFor();
  await page.waitForTimeout(100);
  const menuOpen = (await since(m, "dropdown-menu-content", "open"))[0];
  metrics.rowMenu = menuOpen?.anims;
  verdict("Row menu: 150 ms on --ease-out-strong with a 4 px slide", menuOpen?.anims.some((a) => a.duration === 150 && a.easing === STRONG) ?? false, metrics.rowMenu);
  // The row's Delete opens an alert dialog; Escape cancels it, so nothing is deleted.
  m = await mark();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog").waitFor();
  const dialogOpen = (await since(m, "alert-dialog-content", "open"))[0];
  m = await mark();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(60);
  const dialogClose = (await since(m, "alert-dialog-content", "closed"))[0];
  await page.getByRole("alertdialog").waitFor({ state: "detached" });
  metrics.dialog = { open: dialogOpen?.anims, close: dialogClose?.anims };
  verdict("Dialog: opens in 200 ms and closes in 150 ms on --ease-out-strong", dialogOpen?.anims[0]?.duration === 200 && dialogOpen.anims[0].easing === STRONG && dialogClose?.anims[0]?.duration === 150 && dialogClose.anims[0].easing === STRONG, metrics.dialog);

  m = await mark();
  const firstBox = page.getByRole("checkbox", { name: /^Select / }).first();
  await firstBox.click();
  const bar = (await since(m, "toolbar"))[0];
  await firstBox.click();
  metrics.selectionBar = bar?.anims;
  verdict("Selection bar: 150 ms on --ease-out-strong", bar?.anims.some((a) => a.duration === 150 && a.easing === STRONG) ?? false, metrics.selectionBar);

  m = await mark();
  const title = (await api.library()).links[0]?.title as string;
  await page.getByText(title, { exact: true }).first().click();
  await page.getByRole("separator", { name: "Resize inspector" }).waitFor();
  const panel = (await since(m, "inspector"))[0];
  metrics.linkPanel = panel?.anims;
  verdict("Link panel: 150 ms on --ease-out-strong", panel?.anims.some((a) => a.duration === 150 && a.easing === STRONG) ?? false, metrics.linkPanel);
  await page.keyboard.press("Escape");

  // ── 6 ── Tooltips across the rail
  console.error("motion:", "Tooltips across the rail: the first animates, the next ones are instant-open with no animation");
  await step("Tooltips across the rail: the first animates, the next ones are instant-open with no animation");
  await park();
  await page.keyboard.press("ControlOrMeta+\\");
  await check("On the rail", async () => (await width()) === 48);
  const railButtons = page.locator("aside nav[aria-label=Library] button");
  m = await mark();
  for (let i = 0, n = Math.min(4, await railButtons.count()); i < n; i++) {
    await railButtons.nth(i).hover();
    await page.locator('[data-slot="tooltip-content"]').first().waitFor({ timeout: 3000 });
    await page.waitForTimeout(100);
  }
  await park();
  const tips = (await since(m, "tooltip-content")).filter((r) => r.state && r.state !== "closed");
  metrics.tooltips = tips.map((t) => ({ state: t.state, anims: t.anims }));
  verdict("Tooltips: the first is delayed-open and animates 150 ms on --ease-out-strong", tips[0]?.state === "delayed-open" && tips[0].anims.some((a) => a.duration === 150 && a.easing === STRONG), tips[0]);
  verdict("Tooltips: the next ones are instant-open with no animation", tips.length >= 2 && tips.slice(1).every((t) => t.state === "instant-open" && t.anims.length === 0), tips.slice(1));
  await page.keyboard.press("ControlOrMeta+\\");
  await check("Expanded again", async () => (await width()) > 100);

  // ── 7 ── Sheets at 390 px
  console.error("motion:", "Sheets at 390 px: 300 ms open, 200 ms close, drawer curve");
  await step("Sheets at 390 px: 300 ms open, 200 ms close, drawer curve");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.evaluate(installRecorder);
  // The slowest frame while the sheet opens, at 4x CPU throttle (the FAC-601 profile), five opens.
  const sheetButton = page.getByRole("button", { name: "Toggle sidebar" }).first();
  const slowest: number[] = [];
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  for (let i = 0; i < 5; i++) {
    await page.evaluate(startFrames);
    await sheetButton.click();
    await page.getByRole("dialog").waitFor();
    await page.waitForTimeout(700);
    slowest.push(Math.round(Math.max(...(await page.evaluate(stopFrames)))));
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.waitForTimeout(300);
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  metrics.sheetOpenSlowestFrameMsAt4xCpu = slowest;
  m = await mark();
  await sheetButton.click();
  await page.getByRole("dialog").waitFor();
  const sheetOpen = (await since(m, "sheet-content", "open"))[0];
  await shot("sheet-open-390");
  await page.waitForTimeout(450);
  m = await mark();
  await page.keyboard.press("Escape");
  const sheetClose = (await since(m, "sheet-content", "closed"))[0];
  await page.getByRole("dialog").waitFor({ state: "detached" });
  metrics.sheet = { open: sheetOpen?.anims, close: sheetClose?.anims };
  verdict("Sheet: opens in 300 ms on the drawer curve", sheetOpen?.anims.some((a) => a.duration === 300 && a.easing === DRAWER) ?? false, sheetOpen?.anims);
  verdict("Sheet: closes in 200 ms on the drawer curve", sheetClose?.anims.some((a) => a.duration === 200 && a.easing === DRAWER) ?? false, sheetClose?.anims);

  // ── 8 ── Reduced motion
  console.error("motion:", "Reduced motion: pulses play once, spinners keep turning, scrolling is not smooth");
  await step("Reduced motion: pulses play once, spinners keep turning, scrolling is not smooth");
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.reload();
  await page.emulateMedia({ reducedMotion: "reduce" });
  metrics.reducedMotion = await page.evaluate(() => {
    const read = (cls: string) => {
      const el = document.createElement("div");
      el.className = cls;
      document.body.append(el);
      const cs = getComputedStyle(el);
      const out = { duration: cs.animationDuration, iterations: cs.animationIterationCount, name: cs.animationName };
      el.remove();
      return out;
    };
    return { pulse: read("animate-pulse"), spin: read("animate-spin"), scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior };
  });
  const rm = metrics.reducedMotion as any;
  verdict("Reduced motion: a pulse plays once", rm.pulse.iterations === "1", rm.pulse);
  verdict("Reduced motion: a spinner keeps turning at 1 s", rm.spin.iterations === "infinite" && rm.spin.duration === "1s", rm.spin);
  verdict("Reduced motion: scroll-behavior is auto", rm.scrollBehavior === "auto", rm.scrollBehavior);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  metrics.motionPreference = await page.evaluate(() => {
    const el = document.createElement("div");
    el.className = "animate-pulse";
    document.body.append(el);
    const cs = getComputedStyle(el);
    const out = { iterations: cs.animationIterationCount, duration: cs.animationDuration };
    el.remove();
    return out;
  });
  verdict("Without the preference a pulse still loops", (metrics.motionPreference as any).iterations === "infinite", metrics.motionPreference);

  await note("motion-metrics", { baseline, commit: process.env.MOTION_COMMIT ?? null, metrics, verdicts });
  console.log(JSON.stringify({ baseline, sidebar: { layoutsMedian: sb.layoutsMedian, maxFrameMs: sb.maxFrameMs, slowFrames: sb.slowFrames }, verdicts: verdicts.map((v) => `${v.ok ? "ok  " : "FAIL"} ${v.name}`) }, null, 2));
  if (!baseline) for (const v of verdicts) await check(v.name, () => v.ok);
}) satisfies Journey;

