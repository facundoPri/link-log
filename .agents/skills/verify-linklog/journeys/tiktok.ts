import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";
import { limitedVideo, nasaCaption, nasaVideo } from "../../../../qa/video/tiktok";

export default (async ({ page, api, step, check, shot, note }) => {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  for (const [name, post] of [["public", nasaVideo], ["partial", limitedVideo]] as const) {
    const url = post + "?qa=" + Date.now();
    await step(`Save the ${name} TikTok link`);
    await page.getByRole("button", { name: "Add link" }).first().click();
    const palette = page.getByRole("dialog", { name: "Commands" });
    await palette.getByRole("combobox").fill(url);
    await page.keyboard.press("Enter");
    await check("Save is offered", () => palette.getByRole("option", { name: /^Save 1 link to Library/ }).isVisible());
    await shot(name + "-save");
    await page.keyboard.press("Enter");
    const link = await check("Extraction settles", async () => {
      const l = await api.link(url);
      return l && !l.processing && ["ready", "partial", "failed"].includes(l.content_state) && l;
    }, { timeout: 60000 });
    const { markdown } = await api.get(`/links/${link.id}/content`);
    await note(name, { title: link.title, description: link.description, state: link.content_state, source: link.content_source, markdown });
    await page.reload();
    await page.getByText(link.title, { exact: true }).first().click();
    await page.getByRole("tab", { name: "Content" }).click();
    await settle(page);
    await shot(name + "-content");
    if (name === "public") {
      await check("NASA author and caption saved", () => link.content_source === "tiktok-video" && link.content_state === "ready"
        && link.title === "NASA (@nasa) on TikTok" && link.description === nasaCaption && markdown.includes(nasaCaption), { timeout: 500 });
      await check("Caption visible in the inspector and the list", async () => await page.getByText(nasaCaption, { exact: true }).count() >= 2);
    } else {
      await check("Partial post has an author and an explanation", () => link.content_state === "partial" && link.title.includes("Example Observatory") && markdown.includes("caption"));
      await check("Inspector explains the missing caption", () => page.getByRole("status").filter({ hasText: /caption/ }).first().isVisible());
    }
    await widthSweep({ page, check, shot, note }, name);
    const close = page.getByRole("button", { name: "Close inspector" });
    await check("Only the desktop inspector remains after resizing", async () => await close.count() === 1 && await close.isVisible());
    await close.click();
  }
}) satisfies Journey;
