import { settle, WIDTHS } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, d1, check, step, shot, note }) => {
  const url = "https://x.com/sama/status/1598038818472759297";
  await step("Save a public reply while both embed sources are down");
  await page.getByRole("button", { name: "Add link" }).first().click();
  await page.getByRole("dialog", { name: "Commands" }).getByRole("combobox").fill(url);
  await page.keyboard.press("Enter");
  await check("Save is available", () => page.getByRole("option", { name: /^Save 1 link/ }).isVisible());
  await page.keyboard.press("Enter");
  const preview = await check("Only the preview was stored", async () => {
    const link = await api.link(url);
    return link && !link.processing && link.content_source === "preview" && link.content_state === "partial" && link;
  }, { timeout: 60_000 });
  await page.getByText(preview.title, { exact: true }).first().click();
  await page.getByRole("region", { name: "Content" }).scrollIntoViewIfNeeded();
  await check("The inspector offers a retry", () => page.getByRole("button", { name: "Retry getting content" }).isVisible());
  await settle(page);
  await shot("01-preview");

  await step("Re-extract just this link after the public widget recovers");
  const dialog = page.getByRole("dialog", { name: /^Refetch from/ });
  // The inspector changes layout with the width and closes its dialog, so it is opened at each one; 1280 last, to confirm there.
  for (const width of [...WIDTHS].reverse()) {
    await page.setViewportSize({ width, height: 820 });
    await settle(page);
    await page.getByRole("button", { name: "Refetch" }).click();
    await check(`Refetch opens for this link and says nothing about charges at ${width}px (FAC-638)`, async () =>
      (await dialog.isVisible()) && !/charge|cost|billed|browser time/i.test(await dialog.innerText()));
    await settle(page);
    await shot(`02-confirm-${width}`);
    if (width === 1280) break;
    await page.keyboard.press("Escape");
    await check(`Escape closes it at ${width}px`, async () => !(await dialog.isVisible()));
  }
  await dialog.getByRole("button", { name: "Refresh preview & content" }).click();
  await check("The same link now has the post", async () => {
    const link = await api.link(url);
    return link?.id === preview.id && !link.processing && link.title === "Sam Altman (@sama) on X" && link.content_source === "x-post" && link.content_state === "ready";
  }, { timeout: 60_000 });
  const { markdown } = await api.get(`/links/${preview.id}/content`);
  await check("The stored reply includes the author and its parent", () =>
    markdown.includes("Sam Altman (@sama)") && markdown.includes("helpful assistants") && markdown.includes("Replying to @sama: language interfaces"));
  const calls = d1("SELECT service FROM usage_events WHERE link_id=? AND service LIKE 'browser-%'", preview.id);
  await check("Neither extraction used Browser Run", () => !calls.length);
  await note("reply", { url, markdown, calls });
  await check("The inspector shows the parent", () => page.getByRole("region", { name: "Content" }).getByText(/Replying to @sama: language interfaces/).isVisible());
  await settle(page);
  await shot("03-reply");
}) satisfies Journey;
