// Helpers shared by journeys (FAC-576). Import them with `from "../scripts/helpers"`.
//   widthSweep(ctx, name)           resize to 1280, 390 and 320, wait for the page to settle, check there is no horizontal
//                                   overflow, and save a screenshot at each width
//   settle(page)                    wait for animations to finish (a dialog closing, a drawer sliding in) instead of a sleep
//   installExtensionBridge(page, f) inject a fake extension bridge and keep GitHub off the network
//   connectExtension(page, mode)    check the page is signed in, hand the fake its mode, reload; { openBrowser } opens Browser
//   onlyLibrary(page)               an address the app doesn't know shows the library and nothing of the operations web
// The functions marked "in the page" are serialised by Playwright and run in Chromium: they use nothing from this file.
import type { Page } from "playwright-core";
import type { JourneyContext } from "./journey";

/** Desktop, phone and the narrowest phone still in use. */
export const WIDTHS = [1280, 390, 320] as const;

export function endInView(el: Element) {
  const { left, bottom, right } = el.getBoundingClientRect();
  return el.scrollWidth <= el.clientWidth && right <= innerWidth && el.contains(document.elementFromPoint(left + 2, bottom - 2));
}

type Overflow = { viewport: number; scrollWidth: number; offenders: string[] };

/** In the page: how wide the document is against the viewport, and which elements reach past the right edge. */
export function measureOverflow(): Overflow {
  const viewport = window.innerWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  const offenders: string[] = [];
  if (scrollWidth > viewport) {
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      // A fixed element that sits off-screen (a closed drawer) does not widen the document.
      if (r.width === 0 || r.right <= viewport + 1 || getComputedStyle(el).position === "fixed") continue;
      const label = el.getAttribute("aria-label");
      offenders.push(el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "") + (label ? `[aria-label="${label}"]` : ""));
      if (offenders.length === 10) break;
    }
  }
  return { viewport, scrollWidth, offenders };
}

/** In the page: fonts loaded, every finite animation finished, two frames painted; gives up after `timeout` ms. */
export async function waitForQuiet(timeout: number) {
  const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
  const quiet = (async () => {
    await document.fonts.ready;
    // An overlay can finish before its content starts, so look again until nothing is running.
    for (let i = 0; i < 5; i++) {
      const running = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity);
      if (!running.length) break;
      await Promise.allSettled(running.map((a) => a.finished));
    }
    await frame();
    await frame();
  })();
  let timer: ReturnType<typeof setTimeout>;
  await Promise.race([quiet, new Promise((done) => (timer = setTimeout(done, timeout)))]);
  clearTimeout(timer!);
}

/**
 * Waits for what a dialog, drawer or popover is doing to end: use it before a screenshot or a measurement instead of
 * `waitForTimeout`. A spinner that never ends is ignored. After `timeout` (2 s) it returns anyway.
 */
export async function settle(page: Page, timeout = 2000) {
  await page.evaluate(waitForQuiet, timeout);
}

type SweepContext = Pick<JourneyContext, "page" | "check" | "shot" | "note">;

/**
 * At each width: resize, settle, measure, save `<name>-<width>.png`, and check the document is no wider than the viewport
 * (one pixel of rounding allowed). When it is, the measurement and the offending elements go to `<name>-<width>-overflow.json`.
 * The viewport is restored afterwards, whether or not a width failed.
 */
export async function widthSweep(ctx: SweepContext, name: string, opts: { widths?: readonly number[]; height?: number } = {}) {
  const { page } = ctx;
  const { widths = WIDTHS, height = 820 } = opts;
  const before = page.viewportSize();
  const measured: Overflow[] = [];
  try {
    for (const width of widths) {
      await page.setViewportSize({ width, height });
      await settle(page);
      const m = await page.evaluate(measureOverflow);
      measured.push(m);
      const fits = m.scrollWidth <= m.viewport + 1;
      if (!fits) await ctx.note(`${name}-${width}-overflow`, m);
      await ctx.shot(`${name}-${width}`);
      await ctx.check(
        `${name}: no horizontal overflow at ${width}px`,
        () => {
          // The message is what the journey report and the CI log show.
          if (!fits) throw new Error(`the document is ${m.scrollWidth}px wide in a ${m.viewport}px viewport${m.offenders.length ? `; reaching past the edge: ${m.offenders.join(", ")}` : ""}`);
          return true;
        },
        { timeout: 500 }, // measured and settled already: do not poll for 15 s
      );
    }
  } finally {
    if (before) {
      await page.setViewportSize(before);
      // What changes with the width (a sheet that becomes a docked panel) is on the page twice until it ends.
      await settle(page);
    }
  }
  return measured;
}

