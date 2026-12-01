// Slack's authorize page for verify-linklog journeys. The QA Worker fakes slack.com's Web API
// (qa/video/fake-slack.ts), but "Add to Slack" sends the browser itself to https://slack.com/oauth/v2/authorize,
// which this intercepts so a run never reaches Slack. It answers as Slack does after the user clicks Allow (a
// redirect to the callback with a fake code for `identity` and the same state) or Cancel (`error=access_denied`).
import type { BrowserContext, Page } from "playwright-core";
import { fakeSlackCode } from "../../../../qa/video/fake-slack";

export type SlackIdentity = { team: string; teamName: string; user: string };

/** Every later visit to Slack's authorize page in this page's context approves (or cancels) as `identity`. */
export async function answerSlackAuthorize(target: Page | BrowserContext, identity: SlackIdentity | "cancel") {
  const context = "context" in target ? target.context() : target;
  await context.unroute("https://slack.com/oauth/v2/authorize**");
  await context.route("https://slack.com/oauth/v2/authorize**", (route) => {
    const asked = new URL(route.request().url());
    const back = new URL(asked.searchParams.get("redirect_uri")!);
    if (identity === "cancel") back.searchParams.set("error", "access_denied");
    else back.searchParams.set("code", fakeSlackCode(identity.team, identity.teamName, identity.user));
    back.searchParams.set("state", asked.searchParams.get("state") ?? "");
    return route.fulfill({ status: 302, headers: { location: back.toString() } });
  });
}
