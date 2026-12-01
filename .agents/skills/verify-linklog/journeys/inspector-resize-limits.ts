// inspector-resize-limits: the link side panel (inspector) is resized by dragging its left edge. The width stays within
// 320px and min(720px, 60% of the window), survives opening another link and a reload, and double-click restores 400px.
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const urls = [fixture("article", "one"), fixture("article", "two")];

  await step("Save two links and wait for their previews");
  for (const url of urls) await api.send("POST", "/links", { url });
  const links = [];
  for (const url of urls)
    links.push(
      await check(
        `API: ${url} ready`,
        async () => {
          const l = await api.link(url);
          return l && !l.processing && l;
        },
        { timeout: 60_000 },
      ),
    );

  await step("Open the first link");
  await page.reload();
  await page.getByText(links[0].title, { exact: true }).first().click();
  const handle = page.getByRole("separator", { name: "Resize inspector" });
  await check("The resize handle is visible", () => handle.isVisible());
  // The panel is the handle's parent. Read its width once two reads 120ms apart agree, so a drag that is still
  // settling is not measured half-way.
  const width = async () => {
    const read = () => handle.locator("..").evaluate((el) => Math.round(el.getBoundingClientRect().width));
    let a = await read();
    for (let i = 0; i < 25; i++) {
      await page.waitForTimeout(120);
      const b = await read();
      if (b === a) return b;
      a = b;
    }
    return a;
  };
  // Press on the handle (checked with elementFromPoint, a press beside it would select text instead), move to `x`, release.
  const drag = async (x: number, steps = 20) => {
    const box = (await handle.boundingBox())!;
    const [cx, cy] = [box.x + box.width / 2, 450];
    const hit = await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.getAttribute("aria-label"), [cx, cy]);
    if (hit !== "Resize inspector") throw new Error(`The pointer is not over the handle (over ${hit})`);
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(x, cy, { steps });
    await page.mouse.up();
    return width();
  };
  await check("The panel starts at 400px", async () => (await width()) === 400);

  await step("Drag the edge to the left: the panel grows");
  await check("Dragging to x=900 makes the panel 500px (1400 - 900)", async () => (await drag(900)) === 500);
  await shot("01-wider");

  await step("Limits at 1400px: past the window edges");
  await check("Far left stops at 720px", async () => (await drag(2)) === 720);
  await shot("02-max");
  await check("Far right stops at 320px", async () => (await drag(1399)) === 320);
  await shot("03-min");
  await check("Releasing outside the window clamps and ends the drag", async () => {
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, 450);
    await page.mouse.down();
    await page.mouse.move(-60, 450, { steps: 10 });
    await page.mouse.up();
    const w = await width();
    const body = await page.evaluate(() => document.body.style.cursor + "|" + document.body.style.userSelect);
    return w === 720 && body === "|";
  });

  await step("Set 520px, open another link: the width stays");
  await check("Dragging to x=880 makes the panel 520px", async () => (await drag(880)) === 520);
  await page.getByText(links[1].title, { exact: true }).first().click();
  await check("The second link shows the panel at 520px", async () => (await width()) === 520);
  await check("The width is stored in localStorage", async () => (await page.evaluate(() => localStorage.getItem("linklog.inspector"))) === "520");

  await step("Reload: the width stays");
  await page.reload();
  await page.getByText(links[1].title, { exact: true }).first().click();
  await check("After a reload the panel is still 520px", async () => (await width()) === 520);

  await step("Double-click the edge: back to 400px");
  await handle.dblclick();
  await check("The panel is 400px again", async () => (await width()) === 400);
  await check("400px is stored", async () => (await page.evaluate(() => localStorage.getItem("linklog.inspector"))) === "400");

  await step("A 1100px window caps the panel at 60% (660px)");
  await page.setViewportSize({ width: 1100, height: 800 });
  await check("Far left stops at 660px", async () => (await drag(2)) === 660);
  await shot("04-cap-1100");
  await note("widths", { default: 400, min: 320, max1400: 720, max1100: 660, kept: 520 });

  await step("Under 1100px the panel is a drawer with no handle");
  await page.setViewportSize({ width: 1000, height: 800 });
  await check("The resize handle is gone", async () => (await handle.count()) === 0);
  await shot("05-narrow");
}) satisfies Journey;
