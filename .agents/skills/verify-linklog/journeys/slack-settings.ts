// slack-settings (FAC-322): connect Linklog to Slack and choose channels from Settings › Slack, with no
// console. "Add to Slack" sends the browser to slack.com's authorize page, which scripts/slack.ts answers; the
// Web API behind it is qa/video/fake-slack.ts. Each run uses a new fake workspace. Disconnect is not here yet.
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

export default (async ({ page, api, pageAs, ui, step, check, shot, aria, note }) => {
  const team = `T0QA${Date.now() % 1_000_000}`;
  const teamName = `QA Settings ${team.slice(-4)}`;
  const mine = async () => (await api.get("/slack/connections")).connections.find((c: { teamId: string }) => c.teamId === team);
  const slack = page.getByRole("region", { name: "Slack" });
  const params = (p: typeof page) => new URL(p.url()).searchParams;

  await step("Open Settings: the Slack section offers Add to Slack as a link to /api/slack/install");
  await page.goto(`${ui}/settings/slack`);
  const add = slack.getByRole("link", { name: "Add to Slack" });
  await check("Add to Slack is a link to /api/slack/install", async () => (await add.getAttribute("href")) === "/api/slack/install");
  await shot("01-before-connecting");

  await step("Click Add to Slack and Allow on Slack's (fake) page");
  await answerSlackAuthorize(page, { team, teamName, user: "U_A1" });
  await add.click();
  await check("lands on Settings › Slack with the toast, and ?slack= is gone from the address", async () =>
    new URL(page.url()).pathname === "/settings/slack" && !params(page).has("slack") && (await page.getByText("Linklog was added to Slack").isVisible()));
  await shot("02-connected");
  await check("API: the connection exists", mine);
  const connection = slack.getByRole("listitem").filter({ has: page.getByRole("heading", { name: teamName }) });
  await check("the workspace is listed with the three channels U_A1 shares with the bot", async () => {
    const names = await connection.getByRole("checkbox").count();
    return names === 3 && (await connection.getByText("/invite @Linklog").isVisible());
  });
  await check("the invite hint reads 'Missing a channel? /invite @Linklog in Slack.'", async () => (await connection.getByText(/^Missing a channel\?/).textContent())?.replace(/\s+/g, " ").trim() === "Missing a channel? /invite @Linklog in Slack.");

  await step("With no channel picked, the search for the import leads to what it needs");
  await page.getByRole("combobox", { name: "Search settings" }).fill("import earlier");
  await page.keyboard.press("Enter");
  await check("It says to pick a channel first", async () => (await page.evaluate(() => document.activeElement?.textContent ?? "")).startsWith("Pick a channel to save its links."));

  await step("Reload: the outcome toast does not come back");
  await page.reload();
  await check("no toast after a reload", async () => (await slack.getByRole("listitem").count()) > 0 && !(await page.getByText("Linklog was added to Slack").isVisible()));

  await step("Tick links and a-private, untick a-private again");
  const box = (name: string) => connection.getByRole("checkbox", { name: new RegExp(name) });
  await box("links").click();
  await check("API: the channel is saved", async () => (await mine())?.channels.join() === "C0LINKS");
  await box("a-private").click();
  await check("API: both are saved", async () => [...(await mine()).channels].sort().join() === "C0LINKS,G0PRIV1");
  await box("a-private").click();
  await check("API: only links remains", async () => (await mine())?.channels.join() === "C0LINKS");
  await check("UI: links is ticked, the others are not", async () =>
    (await box("links").isChecked()) && !(await box("a-private").isChecked()) && !(await box("read-later").isChecked()));
  await shot("03-picked");

  await step("Reload: the pick is kept");
  await page.reload();
  await check("links is still ticked after a reload", async () => box("links").isChecked());
  await aria("04-settings-slack");

  await step("Cancel on Slack's page, then try Demo A's Slack identity as Demo B");
  await answerSlackAuthorize(page, "cancel");
  await slack.getByRole("link", { name: "Add to Slack" }).click();
  await check("cancel shows the denied toast and strips the address", async () =>
    !params(page).has("slack") && (await page.getByText("Linklog wasn't added to Slack.").isVisible()));
  await shot("05-denied");
  const b = await pageAs(1);
  await b.goto(`${ui}/settings/slack`);
  await answerSlackAuthorize(b, { team, teamName, user: "U_A1" });
  await b.getByRole("region", { name: "Slack" }).getByRole("link", { name: "Add to Slack" }).click();
  await check("Demo B sees the taken toast and no workspace", async () =>
    (await b.getByText("already linked to another Linklog account").isVisible()) && (await b.getByRole("heading", { name: teamName }).count()) === 0);
  await shot("06-taken", b);

  await step("At 390 px a channel name of 80 characters with only underscores wraps inside the card");
  const longName = "a_really_long_channel_name_with_underscores_and_words_that_keeps_going_".padEnd(80, "x");
  const longChannels = (route: import("playwright-core").Route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ channels: [{ id: "C0LONG1", name: longName, isPrivate: false }], selected: [] }) })
      : route.continue();
  await page.route("**/api/slack/connections/*/*/channels", longChannels);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.reload();
  await check("the long name is listed", () => connection.getByText(longName).isVisible());
  await check("the page has no horizontal scroll", () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await check("the name stays inside the Slack card", async () => {
    const card = await slack.boundingBox(), label = await connection.getByText(longName).boundingBox();
    return !!card && !!label && label.x + label.width <= card.x + card.width;
  });
  await shot("07-long-channel-name-390");
  await page.unroute("**/api/slack/connections/*/*/channels", longChannels);
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("The first workspace has no channels, the second has: the search leads to the ones that can be picked");
  const two = ["T0QNONE", "T0QSOME"].map((teamId, i) => ({ teamId, teamName: `Workspace ${i + 1}`, slackUserId: "U_A1", channels: [], installedAt: 2 - i }));
  await page.route("**/api/slack/connections", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ connections: two }) }));
  await page.route(/\/api\/slack\/connections\/T0Q(NONE|SOME)\//, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ channels: route.request().url().includes("T0QNONE") ? [] : [{ id: "C0SOME", name: "links", isPrivate: false }], selected: [], imports: [] }) }));
  await page.reload();
  await check("Both workspaces are listed", async () => (await slack.getByText(/^No channels yet/).isVisible()) && (await slack.getByRole("checkbox", { name: /links/ }).isVisible()));
  await page.getByRole("combobox", { name: "Search settings" }).fill("channels that save");
  await page.keyboard.press("Enter");
  await check("The keyboard is on the second workspace's channel", () => page.evaluate(() => document.activeElement?.id.includes("C0SOME")));
  await page.unroute("**/api/slack/connections");
  await page.unroute(/\/api\/slack\/connections\/T0Q(NONE|SOME)\//);

  await step("A connection Linklog can no longer read (409 slack-reconnect) shows Connect again");
  await page.route("**/api/slack/connections/*/*/channels", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Linklog can no longer read this Slack connection. Add Linklog to Slack again.", code: "slack-reconnect" }) })
      : route.continue(),
  );
  await page.reload();
  const again = slack.getByRole("link", { name: "Connect again" });
  await check("Connect again points to /api/slack/install", async () => (await again.getAttribute("href")) === "/api/slack/install");
  await shot("08-connect-again");
  await note("connection", await mine());
}) satisfies Journey;
