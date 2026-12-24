// slack-disconnect (FAC-321, slice 321c): a Slack connection goes away when its owner disconnects it, and when Slack
// says the app was removed from the workspace. Demo A and Demo B connect the same fake workspace. A disconnects first
// (the app stays: B still has a connection), then B disconnects the last one, which calls apps.uninstall once. The
// QA Worker counts the fake's calls (/api/__qa/slack-calls). Then an app_uninstalled event removes a
// re-added connection, and a workspace whose fake answers `ratelimited` keeps its connection. Each run uses new
// fake workspaces.
import { postSlackEvent, workspaceEvent } from "../../../../qa/video/slack-events";
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

type Connection = { teamId: string; slackUserId: string; installedAt: number; channels: string[] };

export default (async ({ page, api, apiAs, pageAs, ui, step, check, shot, note }) => {
  const stamp = Date.now() % 1_000_000;
  const team = `T0QD${stamp}`, limited = `T0RATELIMITED${stamp}`;
  const uninstalls = async () => ((await (await fetch(`${ui}/api/__qa/slack-calls?method=apps.uninstall`)).json()) as { calls: number }).calls;
  const connectionsOf = async (as = api) => (await as.get("/slack/connections")).connections as Connection[];
  const mine = async (teamId: string, as = api) => (await connectionsOf(as)).find((c) => c.teamId === teamId);
  // The disconnect the console steps in docs/slack.md run, from a signed-in page.
  const disconnect = (p: typeof page, teamId: string, user: string, installedAt: unknown) =>
    p.evaluate(async ({ path, installedAt }) => {
      const res = await fetch(path, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ installedAt }) });
      return { status: res.status, body: await res.json() };
    }, { path: `/api/slack/connections/${teamId}/${user}`, installedAt });
  const b = await pageAs(1);

  await step("Set up: Demo A connects as U_A1 and Demo B as U_B1, in the same workspace");
  await answerSlackAuthorize(page, { team, teamName: "QA Disconnect", user: "U_A1" });
  await page.goto(`${ui}/api/slack/install`);
  await check("Demo A lands on ?slack=connected", () => new URL(page.url()).searchParams.get("slack") === "connected");
  await answerSlackAuthorize(b, { team, teamName: "QA Disconnect", user: "U_B1" });
  await b.goto(`${ui}/api/slack/install`);
  await check("Demo B lands on ?slack=connected", () => new URL(b.url()).searchParams.get("slack") === "connected");
  const a1 = (await check("Demo A's connection is listed with its installedAt", () => mine(team)))!;
  const b1 = (await check("Demo B's connection is listed", () => mine(team, apiAs(1))))!;
  await note("01-connections", { a: a1, b: b1 });

  await step("Demo B can't disconnect Demo A's connection (it answers as if it didn't exist); a stale installedAt disconnects nothing");
  const foreign = await disconnect(b, team, "U_A1", a1.installedAt);
  await check("Demo B gets 200 already-disconnected, the same as for a missing connection", () => foreign.status === 200 && foreign.body.status === "already-disconnected");
  const stale = await disconnect(page, team, "U_A1", a1.installedAt - 1);
  await check("a stale installedAt answers 200 already-disconnected", () => stale.status === 200 && stale.body.status === "already-disconnected");
  await check("Demo A's connection is still there", () => mine(team));

  await step("Demo A disconnects: Demo B still has a connection, so the app stays in the workspace");
  const before = await uninstalls();
  const first = await disconnect(page, team, "U_A1", a1.installedAt);
  await note("02-first-disconnect", first);
  await check("answers 200 disconnected", () => first.status === 200 && first.body.status === "disconnected");
  await check("Demo A no longer lists it; Demo B still does", async () => !(await mine(team)) && (await mine(team, apiAs(1))));
  await check("apps.uninstall was not called", async () => (await uninstalls()) === before);

  await step("Demo B disconnects the workspace's last connection: apps.uninstall exactly once");
  const last = await disconnect(b, team, "U_B1", b1.installedAt);
  await note("03-last-disconnect", last);
  await check("answers 200 disconnected", () => last.status === 200 && last.body.status === "disconnected");
  await check("apps.uninstall was called once", async () => (await uninstalls()) === before + 1);
  await check("Demo B no longer lists it", async () => !(await mine(team, apiAs(1))));
  const again = await disconnect(b, team, "U_B1", b1.installedAt);
  await check("disconnecting again answers already-disconnected and uninstalls nothing", async () => again.body.status === "already-disconnected" && (await uninstalls()) === before + 1);

  await step("Demo A adds the app again; Slack's app_uninstalled for the workspace removes the connection");
  await page.goto(`${ui}/api/slack/install`);
  await check("Demo A lands on ?slack=connected", () => new URL(page.url()).searchParams.get("slack") === "connected");
  const readded = (await check("the connection is back", () => mine(team)))!;
  const delayed = await postSlackEvent(ui, workspaceEvent(team, { type: "app_uninstalled" }, Math.floor(readded.installedAt / 1000) - 60));
  await check("a delayed app_uninstalled (a minute older) answers 200 and leaves it", async () => delayed.status === 200 && (await mine(team)));
  const removed = await postSlackEvent(ui, workspaceEvent(team, { type: "app_uninstalled" }));
  await check("a current app_uninstalled answers 200 and removes it", async () => removed.status === 200 && !(await mine(team)));
  const revoked = await postSlackEvent(ui, workspaceEvent(team, { type: "tokens_revoked", tokens: { bot: [`UBOT${team}`] } }));
  await check("the matching tokens_revoked afterwards answers 200 too", () => revoked.status === 200);

  await step("A workspace where Slack answers ratelimited keeps its last connection, with an error to retry");
  await answerSlackAuthorize(page, { team: limited, teamName: "QA Rate limited", user: "U_A1" });
  await page.goto(`${ui}/api/slack/install`);
  const held = (await check("connected", () => mine(limited)))!;
  const failed = await disconnect(page, limited, "U_A1", held.installedAt);
  await note("04-ratelimited", failed);
  await check("answers 502 slack-unavailable", () => failed.status === 502 && failed.body.code === "slack-unavailable");
  await check("the connection is still listed", () => mine(limited));
  await page.goto(`${ui}/settings/slack`);
  await shot("01-settings-after");
}) satisfies Journey;
