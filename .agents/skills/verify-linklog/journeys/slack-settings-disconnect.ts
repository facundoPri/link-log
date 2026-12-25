// slack-settings-disconnect (FAC-322): the whole Settings › Slack path on the QA fakes. Demo A connects from Settings,
// picks #read-later, a message posted there is saved and Usage names the workspace; then Disconnect: Cancel sends
// nothing, a stale list gets "already disconnected" and refreshes, a connection Linklog can't read offers Connect
// again, and Confirm deletes the connection, uninstalls the app (its last connection) and stops later messages.
import { messageEvent, postSlackEvent } from "../../../../qa/video/slack-events";
import type { Journey } from "../scripts/journey";
import { openSection } from "../scripts/helpers";
import { answerSlackAuthorize } from "../scripts/slack";

export default (async ({ page, api, ui, accounts, d1, fixture, step, check, shot, note }) => {
  const stamp = Date.now() % 1_000_000;
  const team = `T0QX${stamp}`, teamName = `QA Disconnect UI ${stamp}`;
  const mine = async () => (await api.get("/slack/connections")).connections.find((c: { teamId: string }) => c.teamId === team);
  const uninstalls = async () => ((await (await fetch(`${ui}/api/__qa/slack-calls?method=apps.uninstall`)).json()) as { calls: number }).calls;
  const hasLink = async (url: string) => (await api.library()).links.some((l: { original_url: string }) => l.original_url === url);
  const post = (url: string) => postSlackEvent(ui, messageEvent({ team, user: "U_A1", channel: "C0READ1", text: `<${url}>` }));
  const slack = page.getByRole("region", { name: "Slack" });
  const workspace = slack.getByRole("listitem").filter({ has: page.getByRole("heading", { name: teamName }) });
  const workspaceButton = (p: typeof page, name: string) => p.getByRole("button", { name: `Disconnect ${name}` });
  const urls = { before: fixture("article", "disconnect-before"), after: fixture("article", "disconnect-after") };

  // Another workspace whose stored token can't be read, as admin-alert-signals leaves one: its row in the list says almost
  // the same as the toast below.
  const unreadableTeam = `T0QU${stamp}`, unreadableName = `QA Unreadable ${stamp}`;
  d1(`INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,created_at,installed_at)
      SELECT ?,'U_A1',id,?,'unreadable','UBOT',?,? FROM "user" WHERE email=?`, unreadableTeam, unreadableName, new Date().toISOString(), Date.now(), accounts[0]!.email);

  await step("Connect from Settings and pick #read-later");
  await page.goto(`${ui}/settings/slack`);
  await answerSlackAuthorize(page, { team, teamName, user: "U_A1" });
  await slack.getByRole("link", { name: "Add to Slack" }).click();
  await check("the workspace is listed", () => workspace.isVisible());
  const row = slack.getByRole("listitem").filter({ has: page.getByRole("heading", { name: unreadableName }) });
  await check("the unreadable workspace says in its row that Linklog can no longer read it", () => row.getByRole("alert").getByText("Linklog can no longer read this Slack connection.").isVisible());
  await workspace.getByRole("checkbox", { name: /read-later/ }).click();
  await check("API: #read-later is saved", async () => (await mine())?.channels.join() === "C0READ1");

  await step("A message posted in #read-later is saved and Usage names the workspace");
  await check("the events route answers 200", async () => (await post(urls.before)).status === 200);
  await check("API: the link is in the library", () => hasLink(urls.before));
  await openSection(page, "Usage");
  await check(`Usage shows "${teamName}" with 1`, async () =>
    (await page.getByRole("list", { name: "Links saved by source" }).getByRole("listitem").filter({ hasText: teamName }).textContent())?.endsWith("1"));
  await shot("01-before-disconnect");
  await openSection(page, "Slack");

  await step("Disconnect, then Cancel: nothing is sent");
  const before = await mine();
  await workspace.getByRole("button", { name: `Disconnect ${teamName}` }).click();
  const dialog = page.getByRole("alertdialog");
  await check("the confirmation names the workspace", () => dialog.getByText(`Disconnect “${teamName}”?`).isVisible());
  await shot("02-confirm");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await check("the dialog closes and the connection is unchanged", async () => !(await dialog.isVisible()) && (await workspace.isVisible()) && (await mine())?.installedAt === before.installedAt);

  await step("A connection Linklog can't read (409 slack-reconnect) offers Connect again, and keeps the connection");
  const unreadable = (route: import("playwright-core").Route) =>
    route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Linklog can no longer read this Slack connection. Add Linklog to Slack again, then disconnect.", code: "slack-reconnect" }) });
  await page.route("**/api/slack/connections/*/*", (route) => (route.request().method() === "DELETE" ? unreadable(route) : route.fallback()));
  await workspace.getByRole("button", { name: `Disconnect ${teamName}` }).click();
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Linklog can no longer read this Slack connection. Add Linklog to Slack again, then disconnect." });
  await check("the toast shows the message with a Connect again button", async () => (await toast.isVisible()) && (await toast.getByRole("button", { name: "Connect again" }).isVisible()));
  await check("the connection is still listed and stored", async () => (await workspace.isVisible()) && !!(await mine()));
  await shot("03-connect-again");
  await page.unroute("**/api/slack/connections/*/*");
  d1("DELETE FROM slack_connections WHERE team_id=?", unreadableTeam);

  await step("A stale list: another tab already disconnected it, so this tab says so and refreshes");
  const other = await page.context().newPage();
  await other.goto(`${ui}/settings/slack`);
  const otherWorkspace = other.getByRole("region", { name: "Slack" }).getByRole("listitem").filter({ has: other.getByRole("heading", { name: teamName }) });
  const calls = await uninstalls();
  await otherWorkspace.getByRole("button", { name: `Disconnect ${teamName}` }).click();
  await other.getByRole("alertdialog").getByRole("button", { name: "Disconnect" }).click();
  await check("the other tab: disconnected", async () => (await other.getByText(`Disconnected ${teamName}.`).isVisible()) && !(await mine()));
  await check("apps.uninstall was called once: it was the workspace's last connection", async () => (await uninstalls()) === calls + 1);
  await workspace.getByRole("button", { name: `Disconnect ${teamName}` }).click();
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await check("this tab says it was already disconnected and the workspace is gone from the list", async () =>
    (await page.getByText(`${teamName} was already disconnected.`).isVisible()) && (await workspace.count()) === 0);
  await check("nothing was uninstalled twice", async () => (await uninstalls()) === calls + 1);
  await shot("04-already-disconnected");
  await other.close();

  await step("After Disconnect a message from the channel saves nothing");
  await check("the events route still answers 200", async () => (await post(urls.after)).status === 200);
  await page.waitForTimeout(1500);
  await check("API: the link was not saved", async () => !(await hasLink(urls.after)));
  await check("the links saved before stay in the library", () => hasLink(urls.before));
  await step("At 390 and 320 px a workspace name of 88 characters with no spaces wraps inside the confirmation");
  const longTeam = `Supercalifragilisticexpialidocious${stamp}WorkspaceNameWithoutAnySpacesAtAllToTestOverflow`;
  const stub = { connections: [{ teamId: "T0QLONG", teamName: longTeam, slackUserId: "U_A1", channels: [], installedAt: 1 }] };
  await page.route("**/api/slack/connections", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(stub) }));
  await page.route("**/api/slack/connections/T0QLONG/**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ channels: [], selected: [], imports: [] }) }));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.reload();
    await workspaceButton(page, longTeam).click();
    const long = page.getByRole("alertdialog");
    await check(`${width} px: the title wraps inside the dialog`, async () => {
      const box = await long.boundingBox(), title = await long.getByRole("heading").boundingBox();
      return !!box && !!title && title.x >= box.x && title.x + title.width <= box.x + box.width;
    });
    await check(`${width} px: Cancel and Disconnect show whole inside the dialog and the viewport`, async () => {
      const box = await long.boundingBox();
      const inside = async (name: string) => {
        const b = await long.getByRole("button", { name }).boundingBox();
        return !!b && !!box && b.x >= box.x && b.x + b.width <= box.x + box.width && b.x >= 0 && b.x + b.width <= width;
      };
      return (await inside("Cancel")) && (await inside("Disconnect"));
    });
    await check(`${width} px: no horizontal scroll`, () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await shot(`05-long-name-dialog-${width}`);
    await long.getByRole("button", { name: "Cancel" }).click();
  }
  await page.unroute("**/api/slack/connections");
  await page.unroute("**/api/slack/connections/T0QLONG/**");
  await page.setViewportSize({ width: 1280, height: 820 });

  await note("connections", (await api.get("/slack/connections")).connections.filter((c: { teamId: string }) => c.teamId === team));
}) satisfies Journey;
