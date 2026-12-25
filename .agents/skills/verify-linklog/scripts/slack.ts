// Slack's authorize page for verify-linklog journeys. The QA Worker fakes slack.com's Web API (qa/video/fake-slack.ts),
// but "Add to Slack" opens /api/slack/install, which redirects the browser itself to https://slack.com/oauth/v2/authorize.
// Playwright does not call a route handler for a redirected request, so a handler on slack.com never runs. This answers
// the install route instead: it reads the redirect without following it and sends the browser where Slack would after the
// user clicks Allow (the callback, with a fake code for `identity` and the same state) or Cancel (`error=access_denied`).
import type { BrowserContext, Page, Route } from "playwright-core";
import { fakeSlackCode } from "../../../../qa/video/fake-slack";

/** Hosts a journey's browser can't resolve (journey.ts), so a run stays off the real Slack even with no answer set up. */
export const SLACK_HOSTS = ["slack.com", "*.slack.com"];

const INSTALL = "**/api/slack/install";

export type SlackIdentity = { team: string; teamName: string; user: string };

/** Every later "Add to Slack" in this page's context approves (or cancels) as `identity`. */
export async function answerSlackAuthorize(target: Page | BrowserContext, identity: SlackIdentity | "cancel") {
  const context = "context" in target ? target.context() : target;
  await context.unroute(INSTALL);
  await context.route(INSTALL, async (route) => {
    const answer = await answerInstall(context, route.request().url(), identity).catch((e: Error) => {
      const body = `answerSlackAuthorize refused to answer ${INSTALL}: ${e.message}`;
      console.error(body);
      return { status: 502, headers: { "content-type": "text/plain" }, body };
    });
    await route.fulfill(answer);
  });
}

async function answerInstall(context: BrowserContext, install: string, identity: SlackIdentity | "cancel"): Promise<Parameters<Route["fulfill"]>[0]> {
  const cookie = (await context.cookies(install)).map((c) => `${c.name}=${c.value}`).join("; ");
  // Not route.fetch: under Bun it throws on a response that sets a cookie, and this one always does.
  const res = await fetch(install, { redirect: "manual", headers: { cookie } });
  const location = res.headers.get("location");
  if (!location) return { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "text/plain" }, body: await res.text() };

  const asked = new URL(location, install);
  if (asked.origin + asked.pathname !== "https://slack.com/oauth/v2/authorize") throw new Error(`it redirects to ${asked.origin}${asked.pathname}, not to Slack's authorize page`);
  const back = new URL(asked.searchParams.get("redirect_uri") ?? "about:blank");
  if (back.origin + back.pathname !== `${new URL(install).origin}/api/slack/callback`) throw new Error(`its redirect_uri is ${back}, not this instance's callback`);
  const state = asked.searchParams.get("state");
  if (!state) throw new Error("its redirect carries no state");

  if (identity === "cancel") back.searchParams.set("error", "access_denied");
  else back.searchParams.set("code", fakeSlackCode(identity.team, identity.teamName, identity.user));
  back.searchParams.set("state", state);
  // The callback only accepts the state with the signed cookie the install set. Playwright splits cookies on newlines.
  return { status: res.status, headers: { location: back.toString(), "set-cookie": res.headers.getSetCookie().join("\n") } };
}
