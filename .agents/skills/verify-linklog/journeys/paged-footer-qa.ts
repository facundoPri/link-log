// paged-footer-qa (QA of FAC-599 PR B, #112): the list's loading row is drawn, not only present, at 1280 / 390 / 320 px, and
// a failed page read shows "Couldn't load more links." with Try again that works. paged-select-all-qa's footer check only
// proves the row exists (an sr-only label counts as visible), so this one scrolls the row into view, measures it and
// captures it. Needs the perf seed: `bun scripts/seed-perf-library.ts` after `up`.
import type { Journey } from "../scripts/journey";

export default (async ({ page, step, check, shot, note }) => {
  const list = page.locator("main [role=list]");
  const row = (pos: number) => list.locator(`[role=listitem][aria-posinset="${pos}"]`);
  const status = page.locator("main [role=list] [role=status]");
  const cursor = /\/api\/links\?.*cursor=/;
  const toEnd = () => list.evaluate((el) => el.parentElement!.scrollTo({ top: el.parentElement!.scrollHeight }));

  for (const [width, height] of [[1280, 800], [390, 700], [320, 700]] as const) {
    await step(`${width}px: the loading row is on screen, a row high, with skeleton blocks, and nothing overflows`);
    await page.setViewportSize({ width, height });
    await page.reload();
    await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
    await page.route(cursor, async (route) => {
      await new Promise((r) => setTimeout(r, 6000));
      await route.continue().catch(() => undefined);
    });
    await toEnd();
    await check("The loading row exists", () => status.count().then((n) => n === 1), { timeout: 5000 });
    await status.scrollIntoViewIfNeeded();
    const box = await status.boundingBox();
    const scroller = await list.evaluate((el) => {
      const r = el.parentElement!.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, width: r.width };
    });
    await note(`loading-row-${width}`, { box, scroller });
    await check("It is at least 60 px high and inside the scroller", () => !!box && box.height >= 60 && box.y >= scroller.top - 1 && box.y + box.height <= scroller.bottom + 1);
    await check("It draws skeleton blocks (not only a screen-reader label)", async () => (await status.locator("[class*=animate-pulse], [data-slot=skeleton]").count()) >= 3);
    await check("No horizontal overflow", async () => (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await shot(`footer-loading-${width}`);
    await check("Row 51 arrives and the row goes", () => row(51).isVisible(), { timeout: 15_000 });
    await page.unroute(cursor);

    await step(`${width}px: a failed page read says so, and Try again reads it`);
    await page.reload();
    await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
    await page.route(cursor, (route) => route.abort());
    await toEnd();
    await check("\"Couldn't load more links.\" shows", () => status.getByText("Couldn't load more links.").isVisible(), { timeout: 10_000 });
    await status.scrollIntoViewIfNeeded();
    await check("No horizontal overflow with the error row", async () => (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await shot(`footer-error-${width}`);
    await page.unroute(cursor);
    await status.getByRole("button", { name: "Try again" }).click();
    await check("Try again reads the page: row 51 arrives", () => row(51).isVisible(), { timeout: 15_000 });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}) satisfies Journey;
