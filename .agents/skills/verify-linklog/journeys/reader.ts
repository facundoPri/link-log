import { settle, WIDTHS } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, apiAs, fixture, step, check, shot, d1 }) => {
  const url = fixture("article", "night-buses");
  const second = fixture("article", "platforms");
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, (route) => route.abort());
  await api.send("POST", "/links", { url: second });
  await api.send("POST", "/links", { url, tags: ["Transit", "Design"] });
  const link = await check("Both extractions settled", async () => {
    const a = await api.link(url), b = await api.link(second);
    return a?.content_state === "ready" && !a.processing && b?.content_state === "ready" && !b.processing && a;
  });
  const base = `/links/${link.id}`;
  const map = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 60"><rect width="80" height="60" fill="#153447"/><path d="M0 40H40L60 20H80" fill="none" stroke="#f8b853" stroke-width="4"/><path d="M10 0V20L50 60" stroke="#56cdcb" stroke-width="4"/><circle cx="30" cy="40" r="5" fill="white"/></svg>';
  d1("UPDATE links SET title=?, image=? WHERE id=?", "A map for the last bus", "data:image/svg+xml," + encodeURIComponent(map), link.id);
  const older = "Field notes from the [depot](https://depot.example/).";
  const article = [
    "At **one in the morning**, a timetable is a map. The route home depends on which bus is still running when the train reaches the platform.",
    "We walked from the station to the river and timed the crossing twice. The last connection leaves three minutes before the lights change on the bridge.",
    ...Array.from({ length: 8 }, (_, i) => `## Stop ${i + 1} on the night route\n\nThe [route diagram](https://routes.example/${i}) shows the stops in order. We marked the ones served after midnight and drew the walk to the next shelter.`),
    "The first tram passed at dawn.",
  ].join("\n\n");
  for (const markdown of [older, article]) await api.send("PUT", base + "/content", { markdown });
  for (const path of ["/versions", "/content?version=2"])
    await check("A second account cannot read " + path, () => apiAs(1).get(base + path).then(() => false, (e) => String(e).includes("404")));

  const reader = page.getByRole("region", { name: "Link inspector" });
  const button = (name: string) => reader.getByRole("button", { name, exact: true });
  const row = (id: string) => page.locator(`[data-pick-id="${id}"] p`).first();
  const jump = async (name: string) => {
    await button("Jump to section").click();
    await page.getByRole("menuitem", { name: new RegExp("^" + name) }).click();
    await check(name + " focused directly below header", () => reader.getByRole("region", { name, exact: true }).evaluate((el) =>
      el === document.activeElement && Math.abs(el.getBoundingClientRect().top - el.parentElement!.getBoundingClientRect().top) < 2));
  };
  for (const width of WIDTHS) {
    await step("Read, navigate and edit at " + width);
    await page.setViewportSize({ width, height: 820 });
    await page.emulateMedia({ reducedMotion: width === 320 ? "reduce" : "no-preference" });
    await page.reload();
    await row(link.id).click();
    await button("Choose content version, v3").waitFor();
    await settle(page);
    await check("Reader fits at " + width, () => reader.evaluate((el) => [...el.querySelectorAll("section")].every((node) => node.scrollWidth <= node.clientWidth + 1)));
    await shot("reader-" + width);
    await button("Copy URL").focus();
    await check("Keyboard focus shows Copy URL", () => page.getByRole("tooltip", { name: "Copy URL" }).isVisible());
    await button("Copy URL").click();
    await check("URL copied", async () => await page.evaluate(() => navigator.clipboard.readText()) === url);
    await check("The original opens in a new tab", async () => {
      const anchor = reader.getByRole("link", { name: "Open link in new tab" });
      return await anchor.getAttribute("href") === url && await anchor.getAttribute("target") === "_blank";
    });
    await button("Choose content version, v3").click();
    await page.getByRole("menuitem", { name: /^v2/ }).click();
    await button("Copy v2 Markdown").click();
    await check("The older Markdown is copied verbatim", async () => await page.evaluate(() => navigator.clipboard.readText()) === older);
    await check("Older versions are read only", async () => !(await reader.getByRole("button", { name: /^Edit v/ }).count()));
    await reader.getByLabel("Markdown", { exact: true }).click();
    await check("Source matches v2", async () => await reader.locator("pre").textContent() === older);
    await reader.getByLabel("Preview", { exact: true }).click();
    await jump("Links");
    await reader.getByRole("link", { name: "Open depot" }).waitFor();
    await jump("Content");
    await button("Choose content version, v2").click();
    await page.getByRole("menuitem", { name: /^v3/ }).click();
    await button("Edit v3 Markdown").click();
    const editor = reader.getByRole("textbox");
    await check("Editor starts with current Markdown", async () => await editor.inputValue() === article);
    await editor.fill("A draft to keep");
    if (width === 1280) {
      await row((await api.link(second)).id).click();
      await button("Edit v1 Markdown").waitFor();
      await row(link.id).click();
      await check("Draft survived switching links", async () => await editor.inputValue() === "A draft to keep");
    }
    await editor.press("Escape");
    await check("Escape cancels without closing", async () => await reader.isVisible() && !await editor.count());
    await jump("Links");
    await shot("links-" + width);
    await jump("Analysis");
    await jump("Details");
    await shot("details-" + width);
    await jump("Source");
    await button("Refetch").click();
    const dialog = page.getByRole("dialog", { name: /^Refetch from/ });
    await check("Replacement visible, nothing about charges", async () => /Replaces v3/.test(await dialog.innerText()) && !/charge|cost/i.test(await dialog.innerText()));
    await settle(page);
    await shot("refetch-" + width);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await check("Focus returns to Refetch", () => button("Refetch").evaluate((node) => document.activeElement === node));
  }
  await step("Retry only the failed preview");
  d1("UPDATE links SET status='failed' WHERE id=?", link.id);
  await page.reload();
  await row(link.id).click();
  await button("Refetch").click();
  await page.getByRole("radio", { name: /Fetch preview only/ }).click();
  await shot("retry-preview");
  await page.getByRole("button", { name: "Fetch preview only" }).click();
  await check("Preview changes independently", async () => {
    const updated = await api.link(url);
    return updated.status === "ready" && !updated.processing && updated.content_version === 3;
  });
  await page.reload();
  await row(link.id).click();
  await step("Confirm full refresh and read the previous manual text");
  await button("Refetch").click();
  await page.getByRole("button", { name: "Refresh preview & content" }).click();
  await check("Full refresh saved new text", async () => (await api.link(url)).content_version === 4);
  await check("Archived v3 remains readable", async () => (await api.get(base + "/content?version=3")).markdown === article);
  await button("Choose content version, v4").waitFor();
}) satisfies Journey;
