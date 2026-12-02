// virtual-list: on a production-sized library the list draws only the rows near the viewport (FAC-599), and nothing a
// user does with rows breaks for the rows it doesn't draw: a paint stroke that autoscrolls 300 rows, Shift+click to a
// row far down, ⌘A, focus kept while the list scrolls, and arrow keys in the list and with the inspector open.
// Needs the perf seed (1,500 links): `bun scripts/seed-perf-library.ts` after `up` (FAC-598).
import { settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

/** In the page: the list's scroller, its rows and where they are. */
function listState() {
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
    top: s.top,
    bottom: s.bottom,
    firstVisible: Number(visible[0]?.getAttribute("aria-posinset") ?? 0),
    lastVisible: Number(visible.at(-1)?.getAttribute("aria-posinset") ?? 0),
  };
}

/** In the page: the row (aria-posinset) at a viewport point, or 0. */
function posAt([x, y]: [number, number]) {
  return Number(document.elementFromPoint(x, y)?.closest("[role=listitem]")?.getAttribute("aria-posinset") ?? 0);
}

/** In the page: the row whose element holds focus, and whether it is inside the scroller's box. */
function focused() {
  const el = document.activeElement as HTMLElement | null;
  const item = el?.closest("[role=listitem]");
  const scroller = document.querySelector("main [role=list]")!.parentElement!.getBoundingClientRect();
  const r = el?.getBoundingClientRect();
  return {
    label: el?.getAttribute("aria-label") ?? "",
    pos: Number(item?.getAttribute("aria-posinset") ?? 0),
    inView: !!r && r.top >= scroller.top && r.bottom <= scroller.bottom,
  };
}

export default (async ({ page, api, step, check, shot, note }) => {
  const total = (await api.library()).links.length;
  await step(`The perf seed is loaded (${total} links)`);
  await check("API: at least 1,500 links (run scripts/seed-perf-library.ts first)", () => total >= 1500);
  await page.reload();
  const list = page.locator("main [role=list]");
  const row = (pos: number) => list.locator(`[role=listitem][aria-posinset="${pos}"]`);
  const box = (pos: number) => row(pos).getByRole("checkbox").first();
  const state = () => page.evaluate(listState);
  const selected = (n: number) => page.getByRole("button", { name: `${n} selected` });
  const scrollTo = (top: number) => list.evaluate((el, t) => el.parentElement!.scrollTo({ top: t }), top);

  await step("Only the rows near the viewport are drawn");
  await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
  await settle(page);
  const first = await state();
  await note("first-load", first);
  await check(`Every link is in the list's size (${total})`, () => first.setsize === total);
  await check(`At most 8,000 DOM nodes (${first.nodes})`, () => first.nodes <= 8000);
  await check(`Fewer than 100 rows drawn (${first.mounted})`, () => first.mounted < 100);
  await shot("01-first-load");

  await step("A paint stroke from the first row autoscrolls past 300 rows and selects every row it crossed");
  const start = (await box(1).boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  const edge = (await state()).bottom - 4;
  const x = start.x + start.width / 2;
  await page.mouse.move(x, edge, { steps: 10 });
  const reached = await check("The stroke autoscrolls past row 300", async () => {
    const pos = await page.evaluate(posAt, [x, edge - 6] as [number, number]);
    return pos > 300 && pos;
  }, { timeout: 90_000 });
  // Pull back above the edge so the autoscroll stops, and release over a drawn row.
  await page.mouse.move(x, edge - 120, { steps: 4 });
  await settle(page);
  const end = await page.evaluate(posAt, [x, edge - 120] as [number, number]);
  await page.mouse.up();
  await note("stroke", { reached, end });
  await check(`Rows 1 to ${end} are selected: the bar says ${end} selected`, () => selected(end).isVisible());
  await scrollTo(0);
  await check("Row 1, where the stroke started, is checked", () => box(1).isChecked());
  await shot("02-stroke-selected");
  await page.keyboard.press("Escape");
  await check("Escape clears the selection", async () => (await page.getByRole("button", { name: / selected$/ }).count()) === 0);

  await step("Shift+click a row far below the first one, with the rows between them not drawn");
  await scrollTo(0);
  await box(2).click();
  await check("Row 2 is checked", () => box(2).isChecked());
  await scrollTo(700 * 76);
  await settle(page);
  const far = await state();
  await check(`Row 600 is not drawn (rows ${far.firstVisible} to ${far.lastVisible} are on screen)`, async () => (await row(600).count()) === 0);
  const target = far.firstVisible + 2;
  await box(target).click({ modifiers: ["Shift"] });
  await check(`Rows 2 to ${target} are selected: the bar says ${target - 1} selected`, () => selected(target - 1).isVisible());
  await shot("03-shift-range");
  await page.keyboard.press("Escape");

  await step("⌘A selects every link, drawn or not");
  await page.locator("body").click({ position: { x: 2, y: 2 } }).catch(() => undefined);
  await page.keyboard.press("ControlOrMeta+A");
  await check(`The bar says ${total} selected`, () => selected(total).isVisible());
  await shot("04-select-all");
  await page.keyboard.press("Escape");
  await check("Escape clears it", async () => (await page.getByRole("button", { name: / selected$/ }).count()) === 0);

  await step("A focused checkbox keeps focus while the list scrolls far away, and ArrowDown brings the next row into view");
  await scrollTo(0);
  await box(3).focus();
  const label = await box(3).getAttribute("aria-label");
  const middle = (await state());
  await page.mouse.move(x + 300, (middle.top + middle.bottom) / 2);
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 3000);
  await check("The list scrolled far down", async () => (await state()).firstVisible > 200);
  await settle(page);
  await check("Focus stayed on row 3's checkbox", async () => (await page.evaluate(focused)).label === label);
  await page.keyboard.press("ArrowDown");
  await check("ArrowDown moved focus to row 4's checkbox, in view", async () => {
    const f = await page.evaluate(focused);
    return f.pos === 4 && f.inView;
  });
  await shot("05-focus-kept");

  await step("With the inspector open, ArrowDown walks 30 rows and each one is scrolled into view");
  await scrollTo(0);
  await row(1).locator("p").first().click();
  const panelTitle = page.locator("main ~ aside h2").first();
  await check("The inspector opened on row 1", async () => (await panelTitle.textContent())?.trim() === (await row(1).locator("p").first().textContent())?.trim());
  await page.locator("body").focus();
  for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowDown");
  await check("Row 31 is open in the inspector and on screen", async () => {
    const s = await state();
    const title = (await row(31).locator("p").first().textContent())?.trim();
    return s.firstVisible <= 31 && s.lastVisible >= 31 && title === (await panelTitle.textContent())?.trim();
  });
  await shot("06-inspector-arrows");
  await page.keyboard.press("Escape");
}) satisfies Journey;
