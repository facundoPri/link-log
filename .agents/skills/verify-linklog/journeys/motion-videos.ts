// motion-videos: records one short video per animation changed by FAC-604 (PR #113), so QA and the Designer can compare
// "before" (origin/main a04e238) and "after" (the PR head) with the same steps, viewport and data.
// Each clip is its own browser context and video (`<label>__<clip>__<rate>x.webm`) plus `clips-<label>-<rate>x.json` with
// the trim window of the action in that video and, for small details (button press, resize handle), a crop box.
//   QA_LABEL=before|after   names the files            QA_RATE=1|0.25   page animation speed (CDP Animation.setPlaybackRate)
// Run with the perf seed (scripts/seed-perf-library.ts --content 5). A red ring follows the pointer in every clip (the
// recording does not show the real cursor). After every clip a probe checks that nothing is left behind: no open dialog,
// menu or overlay, a body that takes pointer events, and the toolbar button still clickable (no ghost element).
// Reduced-motion clips run only at rate 1; they also write `reduced-motion-<label>.json` with the live animations.
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Page } from "playwright-core";
import type { Journey } from "../scripts/journey";

const LABEL = process.env.QA_LABEL ?? "run";
const RATE = Number(process.env.QA_RATE ?? 1);

const CURSOR = `(() => {
  const mk = () => {
    const d = document.createElement("div");
    d.id = "qa-cursor";
    d.style.cssText = "position:fixed;left:-50px;top:-50px;width:20px;height:20px;margin:-10px 0 0 -10px;border-radius:50%;border:2px solid #e11d48;background:transparent;pointer-events:none;z-index:2147483647;transition:none";
    document.documentElement.append(d);
    addEventListener("mousemove", (e) => { d.style.left = e.clientX + "px"; d.style.top = e.clientY + "px"; }, true);
    addEventListener("mousedown", () => { d.style.background = "rgba(225,29,72,.4)"; d.style.width = d.style.height = "14px"; d.style.margin = "-7px 0 0 -7px"; }, true);
    addEventListener("mouseup", () => { d.style.background = "transparent"; d.style.width = d.style.height = "20px"; d.style.margin = "-10px 0 0 -10px"; }, true);
  };
  if (document.documentElement) mk(); else addEventListener("DOMContentLoaded", mk);
})();`;

type Crop = { x: number; y: number; w: number; h: number };
type Clip = { closeMs?: number; name: string; file: string; width: number; height: number; reduced: boolean; rate: number; startMs: number; endMs: number; crop?: Crop; error?: string; probe?: unknown };
type Ctl = { wait: (ms: number) => Promise<void>; begin: () => void; end: () => void; clip: Clip; page: Page };

