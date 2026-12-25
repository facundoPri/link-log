// admin-alert-signals (FAC-177): the alerts that are not a failed request or job. With synthetic calls and costs, the
// panel shows a day that costs too much, calls without a price, sign-in emails near their daily cap and a Slack import
// that broke; each appears on its own, once, is resolved or recovers, and comes back. No email or Slack notice is sent.
// Needs a fresh instance with Demo A as the admin and a small email cap (`up` already spends 2 of the 5):
//   LINKLOG_RECOVERY_MS=5000 verify.ts up --fast-retries --var ADMIN_EMAILS=demo-a@linklog.test --var AUTH_EMAIL_DAILY_LIMIT=5
import { settle, widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

const COST = "A day's estimated cost is too high";
const EMAILS = "Sign-in emails are close to their daily limit";
const DAY = 86_400_000;
/** Production's cron runs every 5 minutes; here it is LINKLOG_RECOVERY_MS, 30 s when unset. */
const CRON = { timeout: 75_000 };

export default (async (ctx) => {
  const { page, api, apiAs, pageAs, ui, fixture, step, check, shot, aria, note, d1 } = ctx;
  const list = (name: string, text: string) => page.getByRole("list", { name }).getByRole("listitem").filter({ hasText: text });
  const open = (text: string) => list("Open alerts", text);
  const resolved = (text: string) => list("Resolved alerts", text);
  const alerts = async () => (await api.get("/admin/alerts")).alerts as { id: string; status: string; count: number; episode: number }[];
  const alert = async (id: string) => (await alerts()).find((a) => a.id === id);
  /** Two more runs of the cron, so "it did not count again" has something to prove. Each one deletes this old counter. */
  const twoCronRuns = async () => {
    for (const run of ["first", "second"]) {
      d1("INSERT INTO app_rate_limits(key,window_start,count) VALUES('qa-cron',0,1)");
      await check(`the cron ran again (${run})`, () => d1("SELECT 1 FROM app_rate_limits WHERE key='qa-cron'").length === 0, CRON);
    }
  };

  const owner = d1("SELECT id FROM user WHERE email='demo-a@linklog.test'")[0]!.id as string;
  let n = 0;
  /** A synthetic provider call, as the Worker stores it. */
  const meter = (over: { at?: number; usd?: number | null; status?: string; provider?: string; service?: string; job?: string } = {}) => {
    const at = new Date(over.at ?? Date.now()).toISOString(), id = `qa-signal-${++n}`;
    d1("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,'extract','{}',?)", id, owner, at);
    d1("INSERT INTO usage_events(id,user_id,batch_id,job_id,provider,service,operation,status,estimated_usd,created_at) VALUES(?,?,?,?,?,?,'classify',?,?,?)",
      id, owner, id, over.job ?? null, over.provider ?? "typesafe", over.service ?? "jev", over.status ?? "done", over.usd === undefined ? 0.01 : over.usd, at);
  };

  await step("Nothing is open, though the fixture provider already answered calls without a price");
  const link = fixture("article-yes", "signals");
  await api.ensure("/tags", { name: "signals", description: "Pages about signals" });
  await api.send("POST", "/links", { url: link });
  await check("the page is read", async () => { const l = await api.link(link); return l && !l.processing && l.content_state === "ready"; }, { timeout: 40_000 });
  await api.send("POST", "/batches", { kind: "autotag", ids: [(await api.link(link))!.id] });
  await check("the fixture answered a call that has no price", () => d1("SELECT 1 FROM usage_events WHERE provider='fixture' AND status='done' AND estimated_usd IS NULL").length > 0, { timeout: 40_000 });
  await page.goto(`${ui}/admin/alerts`);
  await twoCronRuns();
  await check("no open alerts", () => page.getByText("No open alerts").isVisible());
  await shot("01-no-noise");

  await step("A day over 3 times the usual cost shows up on its own");
  for (let d = 1; d <= 8; d++) meter({ at: Date.now() - d * DAY, usd: 0.2 });
  meter({ usd: 1.5 });
  await check("the alert is on the screen", () => open(COST).isVisible(), CRON);
  await check("it says which rule", () => open(COST).getByText(/more than \$1 in one UTC day, and over 3 times the median of the 7 days before/).isVisible());
  await settle(page);
  await shot("02-over-usual");

  await step("Resolved, the same day does not bring it back; past $5 it is another alert");
  await open(COST).getByRole("button", { name: `Resolve: ${COST}` }).click();
  await check("it moves to Resolved", () => resolved(COST).getByText(/Resolved by an admin/).isVisible());
  meter({ usd: 0.5 });
  await twoCronRuns();
  await check("still resolved", async () => (await alert("spend:daily:over_usual"))?.status === "resolved" && !(await alert("spend:daily:over_limit")));
  meter({ usd: 4 });
  await check("the $5 alert opens", () => open(COST).getByText(/more than \$5 in one UTC day/).isVisible(), CRON);
  await check("once", () => open(COST).getByText("Once").isVisible());

  await step("Calls without a price: one alert per service and reason, each call counted once");
  for (let i = 0; i < 3; i++) meter({ usd: null });
  const done = String(d1("SELECT id FROM jobs WHERE status='done' LIMIT 1")[0]!.id);
  meter({ usd: null, status: "started", provider: "cloudflare", service: "image-ocr", job: done });
  await check("three calls, one alert", () => open("Calls without a price (typesafe/jev)").getByText("3 times").isVisible(), CRON);
  await check("the call that was cut short has its own", () => open("Calls without a price (cloudflare/image-ocr)").getByText(/was cut short/).isVisible(), { timeout: 100_000 });
  await twoCronRuns();
  await check("nothing was counted again", async () =>
    (await alert("unpriced:typesafe/jev:done"))?.count === 3 && (await alert("unpriced:cloudflare/image-ocr:interrupted"))?.count === 1 && (await alert("spend:daily:over_limit"))?.count === 1);

  await step("Two more sign-in emails reach 80% of the cap, and the alert is there at once");
  await api.send("POST", "/auth/sign-in/magic-link", { email: "demo-b@linklog.test" });
  await check("3 of 5 are used", () => d1("SELECT count FROM app_rate_limits WHERE key='email:day'")[0]?.count === 3);
  await check("no alert yet", async () => !(await alert("limit:auth_email:near_daily_limit")));
  await api.send("POST", "/auth/sign-in/magic-link", { email: "demo-b@linklog.test" });
  await check("the alert is on the screen", () => open(EMAILS).isVisible());

  await step("A Slack import that can't read its token fails for the user and is an alert for the admin");
  const team = `T0QX${Date.now() % 1_000_000}`, teamName = `QA Signals ${team}`;
  await page.goto(`${ui}/settings/slack`);
  await answerSlackAuthorize(page, { team, teamName, user: "U_A1" });
  const slack = page.getByRole("region", { name: "Slack" });
  await slack.getByRole("link", { name: "Add to Slack" }).click();
  await slack.getByRole("listitem").filter({ has: page.getByRole("heading", { name: teamName }) }).getByRole("checkbox", { name: /read-later/ }).click();
  await check("the channel is allowed", async () => (await api.get("/slack/connections")).connections.some((c: { teamId: string; channels: string[] }) => c.teamId === team && c.channels.includes("C0READ1")));
  await api.send("POST", `/slack/connections/${team}/U_A1/channels/C0READ1/import`, {});
  // Broken once the import runs, and again after it: the route that starts one already refuses an unreadable token.
  d1("UPDATE slack_connections SET bot_token='unreadable' WHERE team_id=?", team);
  await check("the import failed", async () => (await api.get(`/slack/connections/${team}/U_A1/imports`)).imports[0]?.status === "failed", { timeout: 100_000 });
  await page.goto(`${ui}/admin/alerts`);
  await check("the alert is there", () => open("slack/import is failing in the background").getByText(/can't read a stored Slack token/).isVisible());
  await settle(page);
  await shot("03-every-signal");
  await aria("03-every-signal");
  await widthSweep(ctx, "04-signals");

  await step("Two days later without another, the daily alerts recover; a new expensive day brings the cost back");
  d1("UPDATE usage_events SET created_at=? WHERE id LIKE 'qa-signal-%' AND estimated_usd>=0.5", new Date(Date.now() - 2 * DAY).toISOString());
  d1("UPDATE alerts SET last_seen_at=? WHERE kind IN ('spend','limit') AND status='open'", new Date(Date.now() - 2 * DAY).toISOString());
  await check("the cost recovered", () => resolved(COST).getByText(/Recovered/).isVisible(), CRON);
  await check("the emails recovered", () => resolved(EMAILS).getByText(/Recovered/).isVisible(), CRON);
  await shot("05-recovered");
  meter({ usd: 6 });
  await check("it is open again, as one that came back", () => open(COST).getByText("Came back after being resolved").isVisible(), CRON);
  await shot("06-came-back");

  await step("Nothing of a user is in the feed, and nothing was sent");
  const feed = JSON.stringify(await api.get("/admin/alerts"));
  await check("no URL, title, email, team or channel", () => !/qa\.example|https?:|@|Article|signals"|T0QX|QA Signals|C0READ1|U_A1/.test(feed) && !feed.includes(owner));
  await note("feed", JSON.parse(feed));
  await check("no Slack notice", async () => (await api.get("/__qa/slack-calls?method=incoming-webhook")).calls === 0);
  await check("no alert was told to any destination", () => d1("SELECT count(*) n FROM alerts WHERE email_episode>0 OR slack_episode>0")[0]!.n === 0);

  await step("Another account sees none of it");
  const b = await pageAs(1);
  await b.goto(`${ui}/admin/alerts`);
  await check("the page does not exist for them", () => b.getByText("Page not found").isVisible());
  await check("nor does the API", () => apiAs(1).get("/admin/alerts").then(() => false, (e: Error) => e.message.includes("404")));
}) satisfies Journey;
