// browser-youtube-transcript: Browser's Content tab shows a YouTube tab's transcript (FAC-258) against a faked extension bridge.
// Sleeping tabs with a capture cover a readable transcript, absent captions, restricted access and a plain article.
// The transcript comes from the server (the QA Worker's YouTube fake, qa/video/youtube.ts), so the page is never read again for it.
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import { endInView } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const WITH = "https://www.youtube.com/watch?v=QAwithTrans";
const WITHOUT = "https://www.youtube.com/watch?v=QAnoTransc1";
const ARTICLE = "https://article.qa.example/plain";

function fakeBridge() {
  if (!sessionStorage.getItem("fakeBridge")) return;
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  const capturedAt = new Date().toISOString();
  const tab = (tabId: number, title: string, url: string) => ({
    tabId, tabInstanceId: `t-${tabId}`, documentRevision: 1, windowId: 1, index: tabId, groupId: null, title, url, favIconUrl: null,
    status: "unloaded", active: false, pinned: false, audible: false, discarded: true, frozen: false,
    content: "sleeping", sleep: "unloaded", capturedAt, load: null, firstSeenAt: Date.now(),
  });
  const tabs = [tab(1, "Video with a transcript", "https://www.youtube.com/watch?v=QAwithTrans"), tab(2, "Video without a transcript", "https://www.youtube.com/watch?v=QAnoTransc1"), tab(3, "A plain article", "https://article.qa.example/plain"), tab(4, "Restricted Short", "https://www.youtube.com/shorts/QArestrict1")];
  const markdown = (title: string) => `# ${title}\n\nWhat the tab showed when it was captured.` +
    (title === "A plain article" ? "\n\nThe river runs beside the trail.".repeat(55) + "\n\nEnd of the trail." : "");
  const w = window as unknown as { __captureCalls: number };
  w.__captureCalls = 0;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command, args } = data.request;
    if (command === "hello") return reply(id, { protocol: Number(sessionStorage.getItem("fakeProtocol")), extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: ["tabs", "groups", "capture"], contentAccess: true });
    if (command === "snapshot") return reply(id, { revision: 1, windowId: 1, tabs, groups: [], linklogTabs: 1, loadRun: null });
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    if (command === "capture") {
      w.__captureCalls++;
      return reply(id, {
        captures: args.tabs.map((ref: { tabId: number }) => {
          const t = tabs.find((x) => x.tabId === ref.tabId)!;
          const md = markdown(t.title);
          return { tabId: t.tabId, capture: { source: "dom", capturedAt, completeness: "complete", reasons: [], chars: md.length, facts: [], url: t.url, title: t.title, description: "", siteName: "", markdown: md, extractor: "article" } };
        }),
      });
    }
    reply(id, {});
  });
}

export default (async ({ page, api, step, check, shot, aria, note }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const transcriptRequests: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/browser/youtube/")) transcriptRequests.push(new URL(r.url()).pathname); });
  await page.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, body: "{}" }));
  await page.addInitScript(fakeBridge);
  await page.evaluate((protocol) => {
    sessionStorage.setItem("fakeBridge", "1");
    sessionStorage.setItem("fakeProtocol", String(protocol));
  }, PROTOCOL_VERSION);
  await page.reload();
  await page.getByRole("button", { name: /^Browser/ }).click();
  const open = async (title: string) => {
    await check(`The tab "${title}" is listed`, () => page.getByText(title, { exact: true }).first().isVisible(), { timeout: 15_000 });
    await page.getByText(title, { exact: true }).first().click();
  };
  const captureCalls = () => page.evaluate(() => (window as unknown as { __captureCalls: number }).__captureCalls);

  await step("API: the server answers a transcript for the QA video, and says why for the one without");
  const withTranscript = await api.get("/browser/youtube/QAwithTrans/transcript");
  await check("The QA video's transcript has text and no issues", () => withTranscript.text.includes("Welcome to the QA fixture video.") && withTranscript.issues.length === 0);
  const without = await api.get("/browser/youtube/QAnoTransc1/transcript");
  await check("The video without captions has no text and a reason", () => without.text === "" && without.issues[0] === "No public transcript is available for this video.");
  transcriptRequests.length = 0;

  await step("A YouTube tab with a transcript: Content shows it after the capture, without reading the page again");
  await open("Video with a transcript");
  const transcript = page.getByRole("region", { name: "Transcript" });
  await check("The captured page content is shown", () => page.getByText("What the tab showed when it was captured.").first().isVisible());
  await check("The transcript is shown under it", () => transcript.getByText("Welcome to the QA fixture video.").isVisible());
  await check("The transcript's second line is there too", () => transcript.getByText("This transcript comes from the QA Worker, not from YouTube.").isVisible());
  await check("No reasons box is shown", async () => !(await page.getByText("Transcript unavailable").isVisible()));
  await check("The page was read once, not again for the transcript", async () => (await captureCalls()) === 1);
  await check("Exactly one transcript request was made, for this video id", () => transcriptRequests.length === 1 && transcriptRequests[0] === "/api/browser/youtube/QAwithTrans/transcript");
  await shot("01-with-transcript");
  await aria("01-with-transcript");
  const panel = page.getByRole("tabpanel", { name: "Content" });
  await panel.press("End");
  await check("The last transcript line is readable without expanding", () => transcript.getByText("Thanks for watching.").evaluate(endInView), { timeout: 2000 });
  await shot("transcript-end");

  await step("A YouTube tab whose video has no transcript: the reason is in the reasons box, not a silent gap");
  await open("Video without a transcript");
  await check("The reasons box names the gap", () => page.getByText("Transcript unavailable").isVisible());
  await check("It gives the reason", () => page.getByText("No public transcript is available for this video.").isVisible());
  await check("No Transcript section is shown", async () => !(await transcript.isVisible()));
  await shot("02-without-transcript");
  await aria("02-without-transcript");

  await step("Restricted access is distinct from missing captions");
  await open("Restricted Short");
  await check("Browser explains the restriction", () => page.getByText("YouTube restricted access to this video or its captions.").isVisible());
  await check("Browser does not claim the video has no transcript", async () => !(await page.getByText("No public transcript is available for this video.").isVisible()));
  await shot("restricted-short");

  await step("A tab that is not YouTube looks as before and never asks for a transcript");
  transcriptRequests.length = 0;
  await open("A plain article");
  await check("The page content is shown", () => page.getByText("What the tab showed when it was captured.").first().isVisible());
  await check("No Transcript section, no reasons box", async () => !(await transcript.isVisible()) && !(await page.getByText("Transcript unavailable").isVisible()));
  await check("No transcript request was made", () => transcriptRequests.length === 0, { timeout: 1500 });
  await check("No page errors", () => errors.length === 0, { timeout: 1000 });
  await panel.press("End");
  await check("The last captured paragraph is readable without expanding", () => panel.getByText("End of the trail.").evaluate(endInView), { timeout: 2000 });
  await shot("03-plain-article");
  await note("requests", { transcriptRequests, captureCalls: await captureCalls(), urls: [WITH, WITHOUT, ARTICLE] });
}) satisfies Journey;
