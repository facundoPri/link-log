// sidebar-resize: the navigation sidebar's right edge drags between 168 and 216px, double-click returns to 216, ← and →
// step 8px from the keyboard, labels truncate while counts stay visible, the width survives a reload, and at phone width
// there is no handle and the Sheet still opens (FAC-561 S1).
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, step, check, shot, note }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const longTag = "qa-tag-name-far-too-long-for-the-sidebar";
  await api.ensure("/tags", { name: longTag });
  await page.reload();

  const handle = page.getByRole("separator", { name: "Resize sidebar" });
  const aside = handle.locator("..");
  const width = () => aside.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const stored = () => page.evaluate(() => localStorage.getItem("linklog.sidebar.width"));
  const drag = async (toX: number) => {
    const box = (await handle.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(toX, y, { steps: 8 });
    await page.mouse.up();
  };

  await step("Desktop: the sidebar starts at 216px with an accessible handle");
  await check("Handle is visible", () => handle.isVisible());
  await check("Sidebar is 216px wide", async () => (await width()) === 216);
  await check("Handle is focusable and exposes the range", async () =>
    (await handle.getAttribute("tabindex")) === "0" &&
    (await handle.getAttribute("aria-valuemin")) === "168" &&
    (await handle.getAttribute("aria-valuemax")) === "216" &&
    (await handle.getAttribute("aria-valuenow")) === "216");
  await shot("01-desktop-216");

  await step("Drag the edge to 190px");
  await drag(190);
  await check("Sidebar follows the pointer to 190px", async () => Math.abs((await width()) - 190) <= 1);
  await check("aria-valuenow is 190", async () => Math.abs(Number(await handle.getAttribute("aria-valuenow")) - 190) <= 1);
  await check("Width saved in linklog.sidebar.width", async () => Math.abs(Number(await stored()) - 190) <= 1);

  await step("Drag far past the minimum: it stops at 168px, there is no collapse");
  await drag(20);
  await check("Sidebar is 168px", async () => (await width()) === 168);
  await check("The sidebar is still on screen", () => handle.isVisible());
  await note("labels-at-168", await page.getByRole("navigation", { name: "Library" }).innerText());
  await check("Long tag label is truncated", async () =>
    (await page.getByText(longTag, { exact: true }).evaluate((el) => el.scrollWidth > el.clientWidth)) === true);
  await check("Counts stay inside the sidebar", async () => {
    const edge = (await aside.boundingBox())!.x + (await width());
    const counts = page.getByRole("navigation", { name: "Library" }).getByRole("button").first().locator("span").last();
    const box = (await counts.boundingBox())!;
    return box.x + box.width <= edge;
  });
  await shot("02-desktop-168");

  await step("Drag far past the maximum: it stops at 216px");
  await drag(900);
  await check("Sidebar is 216px", async () => (await width()) === 216);

  await step("Double-click the edge from 180px");
  await drag(180);
  await check("Sidebar is about 180px", async () => Math.abs((await width()) - 180) <= 1);
  await handle.dblclick();
  await check("Double-click returns to 216px", async () => (await width()) === 216);
  await check("216 is saved", async () => (await stored()) === "216");

  await step("Keyboard: Tab to the handle, then ← and →");
  await page.locator("body").click({ position: { x: 700, y: 5 } });
  await check("Tab reaches the handle", async () => {
    await page.keyboard.press("Tab");
    return handle.evaluate((el) => el === document.activeElement);
  }, { timeout: 30_000 });
  await page.keyboard.press("ArrowLeft");
  await check("← narrows to 208", async () => (await handle.getAttribute("aria-valuenow")) === "208" && (await width()) === 208);
  await page.keyboard.press("ArrowLeft");
  await check("← again narrows to 200", async () => (await handle.getAttribute("aria-valuenow")) === "200" && (await width()) === 200);
  await page.keyboard.press("ArrowRight");
  await check("→ widens to 208", async () => (await handle.getAttribute("aria-valuenow")) === "208");
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowLeft");
  await check("← stops at 168", async () => (await handle.getAttribute("aria-valuenow")) === "168" && (await width()) === 168);
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await check("→ stops at 216", async () => (await handle.getAttribute("aria-valuenow")) === "216" && (await width()) === 216);
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowLeft");
  await check("Keyboard width saved", async () => (await stored()) === "184");
  await shot("03-keyboard-184");

  await step("Reload: the width stays");
  await page.reload();
  await check("Sidebar is still 184px after a reload", async () => (await width()) === 184);
  await check("aria-valuenow is 184", async () => (await handle.getAttribute("aria-valuenow")) === "184");

  await step("Garbage in storage falls back to 216px");
  await page.evaluate(() => localStorage.setItem("linklog.sidebar.width", "wide"));
  await page.reload();
  await check("Sidebar is 216px again", async () => (await width()) === 216);

  await step("Phone width (390px): no handle, the Sheet still opens");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await check("No handle", async () => (await handle.count()) === 0);
  await page.getByRole("button", { name: "Toggle sidebar" }).click();
  const menu = page.getByRole("dialog", { name: "Menu" });
  await check("The Sheet opens with the sidebar", () => menu.getByRole("button", { name: /All links/ }).isVisible());
  await check("The Sheet has no handle", async () => (await menu.getByRole("separator").count()) === 0);
  await check("The Sheet finished sliding in", async () => (await menu.boundingBox())?.x === 0);
  await shot("04-mobile-390");
}) satisfies Journey;
