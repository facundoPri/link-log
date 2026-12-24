// slack-import-settings (FAC-323, slice 323c): Settings › Slack offers "Import earlier links" on an allowed channel,
// shows the import's progress without a reload (also after leaving and coming back), Cancel, the finished copy, and
// a Slack refusal in plain words, at 1280, 390 and 320 px. Demo A connects two fake workspaces
// (qa/video/fake-slack.ts): one whose #read-later history pages 15 at a time a minute apart, and a REVOKED one that
// answers the first page and then token_revoked. Takes about 4 minutes; run it on a fresh instance, because the fake
// history's URLs are the same every run.
import type { Page } from "playwright-core";
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

export default (async ({ page, api, ui, fixture, step, check, shot, aria, note }) => {
  const stamp = Date.now() % 1_000_000;
  const teamName = `QA Import ${stamp}`, revokedName = `QA Revoked ${stamp}`;
  const slack = page.getByRole("region", { name: "Slack" });
  const workspace = (name: string) => slack.getByRole("listitem").filter({ has: page.getByRole("heading", { name }) });
  const main = workspace(teamName), revoked = workspace(revokedName);
  const importButton = (w = main) => w.getByRole("button", { name: "Import earlier links from #read-later" });
  const cancelButton = main.getByRole("button", { name: "Cancel the import of #read-later" });
  const progress = main.getByText(/^Importing… /);
  const read = async () => Number(/(\d+) messages? read/.exec((await progress.textContent()) ?? "")?.[1] ?? -1);
  const fits = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  const insideCard = async (text: RegExp) => {
    const card = await slack.boundingBox(), line = await main.getByText(text).boundingBox();
    return !!card && !!line && line.x >= card.x && line.x + line.width <= card.x + card.width;
  };

  await step("Set up: a link saved today; Demo A adds Linklog to Slack in two workspaces from Settings");
  const today = fixture("article", "saved-today");
  await api.send("POST", "/links", { url: today });
  await page.goto(`${ui}/settings/slack`);
  for (const [team, name] of [[`T0QC${stamp}`, teamName], [`T0REVOKED${stamp}`, revokedName]] as const) {
    await answerSlackAuthorize(page, { team, teamName: name, user: "U_A1" });
    await slack.getByRole("link", { name: "Add to Slack" }).click();
    await check(`${name} is listed with its channels`, async () => (await workspace(name).getByRole("checkbox").count()) === 3);
  }

  await step("Before a channel is allowed nothing is offered; allowing #read-later offers Import earlier links");
  await check("no Import earlier links yet", async () => (await main.getByRole("button", { name: /^Import earlier links/ }).count()) === 0);
  await main.getByRole("checkbox", { name: /read-later/ }).click();
  await check("#read-later offers Import earlier links", () => importButton().isEnabled());
  await check("#links, not allowed, offers nothing", async () => (await main.getByRole("button", { name: "Import earlier links from #links" }).count()) === 0);
  await shot("01-offered");

  await step("Start it: progress, the can-take-a-while note, Cancel, and the action disabled");
  await importButton().click();
  await check("the row says it is importing", () => progress.isVisible());
  await check("the note says it can take a while and the page can be left", () => main.getByText(/about 900 messages an hour\. You can leave this page\./).isVisible());
  await check("Cancel is offered", () => cancelButton.isEnabled());
  await check("Import earlier links is disabled while it runs", () => importButton().isDisabled());
  await check("progress moves without a reload: the first page's 15 messages", async () => (await read()) >= 15, { timeout: 45_000 });
  await shot("02-running-1280");
  await aria("02-running-1280");

  await step("The REVOKED workspace's import fails on its second page and says why in plain words");
  await revoked.getByRole("checkbox", { name: /read-later/ }).click();
  await importButton(revoked).click();

  await step("Leave Settings and come back: the same import, still progressing");
  await page.goto(ui);
  await page.goto(`${ui}/settings/slack`);
  await check("the row shows the import after coming back", async () => (await read()) >= 15);

  await step("Cancel: the import stops; the row says how many Links and offers the action again");
  await cancelButton.click();
  const cancelled = main.getByText(/^Import cancelled · \d+ Links?$/);
  await check("Import cancelled · N Links", () => cancelled.isVisible());
  await check("Import earlier links is offered again", () => importButton().isEnabled());
  await note("03-cancelled", { line: await cancelled.textContent() });
  await shot("03-cancelled");

  await step("At 390 and 320 px the cancelled row fits in the card");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await check(`${width} px: no horizontal scroll`, () => fits(page));
    await check(`${width} px: the line stays inside the card`, () => insideCard(/^Import cancelled/));
    await main.scrollIntoViewIfNeeded();
    await shot(`04-cancelled-${width}`);
  }

  await step("Resume from 320 px: the running row (note and two buttons) fits too");
  await importButton().click();
  await check("it runs again", () => progress.isVisible());
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await check(`${width} px: no horizontal scroll while running`, () => fits(page));
    await check(`${width} px: the progress line stays inside the card`, () => insideCard(/^Importing… /));
    await main.scrollIntoViewIfNeeded();
    await shot(`05-running-${width}`);
  }
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("The REVOKED workspace's row shows Slack's refusal and offers the action again");
  await check("the reason in plain words", () => revoked.getByText("Slack no longer lets Linklog read this workspace. Add Linklog to Slack again, then import again.").isVisible(), { timeout: 90_000 });
  // Its first page's links were already in the library (the other workspace has the same history): 0 new Links, so
  // the row doesn't mention Links kept.
  await check("no line about Links kept, as it added none", async () => (await revoked.getByText(/already imported stay/).count()) === 0);
  await check("Import earlier links is offered again", () => importButton(revoked).isEnabled());
  await revoked.scrollIntoViewIfNeeded();
  await shot("06-failed");

  await step("It finishes: Imported N Links from #read-later, and the action is gone");
  const finished = main.getByText(/^Imported \d+ Links? from #read-later$/);
  await check("Imported N Links from #read-later", () => finished.isVisible(), { timeout: 180_000 });
  await check("Import earlier links is no longer offered", async () => (await importButton().count()) === 0);
  await check("the count is the 22 Links the import added", async () => (await finished.textContent()) === "Imported 22 Links from #read-later");
  await main.scrollIntoViewIfNeeded();
  await shot("07-finished");
  await aria("07-finished");

  await step("The library: today's save first, the imported Links below it by their Slack date");
  await page.goto(ui);
  const titles = await check("API: today's link and the newest imported one have their titles", async () => {
    const all = (await api.library()).links as { original_url: string; title: string; last_saved_at: string }[];
    const first = all.find((l) => l.original_url === today);
    const imported = all.filter((l) => l.original_url.includes("/slack/history/")).sort((a, b) => b.last_saved_at.localeCompare(a.last_saved_at));
    return first?.title && imported[0]?.title && first.title !== imported[0].title && { today: first.title, newest: imported[0].title };
  }, { timeout: 60_000 });
  await check("today's link is listed above the newest imported one", async () => {
    const text = await page.locator("main").innerText();
    return text.includes(titles.today) && text.includes(titles.newest) && text.indexOf(titles.today) < text.indexOf(titles.newest);
  }, { timeout: 30_000 });
  await shot("08-library");
}) satisfies Journey;
