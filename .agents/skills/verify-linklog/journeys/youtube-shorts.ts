import { widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

export default (async (ctx) => {
  const { page, api, check, step } = ctx;
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  const panel = page.getByRole("region", { name: "Content" });
  const close = page.getByRole("complementary").getByRole("button", { name: "Close inspector", exact: true });
  async function capture(name: string) {
    await widthSweep(ctx, name);
    await check("The mobile drawer has closed", async () => await panel.count() === 1 && await page.getByRole("complementary").getByRole("region", { name: "Content" }).isVisible());
  }
  async function save(id: string, state: string) {
    const url = "https://www.youtube.com/shorts/" + id;
    await page.getByRole("button", { name: "Add link" }).first().click();
    await page.getByRole("dialog", { name: "Commands" }).getByRole("combobox").fill(url);
    await page.keyboard.press("Enter");
    await check("One link to save", () => page.getByRole("option", { name: /^Save 1 link/ }).isVisible());
    await page.keyboard.press("Enter");
    const link = await check("Library settles as " + state, async () => {
      const l = await api.link(url);
      return l && !l.processing && l.content_state === state && l;
    }, { timeout: 60000 });
    await page.getByText(link.title, { exact: true }).first().click();
    await page.getByRole("region", { name: "Content" }).scrollIntoViewIfNeeded();
    if (state === "partial") {
      await check("Only the title is stored", async () => (await api.get(`/links/${link.id}/content`)).markdown === link.title);
      await check("Metadata remains labeled", () => panel.getByText("Metadata available as content").isVisible());
    }
    return link;
  }
  async function saved(link: { id: string; url: string }, language: string) {
    const text = "Fixture speech in " + language;
    await check("Transcript saved", async () => {
      const l = await api.link(link.url);
      return !l.processing && l.content_state === "ready" && (await api.get(`/links/${link.id}/content`)).markdown.includes(text);
    });
    await check("Transcript visible", () => panel.getByText(text, { exact: false }).isVisible());
  }

  await step("A single Spanish track with no original audio signal needs an explicit choice");
  const spanish = await save("QAesUnknown", "partial");
  const select = panel.getByRole("button", { name: "Use Spanish (auto-generated)" });
  await check("One-click choice", () => select.isVisible());
  await capture("choose");
  await select.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Refresh preview & content" }).click();
  await saved(spanish, "es");
  await check("Manual choice recorded", () => panel.getByText(/es · selected manually/).isVisible());
  await capture("selected");
  await page.getByRole("button", { name: "Refetch" }).click();
  await page.getByRole("dialog", { name: /^Refetch from/ }).getByRole("button", { name: "Refresh preview & content" }).click();
  await check("Re-extraction keeps the manual choice", async () => {
    const link = await api.link(spanish.url);
    return !link.processing && link.content_version === spanish.content_version + 2;
  }, { timeout: 60000 });
  await saved(spanish, "es");
  await close.click();

  await step("Explicit original audio selects Spanish in Library and Browser");
  await saved(await save("QAesOrigina", "ready"), "es");
  await check("Browser reads the same video", async () => (await api.get("/browser/youtube/QAesOrigina/transcript")).language === "es");
  await close.click();

  await step("No captions");
  await save("QAnoCaption", "partial");
  await check("No public captions", () => panel.getByText(/no public captions/).isVisible());
  await capture("none");
  await close.click();

  await step("Use a visible transcript when YouTube restricts the server");
  const restricted = await save("QArestrict1", "partial");
  await check("Restricted, not missing", () => panel.getByText(/YouTube restricted access/).isVisible());
  await check("Watch link uses the same ID", async () =>
    await panel.getByRole("link", { name: "Open YouTube" }).getAttribute("href") === "https://www.youtube.com/watch?v=QArestrict1");
  await capture("restricted");
  await panel.getByRole("button", { name: "Paste transcript" }).click();
  const editor = panel.getByRole("textbox", { name: "Transcript text" });
  await editor.fill("0:00\nBeginning\n0:15\nEnd");
  await panel.getByRole("button", { name: "Format timestamps" }).click();
  const transcript = "[0:00] Beginning\n\n[0:15] End";
  await check("Review before saving", async () => await editor.inputValue() === transcript &&
    (await api.get(`/links/${restricted.id}/content`)).markdown === restricted.title);
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await check("Manual text replaces the preview", async () =>
    (await api.get(`/links/${restricted.id}/content`)).markdown === transcript &&
    (await api.link(restricted.url)).content_source === "manual" &&
    await panel.getByText("Saved manually").isVisible() && !await panel.getByText("Extraction incomplete").count());
  await check("The previous version is still readable", async () =>
    (await api.get(`/links/${restricted.id}/content?version=1`)).markdown === restricted.title);
  await capture("pasted");
  await close.click();

  await step("Retry a failed lookup");
  const retry = await save("QAtryAgain1", "partial");
  await check("Temporary failure", () => panel.getByText(/captions could not be fetched/).isVisible());
  await capture("retry");
  await panel.getByRole("button", { name: "Retry getting content" }).click();
  await page.getByRole("button", { name: "Retry content only" }).click();
  await saved(retry, "en");
}) satisfies Journey;
