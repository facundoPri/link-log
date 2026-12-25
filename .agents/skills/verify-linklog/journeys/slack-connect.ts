// slack-connect (FAC-321, slice 321a): before the Settings › Slack UI exists (FAC-322), the owner adds Linklog to
// Slack by opening /api/slack/install and picks channels from the browser console. This drives that path on the
// QA fakes: Slack's authorize page (scripts/slack.ts) and its Web API (qa/video/fake-slack.ts). Each run uses a
// new fake workspace, so reruns on one instance never collide.
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

export default (async ({ page, api, apiAs, pageAs, ui, step, check, shot, note }) => {
  const team = `T0QA${Date.now() % 1_000_000}`;
  const mine = (list: { connections: { teamId: string }[] }) => list.connections.find((c) => c.teamId === team);

  await step("Add Linklog to Slack: open /api/slack/install and approve on Slack's (fake) page");
  await answerSlackAuthorize(page, { team, teamName: "QA Acme", user: "U_A1" });
  await page.goto(`${ui}/api/slack/install`);
  await check("lands on /settings/slack?slack=connected", () => new URL(page.url()).pathname === "/settings/slack" && new URL(page.url()).searchParams.get("slack") === "connected");
  await shot("01-back-in-settings");
  const connection = await check("the connection is listed for Demo A, without a token", async () => {
    const list = await api.get("/slack/connections");
    return !JSON.stringify(list).includes("xoxb") && mine(list);
  });
  await note("connection", connection);

  await step("List the channels from the browser, as the console steps do");
  const path = `/api/slack/connections/${team}/U_A1/channels`;
  const listed = await page.evaluate(async (p) => (await fetch(p)).json(), path);
  await note("channels", listed);
  await check("lists the channels U_A1 shares with the bot, across pages", () =>
    JSON.stringify(listed.channels.map((c: { id: string }) => c.id)) === JSON.stringify(["G0PRIV1", "C0LINKS", "C0READ1"]) && listed.selected.length === 0);

  await step("Pick two channels with a PUT from the page, then try one the bot isn't in");
  const put = (channels: string[]) =>
    page.evaluate(async ({ p, channels }) => {
      const res = await fetch(p, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ channels }) });
      return { status: res.status, body: await res.json() };
    }, { p: path, channels });
  const picked = await put(["C0READ1", "G0PRIV1"]);
  await check("PUT stores both", () => picked.status === 200 && picked.body.channels.join() === "C0READ1,G0PRIV1");
  const refused = await put(["C0RANDOM"]);
  await check("a channel outside the list answers 400", () => refused.status === 400);
  await check("a reload of the connections shows the two picked", async () => mine(await api.get("/slack/connections"))?.channels.join() === "C0READ1,G0PRIV1");

  await step("Demo B can't see or change Demo A's connection, and gets ?slack=taken for the same Slack identity");
  await check("Demo B lists no such connection", async () => !mine(await apiAs(1).get("/slack/connections")));
  const b = await pageAs(1);
  const bRead = await b.evaluate(async (p) => (await fetch(p)).status, path);
  await check("Demo B reading A's channels gets 404", () => bRead === 404);
  await answerSlackAuthorize(b, { team, teamName: "QA Acme", user: "U_A1" });
  await b.goto(`${ui}/api/slack/install`);
  await check("Demo B lands on /settings/slack?slack=taken", () => new URL(b.url()).searchParams.get("slack") === "taken");
  await shot("02-demo-b-taken", b);

  await step("Re-authorizing as Demo A keeps the picked channels; cancelling on Slack changes nothing");
  await page.goto(`${ui}/api/slack/install`);
  await check("lands on ?slack=connected again", () => new URL(page.url()).searchParams.get("slack") === "connected");
  await check("channels kept after re-authorizing", async () => mine(await api.get("/slack/connections"))?.channels.join() === "C0READ1,G0PRIV1");
  await answerSlackAuthorize(page, "cancel");
  await page.goto(`${ui}/api/slack/install`);
  await check("cancel lands on ?slack=denied", () => new URL(page.url()).searchParams.get("slack") === "denied");
  await shot("03-denied");
}) satisfies Journey;
