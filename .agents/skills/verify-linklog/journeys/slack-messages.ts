// slack-messages (FAC-321, slice 321b): a message Demo A posts in a Slack channel they chose lands in their library.
// Demo A adds Linklog to Slack (as slack-connect.ts does) and picks one channel; then signed message events go to
// /api/slack/events the way Slack sends them (qa/video/slack-events.ts). Activity names the batch
// `Extract context · Slack · <workspace>` and Settings › Usage gets a `Slack: <workspace>` row. Messages from another
// channel, an unlinked author or a bot save nothing, and a redelivery adds nothing. Each run uses a new fake workspace.
import { messageEvent, postSlackEvent } from "../../../../qa/video/slack-events";
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

export default (async ({ page, api, apiAs, ui, fixture, step, check, shot, aria, note }) => {
  const stamp = Date.now() % 1_000_000;
  const team = `T0QM${stamp}`, teamName = `QA Acme ${stamp}`;
  const send = (m: { user?: string; channel?: string; text: string; botId?: string }, retry?: number, event = messageEvent({ team, user: "U_A1", channel: "C0READ1", ...m })) =>
    postSlackEvent(ui, event, { retry }).then((res) => ({ status: res.status, event }));
  const urls = { one: fixture("article", "slack-one"), two: fixture("article", "slack-two_"), other: fixture("article", "slack-other"), bot: fixture("article", "slack-bot"), b: fixture("article", "slack-b") };
  const has = async (url: string, as = api) => (await as.library()).links.some((l: { original_url: string }) => l.original_url === url);
  const before = await api.get("/usage/summary");

  await step("Set up: add Linklog to Slack as U_A1 and choose #read-later only");
  await answerSlackAuthorize(page, { team, teamName, user: "U_A1" });
  await page.goto(`${ui}/api/slack/install`);
  await check("lands on /settings?slack=connected", () => new URL(page.url()).searchParams.get("slack") === "connected");
  await check("PUT channels stores C0READ1", async () => (await api.send("PUT", `/slack/connections/${team}/U_A1/channels`, { channels: ["C0READ1"] })).channels.join() === "C0READ1");

  await step("Slack delivers a message U_A1 wrote in #read-later, with two links in Slack's markup");
  const sent = await send({ text: `two reads: <${urls.one}|One> and <${urls.two}|Two>` });
  await check("the events route answers 200", () => sent.status === 200);
  const batch = await check("API: both links are in Demo A's library, the `_` kept, in one batch from Slack", async () => {
    const lib = await api.library();
    const saved = lib.links.filter((l: { original_url: string }) => l.original_url === urls.one || l.original_url === urls.two);
    const b = lib.batches.find((x: { config: string }) => JSON.parse(x.config).teamId === team);
    return saved.length === 2 && b && JSON.parse(b.config).source === "slack" && JSON.parse(b.config).teamName === teamName && b;
  });
  await note("01-batch", batch);

  await step("Activity names the batch after the workspace");
  await page.goto(ui);
  await page.getByRole("button", { name: /^(Activity|Extracting)/ }).click();
  const sheet = page.getByRole("dialog", { name: "Activity" });
  const label = `Extract context · Slack · ${teamName}`;
  await check(`Activity shows "${label}"`, () => sheet.getByText(label, { exact: true }).first().isVisible());
  await page.waitForTimeout(600); // let the sheet finish sliding in before the screenshot
  await shot("02-activity-slack-batch");
  await aria("02-activity-slack-batch");

  await step("Messages that must not land: another channel, an unlinked author, a bot; then a redelivery");
  const ignored = [
    await send({ channel: "C0LINKS", text: `<${urls.other}>` }),
    await send({ user: "U_B1", text: `<${urls.b}>` }),
    await send({ botId: "B0QABOT", text: `<${urls.bot}>` }),
  ];
  await check("each answers 200", () => ignored.every((r) => r.status === 200));
  const again = await send({ text: "" }, 1, sent.event);
  await check("the redelivery answers 200", () => again.status === 200);
  await check("API: none of those links is in Demo A's library", async () => !(await has(urls.other)) && !(await has(urls.bot)) && !(await has(urls.b)));
  await check("API: nor in Demo B's", async () => !(await has(urls.b, apiAs(1))));
  await check("API: the redelivery added no batch", async () => (await api.library()).batches.filter((x: { config: string }) => JSON.parse(x.config).teamId === team).length === 1);

  await step("Settings › Usage lists the workspace with its two Links; Web and the API keys are unchanged");
  const usage = await check("API: month.slack has the workspace with 2 links", async () => {
    const u = await api.get("/usage/summary");
    return u.month.slack.find((w: { teamId: string }) => w.teamId === team)?.links === 2 && u;
  });
  await check("API: Web and API key counts unchanged", () => usage.month.web === before.month.web && JSON.stringify(usage.month.apiKeys) === JSON.stringify(before.month.apiKeys));
  await note("03-usage", usage.month);
  await page.goto(`${ui}/settings`);
  const by = page.getByRole("region", { name: "Usage" }).getByRole("list", { name: "Links saved by source" });
  await check(`Usage lists "Slack: ${teamName}" with 2`, async () => (await by.getByRole("listitem").filter({ hasText: `Slack: ${teamName}` }).textContent())?.endsWith("2"));
  await by.scrollIntoViewIfNeeded();
  await shot("04-usage-slack-row");
  await aria("04-usage-slack-row");
}) satisfies Journey;
