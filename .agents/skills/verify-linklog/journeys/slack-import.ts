// slack-import (FAC-323, slice 323a): importing #read-later's past messages saves Demo A's own links at their Slack
// message's time. Demo A adds Linklog to Slack as U_A1 in a fake workspace whose id contains RATELIMITED, so the fake
// conversations.history (qa/video/fake-slack.ts) answers each page's first call with 429 and Retry-After: 30, then
// pages 15 at a time, newest first: 33 messages, three pages. The import waits 30 s per 429 and a minute between
// pages, so a run takes about 3.5 minutes. Run it on a fresh instance: the fake history's URLs are the same every run.
import { FAKE_HISTORY } from "../../../../qa/video/fake-slack";
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

const tsIso = (ts: string) => new Date(Math.floor(Number(ts) * 1000)).toISOString();
/** U_A1's own links in the fake #read-later, each with its postings' ts, oldest first. */
const own = new Map<string, string[]>();
for (const m of FAKE_HISTORY.C0READ1!)
  if (m.user === "U_A1" && !m.subtype)
    for (const [url] of m.text.matchAll(/https:\/\/article\.qa\.example\/slack\/history\/[\w-]+/g)) own.set(url, [...(own.get(url) ?? []), m.ts]);

/** The own link posted last: the top of the imported ones in the library. */
const newestUrl = [...own].sort(([, a], [, b]) => b.at(-1)!.localeCompare(a.at(-1)!))[0]![0];

type Link = { original_url: string; created_at: string; last_saved_at: string };

export default (async ({ page, api, apiAs, ui, fixture, step, check, shot, note }) => {
  const stamp = Date.now() % 1_000_000;
  const team = `T0RATELIMITED${stamp}`, teamName = `QA Import ${stamp}`;
  const path = `/slack/connections/${team}/U_A1/channels/C0READ1/import`;
  const imported = async () => ((await api.library()).links as Link[]).filter((l) => own.has(l.original_url));

  await step("Set up: a link Demo A saved today, then add Linklog to Slack as U_A1 and allow #read-later only");
  const today = fixture("article", "saved-today");
  await api.send("POST", "/links", { url: today });
  await answerSlackAuthorize(page, { team, teamName, user: "U_A1" });
  await page.goto(`${ui}/api/slack/install`);
  await check("lands on /settings/slack?slack=connected", () => new URL(page.url()).searchParams.get("slack") === "connected");
  await check("PUT channels stores C0READ1", async () => (await api.send("PUT", `/slack/connections/${team}/U_A1/channels`, { channels: ["C0READ1"] })).channels.join() === "C0READ1");

  await step("Importing a channel that isn't allowed is refused");
  const refused = await api.send("POST", `/slack/connections/${team}/U_A1/channels/C0LINKS/import`, {}).catch((e: Error) => e.message);
  await note("01-not-allowed", { refused: String(refused) });
  await check("409 slack-channel-not-allowed", () => /409|slack-channel-not-allowed|Allow this channel/.test(String(refused)));

  await step("Start the import of #read-later; a second start while it runs is refused");
  const started = await api.send("POST", path, {});
  await note("02-started", started);
  await check("the import is running, nothing read yet", () => started.import?.status === "running" && started.import.messagesRead === 0);
  const again = await api.send("POST", path, {}).catch((e: Error) => e.message);
  await check("409 slack-import-running", () => /409|slack-import-running|already being imported/.test(String(again)));

  await step("Wait for the three pages (each after a 429 with Retry-After: 30, a minute apart)");
  const links = await check(
    `API: Demo A's library has all ${own.size} of U_A1's links`,
    async () => {
      const found = await imported();
      return found.length === own.size && found;
    },
    { timeout: 330_000 },
  );

  await step("Each link has its Slack message's time; nothing from other members, bots or Demo B");
  const wrong = links.filter((l) => {
    const postings = own.get(l.original_url)!;
    return l.created_at !== tsIso(postings[0]!) || l.last_saved_at !== tsIso(postings.at(-1)!);
  });
  await note("03-imported", links.map((l) => ({ url: l.original_url, created_at: l.created_at, last_saved_at: l.last_saved_at })));
  await check("created_at is the first posting and last_saved_at the newest, for every link", () => wrong.length === 0);
  const repeat = links.find((l) => l.original_url.endsWith("/repeat"))!;
  await check("the URL posted three times keeps its oldest posting as created_at", () => own.get(repeat.original_url)!.length === 3 && repeat.created_at < repeat.last_saved_at);
  await check("no link from U_B1 or the bot", async () => !((await api.library()).links as Link[]).some((l) => /history\/(from-b|from-bot|b-\d)/.test(l.original_url)));
  await check("Demo B's library has none of them", async () => !((await apiAs(1).library()).links as Link[]).some((l) => own.has(l.original_url)));

  await step("The library shows today's save first, the imported links below it by Slack date");
  const titles = await check("API: today's link and the newest imported one have their titles", async () => {
    const all = (await api.library()).links as (Link & { title: string; processing?: boolean })[];
    const first = all.find((l) => l.original_url === today), newest = all.find((l) => l.original_url === newestUrl);
    return first?.title && newest?.title && first.title !== newest.title && !first.processing && !newest.processing && { today: first.title, newest: newest.title };
  }, { timeout: 60_000 });
  await page.goto(ui);
  await check("today's link is listed above the newest imported one", async () => {
    const text = await page.locator("main").innerText();
    return text.includes(titles.today) && text.includes(titles.newest) && text.indexOf(titles.today) < text.indexOf(titles.newest);
  }, { timeout: 30_000 });
  await shot("04-library");

  await step("Starting it again reads one empty page and saves nothing new");
  const before = (await api.library()).links.length;
  const rerun = await api.send("POST", path, {});
  await check("it starts (the previous run finished)", () => rerun.import?.status === "running");
  await check("no new Link", async () => (await api.library()).links.length === before, { timeout: 60_000 });
}) satisfies Journey;
