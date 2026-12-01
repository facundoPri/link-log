// Slack app (FAC-321, ADR 0004): configuration, bot token sealing and the Web API calls Linklog makes.
// Never log a token, an OAuth code or message text: only Slack's error names.
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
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
export const sealToken = (config: AppConfig, token: string) => symmetricEncrypt({ key: config.secret, data: token });
/** The bot token, or null when it can't be decrypted (sealed under another secret, or corrupt). */
export const openToken = (config: AppConfig, sealed: string) => symmetricDecrypt({ key: config.secret, data: sealed }).then((t) => t || null, () => null);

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
