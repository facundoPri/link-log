// slack-import-stop (FAC-323, slice 323b): Cancel stops a Slack channel import after the message in progress and
// keeps what it saved; starting again resumes from the checkpoint and finishes. A Slack refusal ends an import as
// failed with a plain reason. Demo A imports #read-later from a fake workspace (qa/video/fake-slack.ts, 33 messages,
// three pages a minute apart); Demo B imports it from a workspace whose id contains REVOKED, which answers the first
// page and then token_revoked. There is no progress GET yet (323c): the cancel route answers an import that isn't
// running as it is, so the journey reads finished states through it. Takes about 4 minutes; run it on a fresh
// instance, because the fake history's URLs are the same every run.
import { FAKE_HISTORY } from "../../../../qa/video/fake-slack";
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

const own = new Set<string>();
for (const m of FAKE_HISTORY.C0READ1!)
  if (m.user === "U_A1" && !m.subtype) for (const [url] of m.text.matchAll(/https:\/\/article\.qa\.example\/slack\/history\/[\w-]+/g)) own.add(url);

type Link = { original_url: string };
type Import = { status: string; reason: string | null; messagesRead: number; linksFound: number };

export default (async ({ page, pageAs, api, apiAs, ui, step, check, note }) => {
  const stamp = Date.now() % 1_000_000;
  const teamA = `T0QS${stamp}`, teamB = `T0REVOKED${stamp}`;
  const importPath = (team: string) => `/slack/connections/${team}/U_A1/channels/C0READ1/import`;
  const ownSaved = async (as = api) => ((await as.library()).links as Link[]).filter((l) => own.has(l.original_url)).length;
  const historyCalls = async () => ((await (await fetch(`${ui}/api/__qa/slack-calls?method=conversations.history`)).json()) as { calls: number }).calls;

  await step("Set up: Demo A adds Linklog to Slack in one workspace, Demo B in a REVOKED one; both allow #read-later");
  await answerSlackAuthorize(page, { team: teamA, teamName: `QA Stop ${stamp}`, user: "U_A1" });
  await page.goto(`${ui}/api/slack/install`);
  await check("Demo A lands on /settings/slack?slack=connected", () => new URL(page.url()).searchParams.get("slack") === "connected");
  await api.send("PUT", `/slack/connections/${teamA}/U_A1/channels`, { channels: ["C0READ1"] });
  const pageB = await pageAs(1);
  await answerSlackAuthorize(pageB, { team: teamB, teamName: `QA Revoked ${stamp}`, user: "U_A1" });
  await pageB.goto(`${ui}/api/slack/install`);
  await check("Demo B lands on /settings/slack?slack=connected", () => new URL(pageB.url()).searchParams.get("slack") === "connected");
  await apiAs(1).send("PUT", `/slack/connections/${teamB}/U_A1/channels`, { channels: ["C0READ1"] });

  await step("Both start an import; Demo A cancels it as soon as the first page landed");
  await check("Demo A's import starts", async () => (await api.send("POST", importPath(teamA), {})).import.status === "running");
  await check("Demo B's import starts", async () => (await apiAs(1).send("POST", importPath(teamB), {})).import.status === "running");
  await check("API: Demo A has links from the first page", async () => (await ownSaved()) > 0, { timeout: 60_000 });
  const cancelled = (await api.send("POST", `${importPath(teamA)}/cancel`, {})).import as Import;
  await note("01-cancelled", cancelled);
  await check("Cancel answers the import as cancelled", () => cancelled.status === "cancelled");
  const kept = await ownSaved();
  const callsAtCancel = await historyCalls();

  await step("A minute later, Demo A's import read no more pages and saved nothing more; its Links stay");
  await page.waitForTimeout(75_000);
  await check("API: Demo A's imported Links are unchanged", async () => (await ownSaved()) === kept);
  await check("the cancelled import is still cancelled", async () => ((await api.send("POST", `${importPath(teamA)}/cancel`, {})).import as Import).status === "cancelled");

  await step("Demo B's import failed when Slack refused the second page; its first page's Links stay");
  const failed = await check("Demo B's import is failed, with a reason", async () => {
    const i = (await apiAs(1).send("POST", `${importPath(teamB)}/cancel`, {})).import as Import;
    return i.status === "failed" && i;
  }, { timeout: 60_000 });
  await note("02-failed", failed);
  await check("the reason says to add Linklog to Slack again", () => /Add Linklog to Slack again/.test(failed.reason ?? ""));
  await check("15 messages were read before Slack refused", () => failed.messagesRead === 15);
  await check("API: Demo B kept the first page's Links", async () => (await ownSaved(apiAs(1))) > 0);
  await check("starting it again is allowed (not stuck as running)", async () => (await apiAs(1).send("POST", importPath(teamB), {})).import.status === "running");

  await step("Demo A starts the import again: it resumes from the checkpoint and finishes");
  await check("Demo A's import starts again", async () => (await api.send("POST", importPath(teamA), {})).import.status === "running");
  await check(`API: Demo A has all ${own.size} of U_A1's links`, async () => (await ownSaved()) === own.size, { timeout: 180_000 });
  const done = await check("the import is done, with all 33 messages read once", async () => {
    const i = (await api.send("POST", `${importPath(teamA)}/cancel`, {})).import as Import;
    return i.status === "done" && i;
  }, { timeout: 30_000 });
  await note("03-done", { done, historyCallsAtCancel: callsAtCancel, historyCallsNow: await historyCalls() });
  await check("messagesRead is 33", () => done.messagesRead === 33);
}) satisfies Journey;
