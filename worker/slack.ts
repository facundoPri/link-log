// Slack app (FAC-321, ADR 0004): configuration, bot token sealing, the Web API calls Linklog makes, and reading the
// signed events Slack sends.
// Never log a token, an OAuth code or message text: only Slack's error names.
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { normalizeUrl, scanUrls } from "../src/url";
import type { AppConfig } from "./config";

/**
 * The Slack app's credentials, or null when any is missing. Slack is optional: without it the Slack routes
 * answer 404 and the rest of the API runs as before (it is deliberately not part of readConfig's fail-closed check).
 */
export type SlackConfig = { clientId: string; clientSecret: string; signingSecret: string };
export function slackConfig(env: Env): SlackConfig | null {
  const clientId = env.SLACK_CLIENT_ID?.trim(), clientSecret = env.SLACK_CLIENT_SECRET?.trim(), signingSecret = env.SLACK_SIGNING_SECRET?.trim();
  return clientId && clientSecret && signingSecret ? { clientId, clientSecret, signingSecret } : null;
}

const API = "https://slack.com/api";
export const AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
// history: receive message.channels / message.groups. read: list the channels a user can pick.
// Adding a scope later makes every workspace add the app again, so all four are asked for up front.
export const BOT_SCOPES = ["channels:history", "groups:history", "channels:read", "groups:read"];

// Rotating BETTER_AUTH_SECRET makes every sealed token unreadable: those users add Linklog to Slack again.
export const sealToken = (config: Pick<AppConfig, "secret">, token: string) => symmetricEncrypt({ key: config.secret, data: token });
/** The bot token, or null when it can't be decrypted (sealed under another secret, or corrupt). */
export const openToken = (config: Pick<AppConfig, "secret">, sealed: string) => symmetricDecrypt({ key: config.secret, data: sealed }).then((t) => t || null, () => null);

/** Slack answered `ok: false`, or could not be reached. `error` is Slack's error name, safe to log. */
export class SlackApiError extends Error {
  constructor(readonly method: string, readonly error: string) {
    super(`Slack ${method} failed: ${error}`);
  }
}

type SlackResponse = { ok: boolean; error?: string; response_metadata?: { next_cursor?: string } };

async function slackCall<T extends SlackResponse>(method: string, init: RequestInit, query?: URLSearchParams): Promise<T> {
  let body: T;
  try {
    const res = await fetch(`${API}/${method}${query ? `?${query}` : ""}`, init);
    body = (await res.json()) as T;
  } catch {
    throw new SlackApiError(method, "unreachable");
  }
  if (!body?.ok) throw new SlackApiError(method, typeof body?.error === "string" ? body.error : "invalid_response");
  return body;
}

export type Installation = { teamId: string; teamName: string; slackUserId: string; botUserId: string; botToken: string };

/** Trades the OAuth code for the workspace's bot token. An Enterprise Grid org install is refused. */
export async function exchangeCode(slack: SlackConfig, code: string, redirectUri: string): Promise<Installation> {
  const access = await slackCall<SlackResponse & {
    token_type?: string; access_token?: string; bot_user_id?: string; is_enterprise_install?: boolean;
    team?: { id?: string; name?: string } | null; authed_user?: { id?: string };
  }>("oauth.v2.access", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: slack.clientId, client_secret: slack.clientSecret, code, redirect_uri: redirectUri }),
  });
  if (access.is_enterprise_install) throw new SlackApiError("oauth.v2.access", "enterprise_install");
  const { access_token, bot_user_id, team, authed_user } = access;
  if (access.token_type !== "bot" || !access_token || !bot_user_id || !team?.id || !authed_user?.id)
    throw new SlackApiError("oauth.v2.access", "incomplete_response");
  return { teamId: team.id, teamName: team.name || team.id, slackUserId: authed_user.id, botUserId: bot_user_id, botToken: access_token };
}

type Conversation = { id: string; name?: string; is_private?: boolean; is_member?: boolean };

/** Every page of a paginated list method, following response_metadata.next_cursor. */
async function allPages(method: string, token: string, params: Record<string, string>) {
  const channels: Conversation[] = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ ...params, limit: "200", ...(cursor ? { cursor } : {}) });
    const page = await slackCall<SlackResponse & { channels?: Conversation[] }>(method, { headers: { authorization: `Bearer ${token}` } }, query);
    channels.push(...(page.channels ?? []));
    cursor = page.response_metadata?.next_cursor ?? "";
  } while (cursor);
  return channels;
}

export type Channel = { id: string; name: string; isPrivate: boolean };

/**
 * The channels a Slack user can pick: the ones they are in (users.conversations) that the bot is in too
 * (conversations.list, is_member), since Slack only sends the bot messages from those. Sorted by name.
 */
