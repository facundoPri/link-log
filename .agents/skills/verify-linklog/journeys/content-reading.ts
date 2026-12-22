import { endInView, settle, WIDTHS, widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

export default (async (ctx) => {
  const { page, api, fixture, step, check, shot } = ctx;
  const panel = page.getByRole("region", { name: "Content" });
  const post = [
    "Field notes from the river",
    ...Array.from({ length: 18 }, (_, i) => `Stop ${i + 1} along the trail.`),
    `https://trail.example/${"riverside".repeat(25)}`,
    "The last stop is the old bridge.",
  ].join("\n\n");

  for (const kind of ["article-long", "article"]) {
    const url = fixture(kind, "reading");
    await api.send("POST", "/links", { url });
    const link = await check(`${kind} is ready`, async () => {
      const row = await api.link(url);
      return row?.content_state === "ready" && !row.processing && row;
    });
    const path = `/links/${link.id}/content`;
    const short = kind === "article";
    if (short) await api.send("PUT", path, { markdown: post });
    const tail = short ? "The last stop is the old bridge." : "TAIL-MARKER";
    const { markdown } = await api.get(path);
    await check(`${kind} has its final paragraph in storage`, () => markdown.trimEnd().endsWith(tail));

    for (const width of WIDTHS) {
      await step(`Read ${kind} at ${width}px`);
      await page.setViewportSize({ width, height: 820 });
      await page.reload();
      await page.getByText(link.title, { exact: true }).first().click();
      const last = panel.getByText(tail, { exact: true });
      await last.waitFor({ state: "attached" });
      await settle(page);
      if (short && width < 400) {
        const session = await page.context().newCDPSession(page);
        await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        for (let i = 0; i < 3; i++) {
          await session.send("Input.synthesizeScrollGesture", { x: width / 2, y: 700, yDistance: -300, gestureSourceType: "touch", speed: 1800 });
        }
        await session.detach();
      } else {
        await last.scrollIntoViewIfNeeded();
      }
      await check(`${kind} ends in view at ${width}px`, () => last.evaluate(endInView), { timeout: 2000 });
      await widthSweep(ctx, kind, { widths: [width] });
      await check("Content needs no expansion", async () => !(await panel.getByRole("button", { name: /^Show (more|less)$/ }).count()));
      await check("The preview fits the panel", () => panel.evaluate((el) => el.scrollWidth <= el.clientWidth));

      await panel.getByLabel("Markdown", { exact: true }).click();
      const source = panel.getByText(tail);
      await check("The source includes all saved text", async () => (await source.textContent()) === markdown);
      await source.evaluate((el) => el.scrollIntoView({ block: "end" }));
      await check(`Markdown wraps and ends in view at ${width}px`, () => source.evaluate(endInView), { timeout: 2000 });
      await shot(`${kind}-source-${width}`);
      await panel.getByLabel("Preview", { exact: true }).click();
    }
  }
}) satisfies Journey;
