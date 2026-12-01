// Slack Events API requests, signed the way Slack signs them (v0 HMAC-SHA256 over `v0:<timestamp>:<raw body>`), for
// the Worker tests, verify-linklog journeys and manual QA against a local instance. The signing secret defaults to
// the QA fake's (FAKE_SLACK_ENV), which the QA Worker and the tests run with.
//
// From the command line, against a running instance (prints the status Linklog answered):
//   bun qa/video/slack-events.ts --to http://127.0.0.1:3400 --team T0QA1 --user U_A1 --channel C0READ1 \
//     --text 'read <https://article.qa.example/slack/one|this>'
// Options: --subtype <name>, --bot (sets bot_id), --event-id <id> with --retry <n> (a redelivery of that event),
// --event-team <id> (the author's own workspace, for a shared channel), --secret <signing secret>.
// Removing the app from a workspace, as Slack reports it (deletes that workspace's Slack connections):
//   bun qa/video/slack-events.ts --to http://127.0.0.1:3400 --team T0QA1 --uninstalled
//   bun qa/video/slack-events.ts --to http://127.0.0.1:3400 --team T0QA1 --tokens-revoked [--oauth U_A1]
// --event-time <unix seconds> sends an older (delayed) event.
import { FAKE_SLACK_ENV } from "./fake-slack";

export type SlackMessage = {
  team: string;
  user: string;
  channel: string;
  text: string;
  subtype?: string;
  botId?: string;
  /** `event.team`, the author's workspace: the envelope's team unless set. */
  eventTeam?: string;
  eventId?: string;
};

/** An `event_callback` envelope carrying a `message` event, shaped like Slack's. */
export function messageEvent(m: SlackMessage) {
  const ts = `${Math.floor(Date.now() / 1000)}.${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
  return {
    token: "deprecated-verification-token",
    team_id: m.team,
    api_app_id: "A0LINKLOG",
    type: "event_callback",
    event_id: m.eventId ?? `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
    event_time: Math.floor(Date.now() / 1000),
    event: {
      type: "message",
      channel: m.channel,
      user: m.user,
      text: m.text,
      ts,
      team: m.eventTeam ?? m.team,
      channel_type: m.channel.startsWith("G") ? "group" : "channel",
      ...(m.subtype ? { subtype: m.subtype } : {}),
      ...(m.botId ? { bot_id: m.botId } : {}),
    },
  };
}

/**
 * An `event_callback` envelope carrying `app_uninstalled`, or `tokens_revoked` with these tokens (bot user ids in
 * `bot`, Slack user ids in `oauth`), as Slack sends them. `eventTime` is Unix seconds, now unless set.
 */
export function workspaceEvent(team: string, event: { type: "app_uninstalled" } | { type: "tokens_revoked"; tokens: { oauth?: string[]; bot?: string[] } }, eventTime = Math.floor(Date.now() / 1000)) {
  return {
    token: "deprecated-verification-token",
    team_id: team,
    api_app_id: "A0LINKLOG",
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
    event_time: eventTime,
    event,
  };
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The two headers Slack adds to every request: its timestamp (Unix seconds) and the v0 signature of the raw body. */
export async function slackSignature(body: string, { secret = FAKE_SLACK_ENV.SLACK_SIGNING_SECRET, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${timestamp}:${body}`));
  return { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": `v0=${hex(mac)}` };
}

/** POSTs a signed event to `<origin>/api/slack/events`. `retry` adds X-Slack-Retry-Num, as a redelivery has. */
export async function postSlackEvent(origin: string, event: unknown, { secret, retry }: { secret?: string; retry?: number } = {}) {
  const body = JSON.stringify(event);
  return fetch(`${origin}/api/slack/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(await slackSignature(body, { secret })),
      ...(retry ? { "x-slack-retry-num": String(retry), "x-slack-retry-reason": "http_timeout" } : {}),
    },
    body,
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const to = opt("to"), team = opt("team"), user = opt("user"), channel = opt("channel"), text = opt("text");
  if (to && team && (args.includes("--uninstalled") || args.includes("--tokens-revoked"))) {
    const oauth = opt("oauth");
    const event = workspaceEvent(
      team,
      args.includes("--uninstalled") ? { type: "app_uninstalled" } : { type: "tokens_revoked", tokens: oauth ? { oauth: [oauth] } : { bot: [`UBOT${team}`] } },
      opt("event-time") ? Number(opt("event-time")) : undefined,
    );
    const res = await postSlackEvent(to, event, { secret: opt("secret") });
    console.log(`${res.status} ${event.event.type} ${event.event_id} ${(await res.text()) || "(empty body)"}`);
    process.exit(res.ok ? 0 : 1);
  }
  if (!to || !team || !user || !channel || text === undefined) {
    console.error("Usage: bun qa/video/slack-events.ts --to <origin> --team <T…> --user <U…> --channel <C…|G…> --text <mrkdwn> [--subtype s] [--bot] [--event-id id --retry n] [--event-team T…] [--secret s]");
    console.error("   or: bun qa/video/slack-events.ts --to <origin> --team <T…> --uninstalled | --tokens-revoked [--oauth U…] [--event-time s] [--secret s]");
    process.exit(2);
  }
  const retry = opt("retry");
  const event = messageEvent({ team, user, channel, text, subtype: opt("subtype"), botId: args.includes("--bot") ? "B0QABOT" : undefined, eventTeam: opt("event-team"), eventId: opt("event-id") });
  const res = await postSlackEvent(to, event, { secret: opt("secret"), retry: retry ? Number(retry) : undefined });
  console.log(`${res.status} ${event.event_id} ${(await res.text()) || "(empty body)"}`);
}
