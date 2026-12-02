// panel-loading-state (FAC-600 slice 3 QA, Designer's three fixes): the link panel loads its own details.
//   (a) a load error shows once, only in the Auto-tag section;  (b) Retry is the link-style button;
//   (c) skeletons appear only after 200 ms: a fast load shows no skeleton flash, a throttled one shows them after ~200 ms.
// Runs at 1280 and 390 px with a capture of each state. The network is throttled by delaying `GET /api/links/:id/details`
// (the only request the panel adds), so the library itself loads at full speed. Needs the perf seed and a PR build with details.
import type { Journey } from "../scripts/journey";

const SLOW_MS = 2500;

export default (async ({ page, step, check, shot, note }) => {
  const rowsLoc = page.locator("[data-pick-id]");
  const loading = page.getByRole("status", { name: "Loading details" });
  const error = page.getByText("Couldn't load the details.");
  const waitRows = async () => {
    await page.waitForSelector("[data-pick-id]");
    let last = -1;
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(250);
      const n = await rowsLoc.count();
      if (n === last) return;
      last = n;
    }
  };
  const topIds = async () => (await rowsLoc.evaluateAll((els) => els.slice(0, 8).map((e) => e.getAttribute("data-pick-id")!)));
  const delayDetails = async (mode: number | "fail") => {
    await page.unroute("**/api/links/*/details").catch(() => {});
    const state = { failing: mode === "fail" };
    await page.route("**/api/links/*/details", async (route) => {
      if (state.failing) return route.fulfill({ status: 500, body: "{}" });
      const started = Date.now();
      const res = await route.fetch();
      if (typeof mode === "number" && mode > 0) await new Promise((r) => setTimeout(r, Math.max(0, mode - (Date.now() - started))));
      return route.fulfill({ response: res });
    });
    return state;
  };
  const fresh = async (mode: number | "fail", settle = true) => {
    const state = await delayDetails(mode);
    await page.reload(); // an empty cache: nothing read before
    await waitRows();
    // The page has finished its own work (the list's first render): the claim is about opening a panel on an idle page.
    if (settle) await page.waitForTimeout(2500);
    await page.evaluate(() => {
      const w = window as any;
      // req: when the page issues the details request (the query and the 200 ms timer start in the same effect);
      // first: when a skeleton first exists in the DOM; frames: animation frames that ran with a skeleton in the DOM.
      w.__t = { req: null as number | null, first: null as number | null, seen: 0, frames: 0 };
      const skeleton = () => document.querySelector('[role=status][aria-label="Loading details"]');
      const fetch0 = window.fetch.bind(window);
      window.fetch = (...a: Parameters<typeof fetch>) => {
        if (String(a[0] instanceof Request ? a[0].url : a[0]).includes("/details")) w.__t.req ??= Date.now();
        return fetch0(...a);
      };
      new MutationObserver(() => { if (skeleton()) { w.__t.first ??= Date.now(); w.__t.seen++; } }).observe(document.body, { subtree: true, childList: true, attributes: true });
      const tick = () => { if (skeleton()) w.__t.frames++; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    return state;
  };
  // Open a row, then the Analysis tab as soon as it exists (Radix opens a tab on mousedown), so the time to the first
  // skeleton is measured from opening the panel, not from a slow tab click.
  const openAnalysis = async (id: string) => {
    await page.evaluate((id) => {
      (document.querySelector(`[data-pick-id="${id}"] p`) as HTMLElement).click();
    }, id);
    await page.evaluate(() => new Promise<void>((res) => {
      const tick = () => {
        const tab = [...document.querySelectorAll("[role=tab]")].find((e) => e.textContent?.trim() === "Analysis") as HTMLElement | undefined;
        if (!tab) return void requestAnimationFrame(tick);
        tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        res();
      };
      tick();
    }));
  };
  const timing = async () => {
    const t = await page.evaluate(() => (window as any).__t as { req: number | null; first: number | null; seen: number; frames: number });
    return { afterMs: t.first === null || t.req === null ? null : t.first - t.req, seen: t.seen, frames: t.frames };
  };
  const out: Record<string, unknown> = {};

  await page.waitForSelector("[data-pick-id]");
  await check("This build loads details on demand", () => page.evaluate(async () => {
    const r = await fetch("/api/library", { headers: { "x-linklog-rows": "compact" } });
    const j = (await r.json()) as { links: { tags: unknown[] }[] };
    return Array.isArray(j.links.find((l) => l.tags.length)?.tags[0]);
  }));

  for (const w of [1280, 390] as const) {
    await step(`${w}px: fast load, throttled load, failed load`);
    await page.setViewportSize({ width: w, height: w === 390 ? 844 : 820 });

    // (c) a quick load never shows a skeleton.
    const quick = await fresh(0);
    let ids = await topIds();
    await openAnalysis(ids[0]!);
    await page.getByRole("button", { name: "Re-evaluate" }).waitFor();
    await page.waitForTimeout(900);
    const fast = await timing();
    await shot(`fast-${w}`);
    out[`fast-${w}`] = fast;
    await note(`fast-${w}`, fast);
    await check(`${w}px: a fast load shows no skeleton, not even for a frame (${JSON.stringify(fast)})`, () => fast.seen === 0 && fast.frames === 0);
    await check(`${w}px: …and the details are there`, async () => (await page.getByText(/Not auto-tagged yet\.|%/).count()) > 0);

    // Observation, not a claim: the same open in the first moments after the library rendered (main thread busy).
    const busy = await fresh(0, false);
    ids = await topIds();
    await openAnalysis(ids[0]!);
    await page.getByRole("button", { name: "Re-evaluate" }).waitFor();
    await page.waitForTimeout(1500);
    out[`fast-while-busy-${w}`] = await timing();
    void busy;

    // (c) a throttled load shows the skeletons after ~200 ms.
    const slowState = await fresh(SLOW_MS);
    ids = await topIds();
    await openAnalysis(ids[1]!);
    await loading.first().waitFor({ timeout: 6_000 });
    await page.waitForTimeout(150);
    const slow = await timing();
    await shot(`skeleton-${w}`);
    out[`skeleton-${w}`] = slow;
    await check(`${w}px: the skeletons appear after about 200 ms (${slow.afterMs} ms after the page asked for the details)`, () => slow.afterMs !== null && slow.afterMs >= 190 && slow.afterMs < 600);
    await check(`${w}px: one skeleton in Auto-tag and one in Lenses`, async () => (await loading.count()) === 2);
    await check(`${w}px: nothing says "none yet" while loading`, async () => (await page.getByText("No lenses applied yet.").count()) + (await page.getByText("Not auto-tagged yet.").count()) === 0);
    await loading.first().waitFor({ state: "detached", timeout: 10_000 });
    await check(`${w}px: the details replace the skeletons`, async () => (await page.getByText(/Not auto-tagged yet\.|%/).count()) > 0);
    await shot(`loaded-${w}`);

    if (w === 1280) {
      // Switching to another link restarts the delay for that link: still no skeleton before ~200 ms.
      await page.evaluate(() => { const t = (window as any).__t; t.first = null; t.seen = 0; });
      await page.evaluate(() => { (window as any).__t.req = null; });
      await page.evaluate((id) => (document.querySelector(`[data-pick-id="${id}"] p`) as HTMLElement).click(), ids[2]!);
      await loading.first().waitFor({ timeout: 6_000 });
      const sw = await timing();
      out["switch-1280"] = sw;
      await check(`1280px: switching to another link: skeletons after about 200 ms too (${sw.afterMs} ms)`, () => sw.afterMs !== null && sw.afterMs >= 190 && sw.afterMs < 600);
      await loading.first().waitFor({ state: "detached", timeout: 10_000 });
    }

    // (a) + (b) a failed load.
    const state = await fresh("fail");
    ids = await topIds();
    await openAnalysis(ids[3]!);
    await error.first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(400);
    const errors = await error.count();
    const inAuto = await page.locator("section", { has: page.getByRole("heading", { name: /^Auto-tag$/i }) }).getByText("Couldn't load the details.").count();
    const inLenses = await page.locator("section", { has: page.getByRole("heading", { name: /^Lenses$/i }) }).getByText("Couldn't load the details.").count();
    await check(`${w}px: the error shows once (${errors})`, () => errors === 1);
    await check(`${w}px: …in the Auto-tag section only (Auto-tag ${inAuto}, Lenses ${inLenses})`, () => inAuto === 1 && inLenses === 0);
    await check(`${w}px: Lenses shows no skeleton and no "none yet" text beside the error`, async () => (await loading.count()) === 0 && (await page.getByText("No lenses applied yet.").count()) === 0);
    const retry = page.locator("section", { has: page.getByRole("heading", { name: /^Auto-tag$/i }) }).getByRole("button", { name: "Retry", exact: true });
    const style = await retry.evaluate((el) => { const s = getComputedStyle(el); return { background: s.backgroundColor, border: s.borderTopWidth, classes: el.className }; });
    out[`retry-${w}`] = { background: style.background, border: style.border };
    await check(`${w}px: Retry is the link-style button (no fill, no border, primary text, underline on hover)`, () => style.background === "rgba(0, 0, 0, 0)" && style.border === "0px" && /text-primary/.test(style.classes) && /underline-offset-4/.test(style.classes) && /hover:underline/.test(style.classes));
    await retry.hover();
    await check(`${w}px: hovering Retry underlines it`, async () => (await retry.evaluate((el) => getComputedStyle(el).textDecorationLine)).includes("underline"));
    await shot(`error-${w}`);
    state.failing = false;
    await retry.click();
    await check(`${w}px: Retry loads the details and the error goes`, async () => (await error.count()) === 0 && (await page.getByText(/Not auto-tagged yet\.|%/).count()) > 0, { timeout: 15_000 });
    await shot(`retried-${w}`);
  }
  await page.unroute("**/api/links/*/details").catch(() => {});
  await page.setViewportSize({ width: 1280, height: 820 });
  await note("loading-state", out);
}) satisfies Journey;
