// inspector-resize: dragging the inspector's edge tracks the pointer with no long task, doesn't remount the content,
// and the width stays for the next link and after a reload (FAC-560).
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const urls = [fixture("article-long", "one"), fixture("article-long", "two")];

  await step("Save two long pages and wait for their content");
  for (const url of urls) await api.send("POST", "/links", { url });
  const links = [];
  for (const url of urls)
    links.push(
      await check(
        `API: ${url} ready with content`,
        async () => {
          const l = await api.link(url);
          return l && !l.processing && l.content_state === "ready" && l;
        },
        { timeout: 60_000 },
      ),
    );

  await step("Open the first link in the reader");
  await page.reload();
  await page.getByText(links[0].title, { exact: true }).first().click();
  await page.getByRole("region", { name: "Content" }).scrollIntoViewIfNeeded();
  const handle = page.getByRole("separator", { name: "Resize inspector" });
  await check("Content is rendered", () => page.getByText(/HEAD-MARKER/).first().isVisible());
  await check("Handle is visible", () => handle.isVisible());
  const heading = await page.getByText(/HEAD-MARKER/).first().elementHandle();
  await page.evaluate(() => {
    const w = window as unknown as { __long: number[] };
    w.__long = [];
    new PerformanceObserver((list) => list.getEntries().forEach((e) => w.__long.push(e.duration))).observe({ entryTypes: ["longtask"] });
  });

  await step("Drag the edge to the left in 40 steps");
  const box = (await handle.boundingBox())!;
  const y = box.y + box.height / 2;
  let x = box.x + box.width / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  const misses: number[] = [];
  for (let i = 1; i <= 40; i++) {
    x -= 3;
    await page.mouse.move(x, y);
    // Two frames after the move (one for the browser to deliver the event, one to paint): the edge has to be under the pointer.
    const edge = await handle.evaluate(async (el) => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const r = el.getBoundingClientRect();
      return r.x + r.width / 2;
    });
    misses.push(Math.abs(edge - x));
  }
  await page.mouse.up();
  await note("edge-misses", misses);
  await check("The edge stayed within one step (3px) of the pointer at every step", () => Math.max(...misses) <= 3);
  const longTasks = await page.evaluate(() => (window as unknown as { __long: number[] }).__long);
  await note("long-tasks", longTasks);
  await check("No task over 50ms during the drag", () => longTasks.every((d) => d <= 50));
  await check("The content did not remount", () => heading!.evaluate((n) => n.isConnected));
  const width = await handle.locator("..").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await check("The panel is wider than before", () => width > 400);
  await shot("01-after-drag");

  await step("Open the second link: the width stays");
  await page.getByText(links[1].title, { exact: true }).first().click();
  await check("Width is kept for the next link", async () => Math.abs((await handle.locator("..").evaluate((el) => el.getBoundingClientRect().width)) - width) <= 1);
  await step("Reload: the width stays");
  await page.reload();
  await page.getByText(links[1].title, { exact: true }).first().click();
  await check("Width is kept after a reload", async () => Math.abs((await handle.locator("..").evaluate((el) => el.getBoundingClientRect().width)) - width) <= 1);
}) satisfies Journey;
