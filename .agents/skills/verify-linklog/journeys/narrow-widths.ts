// narrow-widths: the list header keeps its count whole at 390 and 320 px, "Deselect all" becomes an icon at 320, and the link
// panel at its maximum width leaves the list toolbar visible at 1100 px (FAC-527, FAC-580, FAC-568).
import type { Journey } from "../scripts/journey";
import { settle } from "../scripts/helpers";

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const urls = ["one", "two", "three"].map((p) => fixture("article", p));

  await step("Seed three links");
  for (const url of urls) await api.send("POST", "/links", { url });
  const links = await check("API: links settled", async () => {
    const found = await Promise.all(urls.map((u) => api.link(u)));
    return found.every((l) => l && !l.processing) && found;
  }, { timeout: 60_000 });

  const resize = async (width: number, height = 820) => {
    await page.setViewportSize({ width, height });
    await settle(page);
  };
  const title = page.getByRole("heading", { level: 1 });
  // In the page: the count (last child of the heading) is whole when nothing clips it and it stays inside the heading.
  const countWhole = () =>
    title.evaluate((h) => {
      const c = h.lastElementChild as HTMLElement;
      const hr = h.getBoundingClientRect();
      const cr = c.getBoundingClientRect();
      const m = { text: c.textContent?.trim() ?? "", clipped: c.scrollWidth > c.clientWidth, right: Math.round(cr.right), headingRight: Math.round(hr.right), viewport: innerWidth };
      return m.clipped || cr.right > hr.right + 1 || cr.right > m.viewport || !/\d/.test(m.text) ? false : m;
    });

  for (const width of [390, 320]) {
    await step(`${width}px: the header count is whole`);
    await resize(width);
    await page.reload();
    await check(`Header shows the count at ${width}px`, () => title.isVisible());
    const m = await check(`The count is whole at ${width}px`, countWhole);
    await note(`count-${width}`, m);
    await check(`The count uses tabular numbers at ${width}px`, () => title.evaluate((h) => getComputedStyle(h.lastElementChild!).fontVariantNumeric.includes("tabular-nums")));
    await check(`The page does not scroll sideways at ${width}px`, () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await shot(`header-${width}`);
  }

  await step("320px: select all, the mobile bar's Deselect all is an icon with an aria-label");
  await page.getByRole("checkbox", { name: /^Select all \d+ links$/ }).click();
  const bar = page.getByLabel("Selected link actions");
  await check("The bar says everything is selected", () => bar.getByText(/All \d+ selected/).isVisible());
  const icon = bar.getByRole("img", { name: "Deselect all" });
  await check("Deselect all is an icon at 320px", () => icon.isVisible());
  await check("The text label is gone at 320px", async () => !(await bar.getByText("Deselect all", { exact: true }).isVisible()));
  await shot("deselect-320");
  await resize(390);
  await check("At 390px Deselect all is text again", async () => (await bar.getByText("Deselect all", { exact: true }).isVisible()) && !(await icon.isVisible()));
  await shot("deselect-390");
  await page.getByRole("button", { name: "Clear selection" }).click();

  await step("1100px, panel at its maximum: the toolbar stays visible beside it");
  await resize(1100);
  await page.evaluate(() => localStorage.setItem("linklog.inspector", "720"));
  await page.reload();
  await page.getByText(links[0].title, { exact: true }).first().click();
  const aside = page.locator("aside").filter({ has: page.getByRole("separator", { name: "Resize inspector" }) });
  await check("The panel is open", () => aside.isVisible());
  await settle(page);
  const geometry = await check("Toolbar controls end before the panel starts, and the list keeps 420px", async () => {
    const box = async (loc: ReturnType<typeof page.locator>) => (await loc.boundingBox())!;
    const panel = await box(aside);
    const add = await box(page.getByRole("button", { name: "Add link" }).first());
    const search = await box(page.getByRole("textbox", { name: "Search links" }));
    const main = await box(page.locator("main"));
    const ok = add.x + add.width <= panel.x + 1 && search.x + search.width <= panel.x + 1 && main.width >= 420 - 1;
    return ok && { panel: panel.width, addRight: add.x + add.width, searchRight: search.x + search.width, panelLeft: panel.x, list: main.width };
  });
  await note("panel-1100", geometry);
  await check("Add link and Search are visible", async () => (await page.getByRole("button", { name: "Add link" }).first().isVisible()) && (await page.getByRole("textbox", { name: "Search links" }).isVisible()));
  await shot("panel-max-1100");
  await page.evaluate(() => localStorage.removeItem("linklog.inspector"));
}) satisfies Journey;
