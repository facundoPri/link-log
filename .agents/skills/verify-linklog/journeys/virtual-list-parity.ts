// virtual-list-parity: capture what the library list looks like, so the same file run on `main` and on the virtual list
// (FAC-599) gives pictures to compare. It only reads: `[data-pick-id]` rows, never `role=listitem`, so it runs on both.
// Needs the perf seed (1,500 links): `bun scripts/seed-perf-library.ts --run <run dir>` after `up` (FAC-598).
// It writes, per width (1280 and 390 px): the top of the list, a deep part of it, and one picture per sampled row
// (`row-<width>-<n>.png`: the row's own box, so a height or border change shows as a different size or pixels), and
// (`rows.json`): the box of each row and its PNG as base64, so two runs compare byte for byte or pixel by pixel.
import { settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const WIDTHS = [1280, 390] as const;

export default (async ({ page, api, step, check, shot, note }) => {
  const links = (await api.library()).links;
  await check(`API: at least 1,500 links (${links.length})`, () => links.length >= 1500);

  // Rows that stress the layout: the longest titles, the most tags, a Needs attention row, a row with content, and a spread.
  const byTitle = [...links].sort((a, b) => b.title.length - a.title.length);
  const byTags = [...links].sort((a, b) => b.tags.length - a.tags.length);
  const sample = new Map<string, string>();
  const add = (why: string, l?: { id: string }) => l && !sample.has(l.id) && sample.set(l.id, why);
  add("longest-title", byTitle[0]);
  add("long-title-2", byTitle[1]);
  add("most-tags", byTags[0]);
  add("most-tags-2", byTags[1]);
  add("attention", links.find((l) => l.attention_kind));
  add("content", links.find((l) => l.content_state === "ready"));
  add("no-image", links.find((l) => !l.image));
  for (const i of [0, 1, 2, 100, 250, 500, 750, 1000, 1250, 1499]) add(`index-${i}`, links[i]);
  const ids = [...sample.keys()];
  await note("sample", Object.fromEntries(sample));

  await page.reload();
  const rowOf = (id: string) => page.locator(`[data-pick-id="${id}"]`).first();
  const scrollTop = (top: number) => page.locator("main [role=list]").evaluate((el, t) => el.parentElement!.scrollTo({ top: t }), top);

  /** Scrolls the list page by page from the top until the row is in the DOM (a full list has it at once). */
  const bring = async (id: string) => {
    await scrollTop(0);
    for (let i = 0; i < 400; i++) {
      if (await rowOf(id).count()) break;
      await page.locator("main [role=list]").evaluate((el) => { const s = el.parentElement!; s.scrollTop += s.clientHeight * 0.8; });
      await page.waitForTimeout(40);
    }
    await check(`Row ${id} is drawn`, async () => (await rowOf(id).count()) > 0, { timeout: 10_000 });
    await rowOf(id).evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
  };

  const boxes: Record<string, unknown> = {};
  for (const width of WIDTHS) {
    await step(`Rows at ${width} px`);
    await page.setViewportSize({ width, height: width === 1280 ? 820 : 844 });
    await page.reload();
    await check("The first row is listed", () => page.locator("[data-pick-id]").first().isVisible(), { timeout: 30_000 });
    await settle(page);
    await scrollTop(0);
    await page.waitForTimeout(300);
    await shot(`parity-${width}-top`);
    const topIds = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-pick-id]")].slice(0, 12).map((el) => ({ id: el.dataset.pickId!, h: el.getBoundingClientRect().height })));
    boxes[`${width}-top`] = topIds;

    // A deep part of the list: a fixed row from the middle of the library.
    const deepId = links[750]!.id;
    await bring(deepId);
    await settle(page);
    await shot(`parity-${width}-deep`);

    for (const id of ids) {
      await bring(id);
      const row = rowOf(id);
      const box = (await row.boundingBox())!;
      const png = await row.screenshot();
      boxes[`${width}-${id}`] = { why: sample.get(id), w: box.width, h: box.height, png: png.toString("base64") };
    }
  }
  await note("rows", boxes);
  await page.setViewportSize({ width: 1280, height: 820 });

}) satisfies Journey;
