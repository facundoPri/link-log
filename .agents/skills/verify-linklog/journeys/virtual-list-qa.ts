// virtual-list-qa: manual-QA pass over the virtualized library list (FAC-599): selection (click, Shift range, paint
// stroke that autoscrolls, ⌘A and a bulk action on all of it), keyboard focus on rows that get recycled, the inspector, a new filter or sort starting at the top, saves in flight above the list, and the artifacts
// a virtual list can have (blank gaps while scrolling fast, rows that jump, rows drawn on top of each other).
// Phone and touch: `virtual-list-touch.ts`. Rows against `main`: `virtual-list-parity.ts`. Browser view: `virtual-list-browser.ts`.
// Needs the perf seed (1,500 links): `bun scripts/seed-perf-library.ts --run <run dir>` after `up` (FAC-598), and it saves
// one link, so reseed on a fresh instance before running it again.
// Not in the page's reach: ⌘F is browser chrome. The journey records what the page's own find sees (`window.find`).
import { settle } from "../scripts/helpers";
import { focused, layoutFaults, listState, posAt, startSampler, stopSampler } from "../scripts/virtual-list";
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, step, check, shot, note, aria }) => {
  const total = (await api.library()).links.length;
  await check("API: at least 1,500 links (run scripts/seed-perf-library.ts first)", () => total >= 1500);
  const context = page.context();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  await page.reload();
  const list = page.locator("main [role=list]");
  const row = (pos: number) => list.locator(`[role=listitem][aria-posinset="${pos}"]`);
  const box = (pos: number) => row(pos).getByRole("checkbox").first();
  const state = () => page.evaluate(listState);
  const selected = (n: number) => page.getByRole("button", { name: `${n} selected` });
  // The bar is hidden from the accessibility tree while a dialog is open, so "no bar" proves nothing then.
  const noneSelected = async () =>
    (await page.getByRole("button", { name: / selected$/ }).count()) === 0 && (await page.getByRole("dialog").count()) === 0 && (await page.getByRole("alertdialog").count()) === 0;
  const scrollTo = (top: number) => list.evaluate((el, t) => el.parentElement!.scrollTo({ top: t }), top);
  const scrollToRow = async (pos: number) => {
    // Estimated offsets are close: jump near the row, then let the list settle and walk the last bit.
    await scrollTo(Math.max(0, (pos - 3) * 80));
    for (let i = 0; i < 60 && !(await row(pos).count()); i++) {
      const s = await state();
      await scrollTo(s.scrollTop + (pos < s.firstVisible ? -300 : 300));
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(120);
  };
  /** The set of positions whose checkbox is checked, read by walking the whole list page by page. */
  const checkedPositions = async () => {
    const found = new Set<number>();
    await scrollTo(0);
    for (let step = 0; step < 400; step++) {
      await page.waitForTimeout(30);
      const marked = await list.evaluate((el) =>
        [...el.querySelectorAll<HTMLElement>("[role=listitem]")]
          .filter((item) => item.querySelector('[role=checkbox][aria-checked="true"]'))
          .map((item) => Number(item.getAttribute("aria-posinset"))),
      );
      for (const p of marked) found.add(p);
      const s = await state();
      if (s.scrollTop + (s.bottom - s.top) >= s.scrollHeight - 2) break;
      await scrollTo(s.scrollTop + (s.bottom - s.top) * 0.75);
    }
    return found;
  };
  /** A held key: the OS repeats at 30 to 60 keydowns a second. Zero-delay bursts are measured on their own (see `burst`). */
  const hold = async (key: string, n: number) => {
    for (let i = 0; i < n; i++) {
      await page.keyboard.press(key);
      await page.waitForTimeout(16);
    }
  };
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const sameSet = (found: Set<number>, want: number[]) => found.size === want.length && want.every((p) => found.has(p));
  await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
  await settle(page);
  await check(`aria-setsize says ${total}`, async () => (await state()).setsize === total);

  // ---------------------------------------------------------------- Selection
  await step("Click selects one row; the checkbox is a real checkbox");
  await box(1).click();
  await check("Row 1 is checked and the bar says 1 selected", async () => (await box(1).isChecked()) && (await selected(1).isVisible()));
  await page.keyboard.press("Escape");
  await check("Escape clears", noneSelected);

  await step("A paint stroke autoscrolls about 300 rows: every row it crossed is selected, none missing");
  const start = (await box(1).boundingBox())!;
  const x = start.x + start.width / 2;
  await page.mouse.move(x, start.y + start.height / 2);
  await page.mouse.down();
  const edge = (await state()).bottom - 4;
  await page.mouse.move(x, edge, { steps: 10 });
  await check("The stroke autoscrolls past row 300", async () => (await page.evaluate(posAt, [x, edge - 6] as [number, number])) > 300, { timeout: 90_000 });
  await page.mouse.move(x, edge - 120, { steps: 4 });
  await settle(page);
  const end = await page.evaluate(posAt, [x, edge - 120] as [number, number]);
  await page.mouse.up();
  await check(`The bar says ${end} selected`, () => selected(end).isVisible());
  const stroke = await checkedPositions();
  await note("stroke", { end, checked: stroke.size, first: Math.min(...stroke), last: Math.max(...stroke) });
  await check(`Reading every row back: exactly rows 1 to ${end} are checked, none missing, none extra`, () => sameSet(stroke, range(1, end)));
  await scrollTo(0);
  await shot("stroke-selected");
  await page.keyboard.press("Escape");
  await check("Escape clears the whole stroke", noneSelected);

  await step("Shift+click a row far off screen: the range is complete");
  await scrollTo(0);
  await box(2).click();
  await scrollToRow(700);
  const far = await state();
  await check(`Row 600 is not drawn (rows ${far.firstVisible} to ${far.lastVisible} are)`, async () => (await row(600).count()) === 0);
  const target = far.firstVisible + 2;
  await box(target).click({ modifiers: ["Shift"] });
  await check(`The bar says ${target - 1} selected`, () => selected(target - 1).isVisible());
  const shift = await checkedPositions();
  await check(`Reading every row back: rows 2 to ${target} are checked, none missing`, () => sameSet(shift, range(2, target)));
  await scrollToRow(target);
  await shot("shift-range");
  // Shift+click on a row that is already checked unchecks the range from the anchor (the row last clicked, 688 rows down)
  // to it, as on main: rows 2 to 4 stay.
  await scrollTo(0);
  await box(5).click({ modifiers: ["Shift"] });
  await check("Shift+click on checked row 5 unchecks 5 to the anchor: 3 selected", () => selected(3).isVisible());
  const back = await checkedPositions();
  await check("Reading every row back: rows 2 to 4 only", () => sameSet(back, range(2, 4)));
  await page.keyboard.press("Escape");

  await step("⌘A selects all 1,500 and a bulk action applies to all of them");
  await page.locator("body").click({ position: { x: 2, y: 2 } }).catch(() => undefined);
  await page.keyboard.press("ControlOrMeta+A");
  await check(`The bar says ${total} selected`, () => selected(total).isVisible());
  await shot("select-all");
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Commands" });
  await check("The palette lists Copy URLs", () => palette.getByRole("option", { name: /^Copy URLs(?! \+)/ }).isVisible());
  await note("palette-select-all", await palette.getByRole("option").allTextContents());
  await palette.getByRole("option", { name: /^Copy URLs(?! \+)/ }).click();
  const copied = await check("The clipboard holds one URL per link: all of them", async () => {
    const text = await page.evaluate(() => navigator.clipboard.readText());
    const urls = text.split(/\r?\n/).filter(Boolean);
    return urls.length === total ? urls : false;
  });
  const library = (await api.library()).links;
  await check("…and they are the library's URLs (the same set, none repeated)", () => new Set(copied).size === total && library.every((l) => copied.includes(l.url) || copied.includes(l.original_url)));
  await note("copy-urls", { lines: copied.length, sample: copied.slice(0, 3) });
  await check("Selection is still 1,500 after the bulk action", () => selected(total).isVisible());
  // Auto-tag asks before it runs: look at the question, then cancel it.
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("option", { name: /^Auto-tag/ }).first().click();
  const prompt = page.getByRole("alertdialog");
  await check("Auto-tag asks first, for the whole selection", () => prompt.getByText(new RegExp(`of ${total} links have no content yet`)).isVisible());
  await note("auto-tag-prompt", await prompt.allTextContents());
  await prompt.getByRole("button", { name: "Cancel" }).click();
  await check("Cancel closes the question and keeps 1,500 selected", async () => (await page.getByRole("alertdialog").count()) === 0 && (await selected(total).isVisible()));
  await page.keyboard.press("Escape");
  await check("Escape clears the selection", noneSelected);
  await check("No batch was started by looking at Auto-tag", async () => !(await api.library()).batches.some((b: any) => /auto/i.test(JSON.stringify(b)) && b.created_at > new Date(Date.now() - 300_000).toISOString()));

  // ---------------------------------------------------------------- Keyboard
  await step("Focus on a checkbox survives scrolling about 300 rows; ArrowDown held 100 times, Space and Shift+ArrowDown");
  await scrollTo(0);
  await box(3).focus();
  const label = await box(3).getAttribute("aria-label");
  const middle = await state();
  await page.evaluate(startSampler);
  await page.evaluate(() => ((window as any).__qa.expectFocus = true));
  await page.mouse.move(x + 300, (middle.top + middle.bottom) / 2);
  for (let i = 0; i < 30; i++) {
    await page.mouse.wheel(0, 700);
    await page.waitForTimeout(16);
  }
  await settle(page);
  const scrolled = await state();
  await check(`The list scrolled far (row ${scrolled.firstVisible} on top)`, () => scrolled.firstVisible > 200);
  await check("Focus is still on row 3's checkbox, drawn far above the viewport", async () => (await page.evaluate(focused)).label === label);
  const focusSample = await page.evaluate(stopSampler);
  await note("focus-while-scrolling", focusSample);
  await check("No frame lost focus while the row was recycled around it", () => focusSample.lostFocusFrames === 0);
  await page.keyboard.press("ArrowDown");
  await check("ArrowDown moved focus to row 4's checkbox, in view", async () => {
    const f = await page.evaluate(focused);
    return f.pos === 4 && f.inView;
  });
  await page.evaluate(startSampler);
  await page.evaluate(() => ((window as any).__qa.expectFocus = true));
  await hold("ArrowDown", 99);
  await check("ArrowDown held (60 a second): focus is on row 103's checkbox, in view", async () => {
    const f = await page.evaluate(focused);
    return f.pos === 103 && f.inView;
  }, { timeout: 20_000 });
  const arrows = await page.evaluate(stopSampler);
  await note("arrow-run", arrows);
  await check("…and no frame of the run had focus on the page body", () => arrows.lostFocusFrames === 0);
  await page.keyboard.press("Space");
  await page.waitForTimeout(100);
  await check("Space toggles row 103", () => selected(1).isVisible());
  await hold("Shift+ArrowDown", 20);
  await check("Shift+ArrowDown ×20 extends to 21 selected", () => selected(21).isVisible(), { timeout: 20_000 });
  const extended = await checkedPositions();
  await check("Reading back: rows 103 to 123 are checked", () => sameSet(extended, range(103, 123)));
  await scrollToRow(113);
  await shot("keyboard-extended");
  await page.keyboard.press("Escape");
  await check("Escape clears", noneSelected);

  await step("Not a user input, only measured: ArrowDown pressed 40 times with no pause at all (a script, faster than any key repeat)");
  await scrollTo(0);
  await box(3).focus();
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(1500);
  const landed = (await page.evaluate(focused)).pos;
  await note("arrow-burst-no-pause", { presses: 40, expectedRow: 43, landedOnRow: landed, lost: 43 - landed, note: "main keeps every press (all rows are in the DOM); at 8 ms or more between presses nothing is lost" });
  await page.keyboard.press("Escape");

  await step("With the inspector open: arrows on a checkbox keep the open row; the inspector's arrows walk rows");
  await scrollTo(0);
  await row(1).locator("p").first().click();
  const panelTitle = page.locator("main ~ aside h2").first();
  await check("The inspector opened on row 1", () => panelTitle.isVisible());
  await box(6).focus();
  await page.keyboard.press("ArrowDown");
  await check("Arrow on a checkbox moved focus to row 7's checkbox", async () => (await page.evaluate(focused)).pos === 7);
  await check("The open row is still row 1", async () => (await row(1).locator("p").first().textContent())?.trim() === (await panelTitle.textContent())?.trim());
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.evaluate(startSampler);
  await hold("ArrowDown", 100);
  await check("ArrowDown held (60 a second) opens row 101, on screen", async () => {
    const s = await state();
    const title = (await row(101).locator("p").first().textContent().catch(() => null))?.trim();
    return !!title && s.firstVisible <= 101 && s.lastVisible >= 101 && title === (await panelTitle.textContent())?.trim();
  }, { timeout: 20_000 });
  const walk = await page.evaluate(stopSampler);
  await note("inspector-walk", walk);
  await shot("inspector-walk-101");
  await hold("ArrowUp", 50);
  await check("ArrowUp ×50 opens row 51, on screen", async () => {
    const s = await state();
    const title = (await row(51).locator("p").first().textContent().catch(() => null))?.trim();
    return !!title && s.firstVisible <= 51 && s.lastVisible >= 51 && title === (await panelTitle.textContent())?.trim();
  }, { timeout: 20_000 });
  await step("Scroll far away with the inspector open: the open row stays drawn and highlighted");
  await page.mouse.move(400, 400);
  for (let i = 0; i < 20; i++) {
    await page.mouse.wheel(0, 900);
    await page.waitForTimeout(16);
  }
  await settle(page);
  await check("Row 51 is still in the DOM, highlighted, far above the viewport", async () => (await row(51).count()) === 1 && (await page.locator("main [role=list] article.bg-accent").count()) === 1 && (await state()).firstVisible > 120);
  await row(51).evaluate((el) => el.scrollIntoView({ block: "center" }));

  await step("Opening a row far down keeps it on screen, also when the inspector narrows the list");
  await page.getByRole("button", { name: "Close inspector" }).click();
  await scrollToRow(400);
  const bottomRow = (await state()).lastVisible;
  await row(bottomRow).locator("p").first().click();
  await check(`Row ${bottomRow} (the last on screen) is open and fully in view`, async () => {
    const s = await state();
    return s.firstVisible <= bottomRow && s.lastVisible >= bottomRow && (await row(bottomRow).locator("p").first().textContent())?.trim() === (await panelTitle.textContent())?.trim();
  });
  await shot("inspector-open-deep");
  const handle = page.getByRole("separator", { name: "Resize inspector" });
  if (await handle.isVisible().catch(() => false)) {
    const h = (await handle.boundingBox())!;
    await page.mouse.move(h.x + h.width / 2, h.y + 200);
    await page.mouse.down();
    await page.mouse.move(h.x - 300, h.y + 200, { steps: 12 });
    await page.mouse.up();
    await settle(page);
    await check("After widening the inspector by dragging, the open row is still on screen", async () => {
      const s = await state();
      return s.firstVisible <= bottomRow && s.lastVisible >= bottomRow;
    });
    await shot("inspector-widened");
  }
  await page.getByRole("button", { name: "Close inspector" }).click();

  // ---------------------------------------------------------------- Filters and sort
  await step("A new filter, search or sort starts at the top");
  const topAfter = async (name: string, act: () => Promise<unknown>) => {
    await scrollToRow(500);
    await check(`${name}: the list was scrolled deep first`, async () => (await state()).firstVisible > 400);
    await act();
    await check(`${name}: back at the top (scrollTop 0, row 1 drawn)`, async () => (await state()).scrollTop === 0 && (await row(1).isVisible()), { timeout: 5000 });
  };
  const firstTitle = async () => (await row(1).locator("p").first().textContent({ timeout: 1000 }).catch(() => null))?.trim();
  await scrollTo(0);
  await check("Row 1 is drawn at the top", () => row(1).isVisible());
  const newestFirst = await firstTitle();
  await topAfter("Sort toggle", () => page.getByRole("button", { name: /saved first/ }).first().click());
  await check("Sort changed the order: row 1 is another link", async () => (await firstTitle()) !== newestFirst);
  await page.getByRole("button", { name: /saved first/ }).first().click();
  await topAfter("Untagged", () => page.locator("nav[aria-label=Library]").getByText("Untagged").click());
  await check("Untagged: the list's size is the Untagged count", async () => (await state()).setsize === (await api.library()).links.filter((l) => !l.tags.length).length);
  await page.locator("nav[aria-label=Library]").getByText("All links").first().click();
  await check("All links: all rows back", async () => (await state()).setsize === total);
  await topAfter("A tag", () => page.locator("aside").first().getByRole("button", { name: /^react\s*\d*$/ }).click());
  await page.locator("nav[aria-label=Library]").getByText("All links").first().click();
  await check("All links again", async () => (await state()).setsize === total);
  await scrollToRow(500);
  await page.getByPlaceholder("Search").fill("async");
  await check("Search: back at the top, a smaller list", async () => {
    const s = await state();
    return s.scrollTop === 0 && s.setsize > 0 && s.setsize < total;
  });
  await shot("search-top");
  await page.getByPlaceholder("Search").fill("");
  await check("Clearing the search brings every row back", async () => (await state()).setsize === total);

  // ---------------------------------------------------------------- Artifacts
  await step("Fast scroll down and back up with the wheel: blank gaps, jumps, scrollbar");
  await scrollTo(0);
  await settle(page);
  await page.mouse.move(x + 300, 400);
  const runWheel = async (name: string, delta: number, frames: number) => {
    await scrollTo(0);
    await page.waitForTimeout(200);
    await page.evaluate(startSampler);
    for (let i = 0; i < frames; i++) {
      await page.mouse.wheel(0, delta);
      await page.waitForTimeout(16);
    }
    for (let i = 0; i < frames; i++) {
      await page.mouse.wheel(0, -delta);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(300);
    const r = await page.evaluate(stopSampler);
    await note(`wheel-${name}`, { delta, frames, ...r });
    return r;
  };
  const fast = await runWheel("fast", 120, 120);
  await check(`Fast (≈7,000 px/s, down and back): no blank frame (gap frames ${fast.gapFrames}, widest ${fast.maxGap}px)`, () => fast.gapFrames === 0);
  const faster = await runWheel("very-fast", 400, 150);
  await note("wheel-very-fast-verdict", { gapFrames: faster.gapFrames, maxGap: faster.maxGap, jumpFrames: faster.jumpFrames, maxJump: faster.maxJump, biggestHeightStep: faster.biggestHeightStep });
  await check(`The scroll height stayed steady while scrolling (${fast.heightMin} to ${fast.heightMax}px, largest step ${fast.biggestHeightStep}px)`, () => fast.biggestHeightStep < 400);

  await step("Rows do not jump: the page scrolls itself 120 px a frame down 400 rows and back, and every row moves exactly that much");
  const drive = async (name: string, perFrame: number, frames: number) => {
    // A reload empties the measured sizes: every row below the first screen is still the 76 px estimate.
    await page.reload();
    await check("Row 1 is drawn after the reload", () => row(1).isVisible(), { timeout: 30_000 });
    // The list loads 50 rows a page (FAC-599 PR B), and a page that arrives adds its rows to the height. The drive
    // covers about 470 rows, so their pages are loaded first by jumping to the end of the loaded rows, which draws
    // only the rows at each end: the rows the drive crosses stay unmeasured.
    const deep = await check("The rows the drive crosses are loaded (600)", async () => {
      await list.evaluate((el) => el.parentElement!.scrollTo({ top: el.parentElement!.scrollHeight }));
      return (await row(600).count()) > 0 || (await state()).lastVisible >= 600;
    }, { timeout: 60_000 });
    await note(`drive-${name}-preload`, { deep });
    await scrollTo(0);
    await page.waitForTimeout(250);
    await page.evaluate(startSampler);
    await page.evaluate((d) => ((window as any).__qa.drive = d), perFrame);
    await page.waitForTimeout(Math.ceil((frames * 1000) / 60));
    await page.evaluate((d) => ((window as any).__qa.drive = -d), perFrame);
    await page.waitForTimeout(Math.ceil((frames * 1000) / 60) + 300);
    const r = await page.evaluate(stopSampler);
    await note(`drive-${name}`, { perFrame, frames, ...r });
    return r;
  };
  const driven = await drive("120px-cold", 120, 300);
  await check(`Driven scroll from a cold list reached deep (${driven.topMax}px) with no blank frame (${driven.gapFrames})`, () => driven.topMax > 20_000 && driven.gapFrames === 0);
  await check(`No row jumped on screen (frames with a jump over 2px: ${driven.jumpFrames}, largest ${driven.maxJump}px)`, () => driven.jumpFrames === 0);
  await check(`The scroll height drifted ${driven.heightMax - driven.heightMin}px (${driven.heightMin} to ${driven.heightMax}) as rows were measured, in steps of at most ${driven.biggestHeightStep}px`, () => driven.biggestHeightStep < 400);
  await scrollTo(0);

  await step("A jump to the middle by scrollbar-sized leaps: how many frames until the rows are drawn");
  await page.evaluate(startSampler);
  await list.evaluate((el) => { const s = el.parentElement!; s.scrollTop = s.scrollHeight * 0.5; });
  await page.waitForTimeout(600);
  const leap = await page.evaluate(stopSampler);
  await note("leap", leap);
  await check(`After a leap to the middle at most 3 frames are blank (${leap.gapFrames})`, () => leap.gapFrames <= 3);

  await step("Row heights: rows sit edge to edge at 1280 px, at 390 px, and after the width changes");
  for (const [w, h] of [[1280, 820], [390, 844], [1280, 820]] as const) {
    await page.setViewportSize({ width: w, height: h });
    await settle(page);
    for (const frac of [0, 0.25, 0.5, 0.99]) {
      await list.evaluate((el, f) => { const s = el.parentElement!; s.scrollTop = (s.scrollHeight - s.clientHeight) * f; }, frac);
      await page.waitForTimeout(250);
      const r = await page.evaluate(layoutFaults);
      await check(`${w}px, ${Math.round(frac * 100)}% down: ${r.rows} rows drawn, none overlapping or apart${r.faults.length ? ` (${JSON.stringify(r.faults.slice(0, 3))})` : ""}`, () => r.faults.length === 0);
    }
    await shot(`heights-${w}`);
  }
  await step("Find in the page sees only drawn rows (accepted by the plan; / search covers the library)");
  await scrollTo(0);
  const drawnTitle = (await row(1).locator("p").first().textContent())!.trim();
  const farLink = (await api.library()).links[1400]!;
  const found = await page.evaluate(([a, b]) => ({ drawn: (window as any).find(a, false, false, true), far: (window as any).find(b, false, false, true) }), [drawnTitle, farLink.title] as const);
  await note("find-in-page", { drawnTitle, farTitle: farLink.title, ...found });

  // ---------------------------------------------------------------- Saves in flight
  await step("A save in flight shows above the list, and the rows below it stay in place");
  await scrollTo(0);
  await settle(page);
  const slow = page.route("**/api/import", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await new Promise((r) => setTimeout(r, 6000));
    await route.continue().catch(() => undefined);
  });
  await slow;
  const url = "https://article.qa.example/virtual-list-qa-" + Date.now().toString(36);
  await page.getByRole("button", { name: "Add link" }).first().click();
  await palette.getByRole("combobox").fill(url);
  await page.keyboard.press("Enter");
  await check("The typed URL is listed, with Save first", () => palette.getByRole("option", { name: /^Save 1 link to Library/ }).isVisible());
  await page.keyboard.press("Enter");
  await check("The palette closes on Save", async () => !(await palette.isVisible()));
  const pending = page.getByLabel("Links being saved");
  await check("The pending row appears", () => pending.isVisible());
  await settle(page);
  const placed = await page.evaluate(() => {
    const p = document.querySelector('[aria-label="Links being saved"]')!.getBoundingClientRect();
    const first = document.querySelector('main [role=listitem][aria-posinset="1"]')!.getBoundingClientRect();
    return { pendingBottom: p.bottom, firstTop: first.top, pendingTop: p.top };
  });
  await note("pending-placement", placed);
  await check(`The pending row sits above row 1 (pending bottom ${Math.round(placed.pendingBottom)}, row 1 top ${Math.round(placed.firstTop)})`, () => placed.firstTop >= placed.pendingBottom - 1);
  await shot("saves-in-flight");
  const mid = await page.evaluate(layoutFaults);
  await check("Rows below it are edge to edge", () => mid.faults.length === 0);
  await page.evaluate(startSampler);
  await scrollTo(1200);
  await page.waitForTimeout(500);
  const whilePending = await page.evaluate(stopSampler);
  await check(`Scrolling with a save in flight shows no blank frame (${whilePending.gapFrames})`, () => whilePending.gapFrames === 0);
  await scrollTo(0);
  await check("The save finished: the pending row is gone and the list has one more link", async () => (await pending.count()) === 0 && (await state()).setsize === total + 1, { timeout: 60_000 });
  await check("The new link is row 1 and sits at the very top of the list", async () => {
    const s = await state();
    return s.scrollTop === 0 && (await row(1).isVisible());
  });
  await shot("after-save");
  await page.unroute("**/api/import");
  await aria("final-aria");
}) satisfies Journey;
