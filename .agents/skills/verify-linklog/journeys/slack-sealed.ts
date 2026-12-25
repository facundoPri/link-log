// slack-sealed: a journey never reaches the real Slack. With no answer set up, "Add to Slack" stops in the browser with
// a name that doesn't resolve; with answerSlackAuthorize, no request for slack.com is even made, and the install's own
// state and cookie are what the callback accepts. A tampered state is still refused. Takes a few seconds.
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

export default (async ({ page, api, ui, step, check, shot, note }) => {
  const team = `T0QS${Date.now() % 1_000_000}`;
  const connected = async () => (await api.get("/slack/connections")).connections.some((c: { teamId: string }) => c.teamId === team);
  const stateCookie = async () => (await page.context().cookies(`${ui}/api/slack/callback`)).find((c) => c.name.includes("slack"));
  const result = () => new URL(page.url()).searchParams.get("slack");
  // Every hop of a navigation is a request of its own here, redirects included.
  const seen: { host: string; path: string; failure?: string }[] = [];
  page.context().on("request", (r) => {
    const { host, pathname } = new URL(r.url());
    if (host.endsWith("slack.com") || pathname.startsWith("/api/slack/")) seen.push({ host, path: pathname });
  });
  page.context().on("requestfailed", (r) => {
    const hit = seen.findLast((s) => s.host === new URL(r.url()).host);
    if (hit) hit.failure = r.failure()?.errorText;
  });
  const toSlack = () => seen.filter((s) => s.host.endsWith("slack.com"));

  await step("With no answer set up, Add to Slack goes nowhere: slack.com does not resolve");
  /** Opens an address that must fail, and lets the browser's error page settle so the next goto isn't interrupted. */
  const failing = async (url: string) => {
    const errorPage = page.waitForEvent("framenavigated", { predicate: (f) => f.url().startsWith("chrome-error:") }).catch(() => {});
    const message = await page.goto(url).then(() => "loaded", (e: Error) => e.message);
    if (message !== "loaded") await errorPage;
    return message;
  };
  const gone = await failing(`${ui}/api/slack/install`);
  await check("the redirect to Slack fails with ERR_NAME_NOT_RESOLVED", () => gone.includes("ERR_NAME_NOT_RESOLVED"));
  await check("the browser had tried slack.com, and that request failed", () => toSlack().length === 1 && toSlack()[0]!.failure === "net::ERR_NAME_NOT_RESOLVED");
  const sub = await failing("https://hooks.slack.com/");
  await check("a subdomain does not resolve either", () => sub.includes("ERR_NAME_NOT_RESOLVED"));
  await note("01-blocked", seen);

  await step("Allow: straight to the local callback, with the install's state and cookie");
  seen.length = 0;
  await answerSlackAuthorize(page, { team, teamName: "QA Sealed", user: "U_A1" });
  await page.goto(`${ui}/api/slack/install`);
  await check("lands on this instance with ?slack=connected", () => new URL(page.url()).origin === new URL(ui).origin && result() === "connected");
  await check("the workspace is connected", connected);
  await check("no request for Slack was made", () => seen.some((s) => s.path === "/api/slack/callback") && toSlack().length === 0);
  await check("the callback used up the state cookie", async () => !(await stateCookie()));
  await note("02-allowed", seen);
  await shot("connected");

  await step("A callback with the install's cookie and another state is still refused");
  const count = async () => (await api.get("/slack/connections")).connections.length;
  const before = await count();
  await page.evaluate(() => fetch("/api/slack/install", { redirect: "manual" }));
  await check("the install left its state cookie", stateCookie);
  await page.goto(`${ui}/api/slack/callback?code=forged&state=forged`);
  await check("lands on ?slack=invalid, with no new connection", async () => result() === "invalid" && (await count()) === before);
}) satisfies Journey;