/** Fakes of the extension bridge read their mode from sessionStorage `fakeBridge` and log opens in `fakeOpenLog`. */
export type BridgeMode = { protocol: number } & Record<string, unknown>;

/** In the page: stores the fake's mode (null: no extension) and clears the log of opened tabs. */
export function storeBridgeMode(mode: BridgeMode | null) {
  sessionStorage.removeItem("fakeOpenLog");
  if (mode) sessionStorage.setItem("fakeBridge", JSON.stringify(mode));
  else sessionStorage.removeItem("fakeBridge");
}

/** In the page: the status of the library request the signed-in page would make. */
export const libraryStatus = () => fetch("/api/library").then((r) => r.status);

/**
 * Injects a fake extension bridge into every page load. The Connect screen asks GitHub for the expected extension release,
 * and a journey must not reach the internet (CI runs it), so that call is answered 404 here; a journey that needs another
 * answer registers its own route afterwards.
 */
export async function installExtensionBridge(page: Page, bridge: () => void) {
  await page.addInitScript(bridge);
  await page.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, body: "{}" }));
}

/**
 * Puts the page in front of an extension: checks it is signed in as Demo A, stores the fake's `mode` and reloads so the
 * bridge starts with it. `mode.protocol` is `PROTOCOL_VERSION` from `@linklog/browser-protocol` for the current extension,
 * never a literal. `null` means no extension. `openBrowser` also opens the Browser view.
 */
export async function connectExtension(page: Page, mode: BridgeMode | null, opts: { openBrowser?: boolean } = {}) {
  if (mode && typeof mode.protocol !== "number") throw new Error("mode.protocol is required: pass PROTOCOL_VERSION from @linklog/browser-protocol");
  const status = await page.evaluate(libraryStatus);
  if (status !== 200) throw new Error(`The page is not signed in as Demo A (GET /api/library → ${status}). Run the journey through verify.ts run.`);
  await page.evaluate(storeBridgeMode, mode);
  await page.reload();
  if (opts.openBrowser) await page.getByRole("button", { name: /^Browser/ }).click();
}

/** The page is the library, as at any address the app doesn't know, and holds nothing to run the server with. */
export async function onlyLibrary(page: Page) {
  if (!(await page.getByRole("button", { name: "Add link" }).first().isVisible())) return false;
  return (await page.getByText(/^(Admin|Linklog operations|Usage and costs|Open alerts)$/).count()) === 0;
}

/** The Activity panel: beside the sidebar on a wide window, in a sheet on a narrow one. */
export const activityOf = (page: Page) => page.getByRole("region", { name: "Activity", exact: true });

/** Opens Activity from the sidebar, which is a drawer on a phone, or leaves it open. */
export async function openActivity(page: Page) {
  const panel = activityOf(page);
  if (!(await panel.isVisible())) {
    const button = page.locator("[data-activity]");
    if (page.viewportSize()!.width < 768) await page.getByRole("button", { name: "Toggle sidebar" }).click();
    await button.click();
    await panel.waitFor();
  }
  return panel;
}

/** Closes Activity as a keyboard user does: Escape inside it. The page around a docked panel has its own Escape. */
export async function closeActivity(page: Page) {
  const panel = activityOf(page);
  // After a resize across 1100 px the sheet is still sliding out beside the docked panel.
  await panel.nth(1).waitFor({ state: "detached" });
  const close = panel.getByRole("button", { name: "Close activity" });
  await close.focus();
  // A row that had the focus shows its title in a tooltip, and an open tooltip takes the first Escape.
  await page.locator('[data-slot="tooltip-content"]').first().waitFor({ state: "detached" });
  await close.press("Escape");
  await panel.waitFor({ state: "hidden" });
}

/** The row of a run in Activity, by how its text starts; opened if it was not. */
export async function openRun(page: Page, name: RegExp) {
  const run = activityOf(page).locator("button[aria-expanded]").filter({ hasText: name }).first();
  await run.waitFor();
  if ((await run.getAttribute("aria-expanded")) !== "true") await run.click();
  return run;
}

/** Opens a section of the Settings window from its list, which a phone shows on its own. */
export async function openSection(page: Page, name: "Account" | "Usage" | "Browser" | "API keys" | "Slack" | "Send feedback") {
  await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: new RegExp(`^${name}`) }).click();
  await page.getByRole("region", { name, exact: true }).waitFor();
}