export default (async ({ page, api, fixture, step, check, note }) => {
  const dir = dirname(dirname(await page.video()!.path()));
  const tmp = join(dir, ".clips");
  mkdirSync(tmp, { recursive: true });
  const browser = page.context().browser()!;
  const cookies = await page.context().cookies();
  const clips: Clip[] = [];
  const reducedInfo: Record<string, unknown> = {};

  await page.setViewportSize({ width: 1280, height: 820 });
  const firstTitle = (await api.library()).links[0]?.title as string;
  await check("The perf seed is loaded (a library with many links)", async () => (await api.library()).links.length >= 100);

  // Three links that can never be extracted: extracting them fails and shows the result card.
  const broken = ["gone", "nowhere", "pdf"].map((n) => fixture(n, "x"));
  for (const url of broken) await api.send("POST", "/links", { url });
  const brokenLinks = await check("API: the three broken links settled", async () => {
    const found = await Promise.all(broken.map((u) => api.link(u)));
    return found.every((l) => l && !l.processing) && found;
  }, { timeout: 60_000 });

  /** One clip: own context and video. `body` calls `begin()` right before the action and `end()` after it. */
  async function clip(name: string, opts: { w?: number; h?: number; reduced?: boolean; plain?: boolean; setup?: (p: Page) => Promise<void> }, body: (c: Ctl) => Promise<void>) {
    const w = opts.w ?? 1280;
    const h = opts.h ?? 820;
    const reduced = !!opts.reduced;
    const c: Clip = { name, file: `${LABEL}__${name}__${RATE}x.webm`, width: w, height: h, reduced, rate: RATE, startMs: 0, endMs: 0 };
    const vdir = join(tmp, name);
    const context = await browser.newContext({ viewport: { width: w, height: h }, recordVideo: { dir: vdir, size: { width: w, height: h } }, reducedMotion: reduced ? "reduce" : "no-preference" });
    await context.addCookies(cookies);
    await context.addInitScript(CURSOR);
    const t0 = Date.now();
    const p = await context.newPage();
    await p.route("https://api.github.com/**", (r) => r.fulfill({ status: 404, body: "{}" }));
    try {
      await opts.setup?.(p);
      if (!opts.setup) await p.goto(page.url().split("/").slice(0, 3).join("/"));
      if (!opts.plain) await p.getByText(firstTitle, { exact: true }).first().waitFor({ timeout: 30_000 });
      if (RATE !== 1) {
        const cdp = await context.newCDPSession(p);
        await cdp.send("Animation.enable");
        await cdp.send("Animation.setPlaybackRate", { playbackRate: RATE });
      }
      await p.mouse.move(640, 410);
      await p.waitForTimeout(1200); // pre-roll: the page is long loaded and still when the action starts
      let began = false;
      const ctl: Ctl = {
        page: p,
        clip: c,
        wait: (ms) => p.waitForTimeout(ms / RATE),
        begin: () => { began = true; c.startMs = Date.now() - t0; },
        end: () => { c.endMs = Date.now() - t0; },
      };
      await body(ctl);
      if (!began) throw new Error("the clip never called begin()");
      if (!c.endMs) ctl.end();
      // The probe: nothing left behind, and the toolbar button is still reachable (trial click: no ghost element on top).
      await p.waitForTimeout(400 / RATE);
      let reachable = true;
      if (!opts.plain) await p.getByRole("button", { name: "Toggle sidebar" }).first().click({ trial: true, timeout: 2500 }).catch(() => (reachable = false));
      c.probe = {
        reachable,
        ...(await p.evaluate(() => ({
          openPopups: document.querySelectorAll('[role=dialog],[role=alertdialog],[role=menu],[role=tooltip],[data-slot$="-overlay"]').length,
          bodyPointerEvents: document.body.style.pointerEvents || "auto",
          bodyOverflow: document.body.style.overflow || "",
          bodyPaddingRight: document.body.style.paddingRight || "",
          finiteAnimationsRunning: document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity).map((a) => ((a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? "?") + "@" + ((a.effect as KeyframeEffect | null)?.target as Element | null)?.tagName),
        }))),
      };
      c.closeMs = Date.now() - t0;
    } catch (e) {
      c.error = String((e as Error).message).split("\n")[0];
    } finally {
      await context.close().catch(() => {});
      const webm = [...new Bun.Glob("*.webm").scanSync({ cwd: vdir })][0];
      if (webm) renameSync(join(vdir, webm), join(dir, c.file));
      rmSync(vdir, { recursive: true, force: true });
      clips.push(c);
      console.log(`${c.error ? "ERR " : "ok  "} ${name} ${RATE}x ${c.error ?? JSON.stringify(c.probe)}`);
    }
  }

  const rowCheckbox = (p: Page) => p.getByRole("checkbox", { name: /^Select (?!all )/ }).first(); // a row, not "Select all"
  const toggle = (p: Page) => p.getByRole("button", { name: "Toggle sidebar" }).first();
  const centerOf = async (p: Page, loc: ReturnType<Page["locator"]>) => {
    const b = (await loc.boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2, box: b };
  };
  const dragSidebar = async (p: Page, toX: number, ctl: Ctl) => {
    const sep = p.getByRole("separator", { name: "Resize sidebar" });
    const { x, y } = await centerOf(p, sep);
    await p.mouse.move(x, y, { steps: 6 });
    await p.mouse.down();
    await p.mouse.move(toX, y, { steps: 14 });
    await ctl.wait(300);
    await p.mouse.up();
  };

  // ── 1 ── Desktop sidebar at 1280 px: click, keyboard, fast double toggle, drag
  await step("1. Sidebar toggle at 1280 px: click, ⌘\\, two fast toggles");
  await clip("sidebar-click", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await toggle(p).click();
    await wait(800);
    await toggle(p).click();
    await wait(800);
    await toggle(p).click();
    await wait(90);
    await toggle(p).click(); // interruption: back to expanded before the first toggle settled
    await wait(900);
    await p.keyboard.press("ControlOrMeta+\\");
    await wait(800);
    await p.keyboard.press("ControlOrMeta+\\");
    await wait(800);
    end();
  });
  await step("1b. Sidebar by drag: past 120 px collapses, drag right expands, resize inside the range");
  await clip("sidebar-drag", {}, async (ctl) => {
    const { page: p, wait, begin, end } = ctl;
    begin();
    await dragSidebar(p, 90, ctl); // below 120: collapses to the rail
    await wait(800);
    const sep = p.getByRole("separator", { name: "Resize sidebar" });
    const { x, y } = await centerOf(p, sep);
    await p.mouse.move(x, y, { steps: 4 });
    await p.mouse.down();
    await p.mouse.move(240, y, { steps: 14 }); // drag right from the rail: expands
    await wait(300);
    await p.mouse.up();
    await wait(800);
    await dragSidebar(p, 180, ctl); // resize inside the range
    await wait(600);
    end();
  });

  // ── 2 ── Sheets at 390 px
  await step("2. Sheets at 390 px: sidebar, narrow link panel, Activity");
  await clip("sheet-sidebar", { w: 390, h: 844 }, async ({ page: p, wait, begin, end }) => {
    begin();
    await toggle(p).click();
    await wait(800);
    await p.keyboard.press("Escape");
    await wait(600);
    await toggle(p).click(); // interruption: close while it is still opening
    await wait(90);
    await p.keyboard.press("Escape");
    await wait(700);
    await toggle(p).click();
    await wait(800);
    await p.mouse.click(380, 400); // tap the backdrop
    await wait(600);
    end();
  });
  await clip("sheet-link-panel", { w: 390, h: 844 }, async ({ page: p, wait, begin, end }) => {
    begin();
    await p.getByText(firstTitle, { exact: true }).first().click();
    await p.getByRole("dialog").waitFor();
    await wait(900);
    await p.keyboard.press("Escape");
    await wait(600);
    await p.getByText(firstTitle, { exact: true }).first().click(); // interruption
    await wait(100);
    await p.keyboard.press("Escape");
    await wait(700);
    end();
  });
  await clip("sheet-activity", { w: 390, h: 844 }, async ({ page: p, wait, begin, end }) => {
    begin();
    await toggle(p).click();
    await p.getByRole("dialog").waitFor();
    await wait(700);
    await p.getByRole("dialog").getByRole("button", { name: /^Activity/ }).click();
    await p.getByRole("dialog", { name: "Activity" }).waitFor();
    await wait(900);
    await p.keyboard.press("Escape");
    await wait(700);
    end();
  });

  // ── 3 ── ⌘K palette
  await step("3. ⌘K palette: open, close, open and close in a blink");
  await clip("palette", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await p.keyboard.press("ControlOrMeta+k");
    await wait(900);
    await p.keyboard.press("Escape");
    await wait(700);
    await p.keyboard.press("ControlOrMeta+k");
    await wait(60);
    await p.keyboard.press("Escape");
    await wait(700);
    await p.keyboard.press("ControlOrMeta+k");
    await wait(700);
    await p.keyboard.press("Escape");
    await wait(600);
    end();
  });

  // ── 4 ── Button press feedback
  await step("4. Button press: Add link held down and released");
  await clip("button-press", {}, async ({ page: p, wait, begin, end, clip: c }) => {
    const add = p.getByRole("button", { name: "Add link" });
    const { x, y, box } = await centerOf(p, add);
    c.crop = { x: Math.max(0, Math.round(box.x - 90)), y: Math.max(0, Math.round(box.y - 40)), w: Math.round(box.width + 180), h: Math.round(box.height + 80) };
    await p.mouse.move(x, y, { steps: 5 });
    await wait(500);
    begin();
    await p.mouse.down();
    await wait(900);
    await p.mouse.move(x, y + 90, { steps: 2 }); // release off the button: no dialog
    await p.mouse.up();
    await wait(900);
    await p.mouse.move(x, y, { steps: 2 });
    await p.mouse.down(); // a quick tap, three times
    await wait(60);
    await p.mouse.move(x, y + 90);
    await p.mouse.up();
    await wait(600);
    end();
  });

  // ── 5 ── Tooltips across the rail
  await step("5. Tooltips across the rail: first one, then the next icons");
  await clip("tooltips-rail", {}, async ({ page: p, wait, begin, end }) => {
    await p.keyboard.press("ControlOrMeta+\\");
    await p.locator("aside nav[aria-label=Library] button").first().waitFor();
    await p.waitForTimeout(1500 / RATE);
    const rail = p.locator("aside nav[aria-label=Library] button");
    const n = Math.min(5, await rail.count());
    begin();
    for (let i = 0; i < n; i++) {
      const { x, y } = await centerOf(p, rail.nth(i));
      await p.mouse.move(x, y, { steps: 6 });
      await p.locator('[data-slot="tooltip-content"]').first().waitFor({ timeout: 4000 });
      await wait(450);
    }
    await p.mouse.move(700, 500, { steps: 6 });
    await wait(600);
    // back to the top icon, wait for the delayed-open one again
    const { x, y } = await centerOf(p, rail.nth(0));
    await p.mouse.move(x, y, { steps: 6 });
    await wait(900);
    await p.mouse.move(700, 500, { steps: 6 });
    await wait(500);
    end();
  });

  // ── 6 ── Dialogs, menus and popovers
  await step("6. Dialog, alert dialog, row menu, popover");
  await clip("dialog", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await p.getByRole("button", { name: "Add link" }).click();
    await p.getByRole("dialog").waitFor();
    await wait(800);
    await p.keyboard.press("Escape");
    await wait(600);
    await p.getByRole("button", { name: "Add link" }).click(); // interruption
    await wait(90);
    await p.keyboard.press("Escape");
    await wait(700);
    end();
  });
  await clip("alert-dialog", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await p.getByRole("button", { name: "Link actions" }).first().click();
    await p.getByRole("menu").waitFor();
    await wait(500);
    await p.getByRole("menuitem", { name: "Delete" }).click();
    await p.getByRole("alertdialog").waitFor();
    await wait(900);
    await p.keyboard.press("Escape"); // cancel: nothing is deleted
    await wait(700);
    end();
  });
  await clip("row-menu", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await p.getByRole("button", { name: "Link actions" }).first().click();
    await p.getByRole("menu").waitFor();
    await wait(800);
    await p.keyboard.press("Escape");
    await wait(600);
    await p.getByRole("button", { name: "Link actions" }).first().click(); // interruption
    await wait(70);
    await p.keyboard.press("Escape");
    await wait(700);
    end();
  });
  await clip("popover", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await p.getByRole("button", { name: "Filter" }).click();
    await wait(900);
    await p.keyboard.press("Escape");
    await wait(600);
    await p.getByRole("button", { name: "Filter" }).click(); // interruption
    await wait(70);
    await p.keyboard.press("Escape");
    await wait(700);
    end();
  });

  // ── 7 ── Selection bar
  await step("7. Selection bar appears and disappears");
  await clip("selection-bar", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await rowCheckbox(p).click();
    await p.getByLabel("Selected link actions").waitFor();
    await wait(900);
    await rowCheckbox(p).click();
    await wait(800);
    await rowCheckbox(p).click(); // interruption: select and deselect in a blink
    await wait(70);
    await rowCheckbox(p).click();
    await wait(800);
    end();
  });

  // ── 8 ── Result card
  await step("8. Result card after an extraction that fails for three links");
  await clip("result-card", {}, async (ctl) => {
    const { page: p, clip: c } = ctl;
    for (const l of brokenLinks) await p.getByRole("checkbox", { name: `Select ${l.title}` }).first().click();
    await p.getByLabel("Selected link actions").waitFor();
    await p.keyboard.press("e");
    const confirm = p.getByRole("alertdialog");
    await confirm.waitFor();
    await confirm.getByRole("button", { name: "Extract", exact: true }).click();
    const card = p.getByRole("region", { name: "Extract context results" });
    await card.waitFor({ state: "visible", timeout: 120_000 });
    ctl.begin(); // the card is already on screen: the trim starts a little before this
    c.startMs = Math.max(0, c.startMs - 900);
    await ctl.wait(1200);
    await card.getByRole("button", { name: "Dismiss results" }).click();
    await ctl.wait(700);
    ctl.end();
  });

  // ── 9 ── Link panel and the resize handle
  await step("9. Link panel, and the resize handle on hover and on drag");
  await clip("link-panel", {}, async ({ page: p, wait, begin, end }) => {
    begin();
    await p.getByText(firstTitle, { exact: true }).first().click();
    await p.getByRole("separator", { name: "Resize inspector" }).waitFor();
    await wait(900);
    await p.keyboard.press("Escape");
    await wait(700);
    await p.getByText(firstTitle, { exact: true }).first().click(); // interruption
    await wait(90);
    await p.keyboard.press("Escape");
    await wait(700);
    end();
  });
  await clip("handle-hover", {}, async ({ page: p, wait, begin, end, clip: c }) => {
    const sep = p.getByRole("separator", { name: "Resize sidebar" });
    const { x, y } = await centerOf(p, sep);
    c.crop = { x: Math.round(x - 150), y: Math.round(y - 100), w: 300, h: 200 };
    begin();
    await p.mouse.move(x + 60, y, { steps: 3 });
    await wait(400);
    await p.mouse.move(x, y, { steps: 6 });
    await wait(1000);
    await p.mouse.move(x + 60, y, { steps: 6 });
    await wait(900);
    end();
  });
  await clip("handle-drag", {}, async (ctl) => {
    const { page: p, wait, begin, end } = ctl;
    begin();
    const sep = p.getByRole("separator", { name: "Resize sidebar" });
    const { x, y } = await centerOf(p, sep);
    await p.mouse.move(x, y, { steps: 5 });
    await wait(300);
    await p.mouse.down();
    await wait(500);
    await p.mouse.move(x - 36, y, { steps: 16 });
    await wait(500);
    await p.mouse.move(x, y, { steps: 16 });
    await wait(500);
    await p.mouse.up();
    await p.mouse.move(x + 200, y + 100, { steps: 6 });
    await wait(900);
    end();
  });

  // ── 10 ── Reduced motion (rate 1 only: there is nothing to slow down)
  if (RATE === 1) {
    await step("10. Reduced motion (prefers-reduced-motion: reduce)");
    await clip("rm-sidebar", { reduced: true }, async ({ page: p, wait, begin, end }) => {
      begin();
      await toggle(p).click();
      await wait(800);
      await toggle(p).click();
      await wait(800);
      end();
    });
    await clip("rm-sheet", { w: 390, h: 844, reduced: true }, async ({ page: p, wait, begin, end }) => {
      begin();
      await toggle(p).click();
      await wait(800);
      await p.keyboard.press("Escape");
      await wait(700);
      end();
    });
    await clip("rm-popups", { reduced: true }, async ({ page: p, wait, begin, end }) => {
      begin();
      await p.keyboard.press("ControlOrMeta+k");
      await wait(700);
      await p.keyboard.press("Escape");
      await wait(500);
      await p.getByRole("button", { name: "Add link" }).click();
      await wait(700);
      await p.keyboard.press("Escape");
      await wait(500);
      await p.getByRole("button", { name: "Link actions" }).first().click();
      await wait(700);
      await p.keyboard.press("Escape");
      await wait(500);
      await rowCheckbox(p).click();
      await wait(700);
      await rowCheckbox(p).click();
      await wait(600);
      end();
    });
    // Skeleton rows while the library loads: delay the first library request.
    const origin = page.url().split("/").slice(0, 3).join("/");
    await clip(
      "rm-skeleton",
      {
        reduced: true,
        setup: async (p) => {
          await p.route(/\/api\/library/, async (route) => {
            await new Promise((r) => setTimeout(r, 3500)); // every library request is slow: the skeleton rows stay up
            await route.continue();
          });
          await p.goto(origin);
        },
      },
      async ({ page: p, wait, begin, end }) => {
        // (setup already waited for the first row; reloading catches the skeletons again)
        const first = p.reload();
        begin();
        await p.locator(".animate-pulse").first().waitFor({ timeout: 6000 }).catch(() => {});
        reducedInfo.skeleton = await p.evaluate(() => ({
          pulseElements: document.querySelectorAll(".animate-pulse").length,
          animations: document.getAnimations().filter((a) => (a as CSSAnimation).animationName).map((a) => ({ name: (a as CSSAnimation).animationName, iterations: a.effect?.getTiming().iterations, duration: a.effect?.getTiming().duration, state: a.playState })).slice(0, 6),
        }));
        await wait(2500);
        await first;
        await wait(1200);
        end();
      },
    );
    // A real spinner: create an API key with a slow response.
    await clip(
      "rm-spinner",
      {
        reduced: true,
        plain: true,
        setup: async (p) => {
          await p.route(/\/api\/auth\/api-key\/create/, async (route) => {
            await new Promise((r) => setTimeout(r, 3500));
            await route.continue();
          });
          await p.goto(`${origin}/settings`);
        },
      },
      async ({ page: p, wait, begin, end, clip: c }) => {
        await p.getByLabel("Name").fill("qa spinner");
        const kb = (await p.getByRole("button", { name: "Create key" }).boundingBox())!;
        c.crop = { x: Math.max(0, Math.round(kb.x - 420)), y: Math.max(0, Math.min(Math.round(kb.y - 120), 820 - 220)), w: 640, h: 220 };
        begin();
        await p.getByRole("button", { name: "Create key" }).click();
        await p.locator("svg.animate-spin").first().waitFor({ timeout: 5000 });
        await wait(300);
        reducedInfo.spinner = await p.evaluate(() => {
          const el = document.querySelector("svg.animate-spin")!;
          const a = el.getAnimations()[0];
          return { duration: a?.effect?.getTiming().duration, iterations: a?.effect?.getTiming().iterations, state: a?.playState, computedDuration: getComputedStyle(el).animationDuration, computedIterations: getComputedStyle(el).animationIterationCount, rotationAtT0: getComputedStyle(el).rotate + "/" + getComputedStyle(el).transform };
        });
        const frames: string[] = [];
        for (let i = 0; i < 6; i++) {
          frames.push(await p.evaluate(() => getComputedStyle(document.querySelector("svg.animate-spin")!).transform));
          await p.waitForTimeout(120);
        }
        reducedInfo.spinnerTransformsOver720ms = frames;
        await wait(2400);
        end();
      },
    );
    await note(`reduced-motion-${LABEL}`, reducedInfo);
  }

  await note(`clips-${LABEL}-${RATE}x`, clips);
  rmSync(tmp, { recursive: true, force: true });
  const bad = clips.filter((c) => c.error || (c.probe as any)?.reachable === false || (c.probe as any)?.openPopups > 0 || (c.probe as any)?.bodyPointerEvents === "none");
  await note(`probe-failures-${LABEL}-${RATE}x`, bad);
  await check(`Every clip recorded (${clips.length}) with no ghost element or blocked click`, () => bad.length === 0);
}) satisfies Journey;