export async function pickableChannels(token: string, slackUserId: string): Promise<Channel[]> {
  const types = "public_channel,private_channel";
  const [theirs, bots] = await Promise.all([
    allPages("users.conversations", token, { user: slackUserId, types, exclude_archived: "true" }),
    allPages("conversations.list", token, { types, exclude_archived: "true" }),
  ]);
  const botIn = new Set(bots.filter((c) => c.is_member).map((c) => c.id));
  return theirs
    .filter((c) => botIn.has(c.id))
    .map((c) => ({ id: c.id, name: c.name ?? c.id, isPrivate: !!c.is_private }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Messages per conversations.history call: Slack's cap for apps outside the Marketplace. */
export const HISTORY_PAGE = 15;

export type HistoryMessage = MessageEvent & { ts: string };
export type HistoryPage = { messages: HistoryMessage[]; hasMore: boolean } | { retryAfter: number };

/**
 * One page of a channel's messages posted before `latest` (a Slack ts, exclusive), newest first. A 429 answers
 * Slack's Retry-After in seconds instead of throwing; any other refusal throws SlackApiError.
 */
export async function channelHistory(token: string, channel: string, latest: string): Promise<HistoryPage> {
  const query = new URLSearchParams({ channel, latest, inclusive: "false", limit: String(HISTORY_PAGE) });
  let res: Response;
  try {
    res = await fetch(`${API}/conversations.history?${query}`, { headers: { authorization: `Bearer ${token}` } });
  } catch {
    throw new SlackApiError("conversations.history", "unreachable");
  }
  if (res.status === 429) return { retryAfter: Math.max(1, Number(res.headers.get("retry-after")) || 60) };
  const body = (await res.json().catch(() => null)) as (SlackResponse & { messages?: HistoryMessage[]; has_more?: boolean }) | null;
  if (!body?.ok) throw new SlackApiError("conversations.history", typeof body?.error === "string" ? body.error : "invalid_response");
  return { messages: (body.messages ?? []).filter((m) => typeof m?.ts === "string"), hasMore: !!body.has_more };
}

/** A Slack ts ("1793491200.000100") in Unix milliseconds. */
export const tsMillis = (ts: string) => {
  const [seconds = "0", fraction = ""] = ts.split(".");
  return Number(seconds) * 1000 + Number(fraction.padEnd(3, "0").slice(0, 3));
};
/** Unix milliseconds as a Slack ts, to the millisecond. */
export const millisTs = (ms: number) => `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, "0")}`;

/** Links saved from one message, as the upload API allows per request. */
export const MAX_MESSAGE_LINKS = 100;

/** What uninstalling the app needs: the app's credentials (from SlackConfig, or the operator's environment). */
export type SlackApp = Pick<SlackConfig, "clientId" | "clientSecret">;

/** How long an uninstall waits for Slack: a disconnect or an account deletion never hangs on it. */
const UNINSTALL_TIMEOUT_MS = 10_000;

/** Removes the app from the workspace whose bot token this is. Slack then sends app_uninstalled. */
export async function uninstallApp(app: SlackApp, token: string) {
  await slackCall("apps.uninstall", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret }),
    signal: AbortSignal.timeout(UNINSTALL_TIMEOUT_MS),
  });
}

// Slack's answers for a token that no longer works: the app is already gone from that workspace.
const ALREADY_REVOKED = new Set(["invalid_auth", "token_revoked", "account_inactive"]);

/** One installation of one Slack connection, as its owner saw it: `installedAt` is the version. */
export type ConnectionVersion = { teamId: string; slackUserId: string; userId: string; installedAt: number };

export type Disconnect =
  | { status: "disconnected" }
  /**
   * Nothing was deleted or uninstalled: that installation is gone, was re-installed since, or belongs to another
   * Linklog user. The last case answers the same, so a caller can't tell whether a Slack identity is linked.
   */
  | { status: "already-disconnected" }
  /** The workspace's last connection, and its bot token can't be decrypted: the app can't be uninstalled. */
  | { status: "unreadable" }
  /** The workspace's last connection, and Slack refused or didn't answer apps.uninstall. The row is kept. */
  | { status: "failed"; error: string };

/**
 * Deletes one Slack connection. When it is its workspace's last one, the app is uninstalled from the workspace
 * first, so Linklog stops receiving its messages. The last-connection check and the delete are one statement,
 * versioned by installed_at, so two owners disconnecting a workspace's last two connections at once uninstall
 * exactly once (D1 runs one statement at a time), and a re-install that lands meanwhile is kept.
 */
