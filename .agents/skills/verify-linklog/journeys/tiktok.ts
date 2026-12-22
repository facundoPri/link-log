import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";
import { limitedVideo, nasaCaption, nasaVideo, shellMarkdown } from "../../../../qa/video/tiktok";

export default (async ({ page, api, d1, step, check, shot, note }) => {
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
    await page.getByRole("region", { name: "Content" }).scrollIntoViewIfNeeded();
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
    if (name === "public") {
      await step("Re-extract one link that used to contain only a web shell");
      await api.send("PUT", `/links/${link.id}/content`, { markdown: shellMarkdown });
      d1("UPDATE links SET title='TikTok - Make Your Day', title_source='metadata', description='', content_source='web', content_details=NULL WHERE id=?", link.id);
      await page.reload();
      await page.getByText("TikTok - Make Your Day", { exact: true }).first().click();
      await page.getByRole("region", { name: "Content" }).scrollIntoViewIfNeeded();
      await check("The old shell is stored", async () => (await api.get(`/links/${link.id}/content`)).markdown === shellMarkdown);
      await page.getByRole("button", { name: "Refetch" }).click();
      const dialog = page.getByRole("dialog", { name: /^Refetch from/ });
      await settle(page);
      await shot("retry-confirm");
      await dialog.getByRole("button", { name: "Refresh preview & content" }).click();
      await check("The original link now has the NASA post", async () => {
        const l = await api.link(url);
        return l?.id === link.id && !l.processing && l.title === link.title && l.content_source === "tiktok-video"
          && l.content_state === "ready" && (await api.get(`/links/${link.id}/content`)).markdown.includes(nasaCaption);
      }, { timeout: 60_000 });
      await check("The inspector shows the restored caption", () => page.getByRole("region", { name: "Content" }).getByText(nasaCaption, { exact: true }).isVisible());
      await settle(page);
      await shot("retry-restored");
    }
    await check("No Browser Run calls for the post", () => !d1("SELECT service FROM usage_events WHERE link_id=? AND service LIKE 'browser-%'", link.id).length);
    await settle(page);
    await page.keyboard.press("Escape");
    await check("Inspector closes", async () => await page.getByRole("button", { name: "Close inspector" }).count() === 0);
  }
}) satisfies Journey;
