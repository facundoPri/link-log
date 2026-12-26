// ops-alerts (FAC-642): an operator watches the operations web while synthetic faults happen. They show up without a reload,
// grouped, on every page of it; the page catches up after losing the network; alerts are resolved by hand or recover;
// it lives next to the feedback inbox; and the app shows none of it. It also measures how long an alert takes to reach the screen.
// Needs a fresh instance with the operations web, and a synthetic Slack webhook that the QA Worker answers itself:
//   verify.ts up --ops --fast-retries --var ALERT_EMAIL=1 \
//     --var ALERT_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/qa/synthetic
import type { Page } from "playwright-core";
import { onlyLibrary, settle, widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const TITLE = "Reading pages is failing (web)";
const SAMPLES = 15;
const REPORT = "Synthetic idea: sort the tags by name";

/** Records when each count of the alert first shows on the page, on the page's own clock. */
const recordCounts = (page: Page) =>
  page.evaluate((title) => {
    const seen: Record<number, number> = ((window as any).__seen = {});
    const look = () => {
      const row = [...document.querySelectorAll('ul[aria-label="Open alerts"] > li')].find((li) => li.textContent?.includes(title));
      const count = /(\d+) times/.exec(row?.textContent ?? "")?.[1] ?? (row?.textContent?.includes("Once") ? "1" : null);
      if (count) seen[Number(count)] ??= Date.now();
    };
    look();
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, TITLE);

export default (async (ctx) => {
  const { api, ops, ui, fixture, step, check, note, d1 } = ctx;
  const page = await ops.pageAs();
  const shot = (name: string, p = page) => ctx.shot(name, p), aria = (name: string) => ctx.aria(name, page);
  const onOps = { page, check, note, shot };
  let n = 0;
  /** A page our reader can't open: Browser Rendering refuses our credentials (`service_unavailable`). */
  const fail = (links = 1) => api.send("POST", "/import", { urls: Array.from({ length: links }, () => fixture("browser-auth", `fault-${n++}`)) });
  const open = page.getByRole("list", { name: "Open alerts" }).getByRole("listitem").filter({ hasText: TITLE });
  const resolved = page.getByRole("list", { name: "Resolved alerts" }).getByRole("listitem").filter({ hasText: TITLE });
  const live = page.getByRole("status").filter({ hasText: /^Live$/ });
  const slackCalls = async () => (await api.get("/__qa/slack-calls?method=incoming-webhook")).calls as number;

  await step("The alerts page is empty and live");
  await page.goto(`${ops.url}/alerts`);
  await check("no open alerts", () => page.getByText("No open alerts").isVisible());
  await check("the page is live", () => live.isVisible());
  await shot("01-empty-live");

  await step("On another page, a fault shows a notice and a number in the navigation, with no reload");
  await page.getByRole("link", { name: "Usage and costs" }).click();
  await check("the usage page is open", () => page.getByRole("heading", { name: "Usage and costs" }).isVisible());
  await page.evaluate(() => void ((window as any).__same = true));
  await fail();
  await check("the notice names the fault", () => page.getByText(TITLE).isVisible(), { timeout: 40_000 });
  await check("the navigation counts it", () => page.getByRole("link", { name: /Alerts\s*1 open/ }).isVisible());
  await settle(page);
  await shot("02-notice-on-usage-page");
  await page.getByRole("button", { name: "View" }).click();
  await check("View opens the alert", () => open.getByText("Once").isVisible());

  await step(`${SAMPLES} more faults, one at a time, each timed from the failed job to the screen`);
  await recordCounts(page);
  for (let i = 2; i <= SAMPLES + 1; i++) {
    await fail();
    await check(`count ${i} is on the screen`, () => page.evaluate((c) => (window as any).__seen[c], i), { timeout: 40_000 });
  }
  const failedAt = d1("SELECT completed_at FROM jobs WHERE reason='service_unavailable' ORDER BY completed_at").map((r) => Date.parse(String(r.completed_at)));
  const seen: Record<number, number> = await page.evaluate(() => (window as any).__seen);
  const latency = Array.from({ length: SAMPLES }, (_, i) => seen[i + 2]! - failedAt[i + 1]!).sort((a, b) => a - b);
  const summary = { environment: "local workerd (wrangler dev) + Chromium on one machine", samples: SAMPLES, medianMs: latency[Math.floor(SAMPLES / 2)], p95Ms: latency[Math.ceil(SAMPLES * 0.95) - 1], maxMs: latency.at(-1), allMs: latency };
  await note("latency", summary);
  console.log("latency", JSON.stringify(summary));
  await check("every fault is on the screen within 3 s", () => latency.every((ms) => ms >= 0 && ms < 3_000));

  await step("A batch of 20 failures stays one alert, and Slack hears about it once");
  await fail(20);
  await check("one alert with all of them", () => open.getByText(`${SAMPLES + 21} times`).isVisible(), { timeout: 60_000 });
  await check("still a single row", async () => (await open.count()) === 1);
  await check("one call to the synthetic webhook", async () => (await slackCalls()) === 1);
  await settle(page);
  await shot("03-batch-grouped");
  await aria("03-batch-grouped");

  await step("Lose the network while more faults happen, then come back");
  // Going offline leaves the open stream alive until it ends (40 s): the faults wait for that, so the page can't get them.
  await page.context().setOffline(true);
  await check("the page says it is not live", () => page.getByText("Connecting…").isVisible(), { timeout: 60_000 });
  await fail(3);
  await check("the faults happened meanwhile", async () => (await ops.api.get("/ops/alerts")).alerts[0].count === SAMPLES + 24, { timeout: 40_000 });
  await check("the page still shows the old count", () => open.getByText(`${SAMPLES + 21} times`).isVisible());
  await shot("04-offline");
  await page.context().setOffline(false);
  await check("it catches up exactly", () => open.getByText(`${SAMPLES + 24} times`).isVisible(), { timeout: 40_000 });
  await check("it is live again", () => live.isVisible());
  await check("nothing is repeated", async () => (await open.count()) === 1);
  await shot("05-caught-up");

  await step("Resolve it; the next fault brings it back as a new one");
  await open.getByRole("button", { name: `Resolve: ${TITLE}` }).click();
  await check("it moves to Resolved", () => resolved.getByText(/Resolved by an operator/).isVisible());
  await check("the keyboard focus stays on the page's section", () => page.evaluate(() => document.activeElement?.id === "alerts-title"));
  await check("the API agrees", async () => (await ops.api.get("/ops/alerts")).alerts[0].resolution === "admin");
  await shot("06-resolved");

  await step("It comes back while the operator writes in the feedback inbox, which keeps their text and their place");
  await api.send("POST", "/feedback", { id: crypto.randomUUID(), kind: "idea", message: REPORT });
  const nav = page.getByRole("navigation", { name: "Operations" });
  await check("the navigation holds the three sections", async () => (await nav.getByRole("link").allInnerTexts()).join() === "Usage and costs,Feedback,Alerts");
  await nav.getByRole("link", { name: "Feedback" }).press("Enter");
  const report = page.getByRole("article").filter({ hasText: REPORT });
  const draft = report.getByLabel("Private note");
  await check("the inbox shows the report", () => report.isVisible());
  await draft.fill("A note that is not saved yet");
  await fail();
  await check("the notice shows over the inbox", () => page.getByText(TITLE).isVisible(), { timeout: 40_000 });
  await check("the navigation counts it here too", () => nav.getByRole("link", { name: /Alerts\s*1 open/ }).isVisible());
  await check("the text and the focus are where they were", async () => (await draft.inputValue()) === "A note that is not saved yet" && (await draft.evaluate((el) => document.activeElement === el)));
  await widthSweep(onOps, "06-inbox-and-alert");
  await report.getByRole("button", { name: "Save note" }).click();
  await check("the note is saved", async () => (await ops.api.get("/ops/feedback")).items.some((i: { message: string; note: string }) => i.message === REPORT && i.note === "A note that is not saved yet"));
  await nav.getByRole("link", { name: /^Alerts/ }).click();
  await check("it is open again, counting from one", () => open.getByText("Once").isVisible());
  await check("and says it came back", () => open.getByText("Came back after being resolved").isVisible());

  await step("Extraction works again for an hour: the cron closes the alert");
  await api.send("POST", "/links", { url: fixture("article", "works") });
  await check("a page is read", () => d1("SELECT 1 FROM jobs WHERE status='done'").length > 0, { timeout: 40_000 });
  d1("UPDATE alerts SET last_seen_at=?", new Date(Date.now() - 61 * 60_000).toISOString());
  await check("it shows as recovered, on its own", () => resolved.getByText(/Recovered/).isVisible(), { timeout: 60_000 });
  await check("no open alerts", () => page.getByText("No open alerts").isVisible());
  await check("the page never reloaded", () => page.evaluate(() => (window as any).__same === true));
  await shot("07-recovered");

  await step("Nothing of the user is in the feed");
  const feed = JSON.stringify(await ops.api.get("/ops/alerts"));
  await check("no URL, host, title or email", () => !/qa\.example|fault-|https?:|@|Article|Synthetic|note/.test(feed));
  await note("feed", JSON.parse(feed));

  await step("The app has none of it, by page or API");
  await ctx.page.goto(`${ui}/admin/alerts`);
  await check("the old address is only the library", () => onlyLibrary(ctx.page));
  for (const path of ["/ops/alerts", "/ops/alerts/stream", "/admin/alerts"])
    await check(`${path} answers 404`, () => api.get(path).then(() => false, (e: Error) => e.message.includes("→ 404")));
  await shot("08-app", ctx.page);

  await step("Widths");
  await widthSweep(onOps, "09-alerts");
}) satisfies Journey;
