// virtual-list-touch: the virtualized library list (FAC-599) on a phone: 390 px wide, touch emulation (coarse pointer).
// A long press starts a paint selection, dragging extends it, holding at the bottom edge autoscrolls it, and a touch
// fling leaves no blank space. Real touches go through CDP (`Input.dispatchTouchEvent`), like a finger.
// Needs the perf seed (1,500 links): `bun scripts/seed-perf-library.ts --run <run dir>` after `up` (FAC-598).
import type { CDPSession, Page } from "playwright-core";
import { settle } from "../scripts/helpers";
import { layoutFaults, listState, startSampler, stopSampler } from "../scripts/virtual-list";
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, ui, step, check, shot, note }) => {
  const total = (await api.library()).links.length;
  await check("API: at least 1,500 links (run scripts/seed-perf-library.ts first)", () => total >= 1500);

  // A phone: its own context, signed in as Demo A, with touch.
  const browser = page.context().browser()!;
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    storageState: await page.context().storageState(),
  });
  const phone: Page = await context.newPage();
  try {
    await phone.goto(ui);
    const list = phone.locator("main [role=list]");
    const row = (pos: number) => list.locator(`[role=listitem][aria-posinset="${pos}"]`);
    const state = () => phone.evaluate(listState);
    const scrollTo = (top: number) => list.evaluate((el, t) => el.parentElement!.scrollTo({ top: t }), top);
    const selectedText = () => phone.getByText(/^\d+ selected$/).first().textContent({ timeout: 500 }).catch(() => null);
    const selectedCount = async () => Number((await selectedText())?.match(/\d+/)?.[0] ?? 0);
    await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
    await settle(phone);
    const coarse = await phone.evaluate(() => matchMedia("(pointer: coarse)").matches);
    await note("device", { coarse, touchPoints: await phone.evaluate(() => navigator.maxTouchPoints), width: await phone.evaluate(() => innerWidth) });
    await check("The page sees a coarse pointer (touch emulation is on)", () => coarse);
    await shot("touch-top", phone);

    const cdp: CDPSession = await context.newCDPSession(phone);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", x?: number, y?: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: x!, y: y!, id: 1 }] });
    /** A point on a row that is not a control: its title. */
    const grab = async (pos: number) => {
      const b = (await row(pos).locator("p").first().boundingBox())!;
      return { x: b.x + Math.min(40, b.width / 2), y: b.y + b.height / 2 };
    };
    const sleep = (ms: number) => phone.waitForTimeout(ms);
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const checkedPositions = async () => {
      const found = new Set<number>();
      await scrollTo(0);
      for (let i = 0; i < 400; i++) {
        await sleep(30);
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

    await step("A quick tap on a row's checkbox selects one");
    const box1 = (await row(2).getByRole("checkbox").first().boundingBox())!;
    await phone.touchscreen.tap(box1.x + box1.width / 2, box1.y + box1.height / 2);
    await check("Tapping row 2's checkbox selects 1", async () => (await selectedCount()) === 1);
    await phone.getByRole("button", { name: "Clear selection" }).click();
    await check("Clear selection clears it", async () => (await selectedCount()) === 0);

    await step("Long press on row 3, drag down to row 5: rows 3 to 5 are selected");
    const p3 = await grab(3);
    await touch("touchStart", p3.x, p3.y);
    await sleep(550);
    const p8 = await grab(5);
    for (let k = 1; k <= 10; k++) {
      await touch("touchMove", p3.x, p3.y + ((p8.y - p3.y) * k) / 10);
      await sleep(30);
    }
    await touch("touchEnd");
    await sleep(300);
    await shot("touch-after-release", phone);
    await note("after-release", { text: await selectedText(), p3, p8 });
    await check("The bar says 3 selected", async () => (await selectedCount()) === 3);
    const first = await checkedPositions();
    await note("first-range", [...first].sort((a, b) => a - b));
    await check("Reading every row back: exactly rows 3 to 5", () => first.size === 3 && range(3, 5).every((p) => first.has(p)));
    await scrollTo(0);
    await shot("touch-long-press-range", phone);
    await phone.getByRole("button", { name: "Clear selection" }).click();
    await check("Cleared", async () => (await selectedCount()) === 0);

    await step("A press released before the long-press time is a tap");
    const q = await grab(4);
    await touch("touchStart", q.x, q.y);
    await sleep(150);
    await touch("touchEnd");
    await sleep(200);
    await check("A 150 ms touch selects nothing: it is a tap, and it opens the row's inspector", async () => (await selectedCount()) === 0 && (await phone.getByRole("button", { name: "Close inspector" }).isVisible()));
    await shot("touch-tap-opens-inspector", phone);
    await phone.getByRole("button", { name: "Close inspector" }).click();
    await check("The inspector closed", async () => !(await phone.getByRole("button", { name: "Close inspector" }).isVisible()));
    await settle(phone);

    await step("Long press, then hold at the bottom edge: the list autoscrolls and every row crossed is selected");
    await scrollTo(0);
    await sleep(300);
    const g = await grab(2);
    await touch("touchStart", g.x, g.y);
    await sleep(550);
    await sleep(500); // the bar slides in
    // The selection bar floats over the list's bottom: the stroke's edge zone ends where the bar starts.
    const barTop = await phone.evaluate(() => document.querySelector('[role=toolbar][aria-label^="Selected "]')?.closest(".fixed")?.getBoundingClientRect().top ?? innerHeight);
    const edge = barTop - 10;
    await note("bar-top", { barTop, edge });
    for (let k = 1; k <= 8; k++) {
      await touch("touchMove", g.x, g.y + ((edge - g.y) * k) / 8);
      await sleep(30);
    }
    // Hold the finger at the edge: touchMove at the same point keeps the stroke alive while the list scrolls.
    const reached = await check("The list autoscrolls past row 100 under the held finger", async () => {
      await touch("touchMove", g.x, edge);
      await sleep(100);
      return (await state()).firstVisible > 100;
    }, { timeout: 120_000 });
    await touch("touchMove", g.x, edge - 150);
    await sleep(400);
    const last = (await phone.evaluate(([x, y]) => Number(document.elementFromPoint(x, y)?.closest("[role=listitem]")?.getAttribute("aria-posinset") ?? 0), [g.x, edge - 150] as [number, number]));
    await touch("touchEnd");
    await note("touch-stroke", { reached, last });
    await check(`The bar says ${last - 1} selected (rows 2 to ${last})`, async () => (await selectedCount()) === last - 1);
    const stroke = await checkedPositions();
    await check(`Reading every row back: exactly rows 2 to ${last}, none missing`, () => stroke.size === last - 1 && range(2, last).every((p) => stroke.has(p)));
    await scrollTo(0);
    await shot("touch-autoscroll-selected", phone);
    await phone.getByRole("button", { name: "Clear selection" }).click();

    await step("A touch fling: no blank space and no jumping rows");
    await scrollTo(0);
    await sleep(300);
    await phone.reload();
    await check("Row 1 after a reload", () => row(1).isVisible(), { timeout: 30_000 });
    await phone.evaluate(startSampler);
    const flings = 6;
    for (let i = 0; i < flings; i++) {
      await cdp.send("Input.synthesizeScrollGesture", { x: 200, y: 600, yDistance: -2400, speed: 6000, gestureSourceType: "touch" });
      await sleep(250);
    }
    await sleep(400);
    await shot("touch-fling-deep", phone);
    for (let i = 0; i < flings; i++) {
      await cdp.send("Input.synthesizeScrollGesture", { x: 200, y: 300, yDistance: 2400, speed: 6000, gestureSourceType: "touch" });
      await sleep(250);
    }
    await sleep(500);
    const fling = await phone.evaluate(stopSampler);
    await note("touch-fling", fling);
    await check(`The fling reached deep (${fling.topMax}px)`, () => fling.topMax > 10_000);
    await check(`No blank frame during the flings (gap frames ${fling.gapFrames}, widest ${fling.maxGap}px)`, () => fling.gapFrames === 0);
    await note("touch-fling-jumps", { jumpFrames: fling.jumpFrames, maxJump: fling.maxJump, heightMin: fling.heightMin, heightMax: fling.heightMax });
    await check("Rows sit edge to edge after the flings", async () => (await phone.evaluate(layoutFaults)).faults.length === 0);
  } finally {
    await context.close().catch(() => undefined);
  }
}) satisfies Journey;