export async function disconnectSlack(db: D1Database, app: SlackApp, secret: string, c: ConnectionVersion): Promise<Disconnect> {
  const key = [c.teamId, c.slackUserId, c.userId, c.installedAt];
  for (let attempt = 0; attempt < 5; attempt++) {
    const shared = await db
      .prepare(
        `DELETE FROM slack_connections WHERE team_id=?1 AND slack_user_id=?2 AND user_id=?3 AND installed_at=?4
           AND (SELECT count(*) FROM slack_connections WHERE team_id=?1) > 1`,
      )
      .bind(...key)
      .run();
    if (shared.meta.changes) return { status: "disconnected" };
    const row = await db
      .prepare("SELECT user_id,installed_at,bot_token,(SELECT count(*) FROM slack_connections WHERE team_id=?1) n FROM slack_connections WHERE team_id=?1 AND slack_user_id=?2")
      .bind(c.teamId, c.slackUserId)
      .first<{ user_id: string; installed_at: number; bot_token: string; n: number }>();
    if (!row || row.user_id !== c.userId || row.installed_at !== c.installedAt) return { status: "already-disconnected" };
    // Another connection appeared between the two statements: it is no longer the last one.
    if (row.n > 1) continue;
    const token = await openToken({ secret }, row.bot_token);
    if (!token) return { status: "unreadable" };
    try {
      await uninstallApp(app, token);
    } catch (error) {
      if (!(error instanceof SlackApiError)) throw error;
      if (!ALREADY_REVOKED.has(error.error)) return { status: "failed", error: error.error };
    }
    await db.prepare("DELETE FROM slack_connections WHERE team_id=? AND slack_user_id=? AND user_id=? AND installed_at=?").bind(...key).run();
    return { status: "disconnected" };
  }
  throw new Error("Slack disconnect: the workspace's connections kept changing.");
}

/** Deletes a workspace's connections installed before the end of `eventTime`'s second (Slack's app_uninstalled). */
export async function forgetWorkspace(db: D1Database, teamId: string, eventTime: number) {
  const { meta } = await db.prepare("DELETE FROM slack_connections WHERE team_id=? AND installed_at<?").bind(teamId, (eventTime + 1) * 1000).run();
  return meta.changes;
}

const enc = new TextEncoder();
/** Slack's allowed clock skew for a signed request, in seconds. */
const SIGNATURE_WINDOW = 300;

/**
 * Slack's v0 request signature: HMAC-SHA256 of `v0:<timestamp>:<body>` with the signing secret, over the exact
 * bytes received, with a timestamp at most 5 minutes off. crypto.subtle.verify compares the MACs in constant time.
 */
export async function slackSigned(signingSecret: string, timestamp: string, signature: string, body: Uint8Array, now = Date.now()) {
  const mac = /^v0=([0-9a-f]{64})$/.exec(signature)?.[1];
  if (!mac || !/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_WINDOW) return false;
  const prefix = enc.encode(`v0:${timestamp}:`);
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix);
  signed.set(body, prefix.byteLength);
  const key = await crypto.subtle.importKey("raw", enc.encode(signingSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(mac.match(/../g)!, (b) => parseInt(b, 16)), signed);
}

export type MessageEvent = { type?: string; subtype?: string; bot_id?: string; user?: string; channel?: string; team?: string; text?: string };

// Messages a person wrote: plain ones (thread replies included), replies also sent to the channel, and ones with a
// file. Edits, deletes, joins and every other subtype are not new messages.
const COUNTED_SUBTYPES = new Set([undefined, "thread_broadcast", "file_share"]);
/** A new message by a person (not a bot), with an author and a channel, from `team`'s own members. */
export const countedMessage = (event: MessageEvent, team: string): event is MessageEvent & { user: string; channel: string } =>
  event.type === "message" && COUNTED_SUBTYPES.has(event.subtype) && !event.bot_id && typeof event.user === "string" && typeof event.channel === "string" &&
  (event.team === undefined || event.team === team);

// Slack escapes &, < and > in message text; &amp; goes last, so an escaped "&lt;" stays literal.
const unescape = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/**
 * The http(s) links of a message's mrkdwn text, normalized, in order, without repeats, stopping after `max + 1` so a
 * caller can tell there were more. Slack already delimits a link it recognized as `<url>` or `<url|label>`: that URL
 * is unescaped and taken whole, without the trailing-punctuation trim scanUrls applies to prose, so
 * `<https://example.com/article_|label>` keeps its `_`. Mentions, channels and specials (`<@U…>`, `<#C…>`, `<!here>`)
 * and other schemes are not links. Text outside the markup is scanned for http(s) URLs only.
 */
export function messageLinks(text: string, max: number): string[] {
  const found = new Set<string>();
  const add = (url: string) => {
    try {
      found.add(normalizeUrl(url));
    } catch {
      // Not a URL Linklog saves.
    }
  };
  const scan = (prose: string) => {
    const plain = unescape(prose);
    if (/https?:\/\//i.test(plain)) for (const url of scanUrls(plain).urls) found.add(url);
  };
  let last = 0;
  for (const markup of text.matchAll(/<([^<>]*)>/g)) {
    if (found.size > max) break;
    scan(text.slice(last, markup.index));
    last = markup.index + markup[0].length;
    const target = unescape(markup[1]!.split("|", 1)[0]!);
    if (/^https?:\/\//i.test(target)) add(target);
  }
  if (found.size <= max) scan(text.slice(last));
  return [...found].slice(0, max + 1);
}
