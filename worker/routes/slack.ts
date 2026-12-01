// Slack connections (FAC-321, ADR 0004), behind the private API's session, same-origin and write-quota checks.
//   GET /slack/install                          → Slack's authorize page, with a nonce bound to the user by a signed cookie
//   GET /slack/callback                         → creates or updates the Slack connection, then /settings?slack=<result>
//   GET /slack/connections                      → the user's Slack connections (never a token)
//   GET|PUT /slack/connections/:team/:user/channels → the channels they can pick, and which ones count
// Without the Slack configuration every one of them answers 404.
import { Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { isLocalEnv } from "../config";
import { HttpError, badRequest, notFound, ownerOf, type AppContext, type AppEnv } from "../http/context";
import { LIMITS, chargeOrThrow } from "../limits";
import { json } from "../store";
import { AUTHORIZE_URL, BOT_SCOPES, SlackApiError, exchangeCode, openToken, pickableChannels, sealToken, slackConfig, type Channel } from "../slack";

const STATE_COOKIE = "linklog_slack_state";
const COOKIE_PATH = "/api/slack";
const CHANNEL_ID = /^[CG][A-Z0-9]{2,30}$/;

const log = (event: string, extra: Record<string, string> = {}) => console.warn(JSON.stringify({ event, ...extra }));

function requireSlack(c: AppContext) {
  const slack = slackConfig(c.env);
  if (!slack) throw new HttpError(404, "Not found.");
  return slack;
}
const redirectUri = (c: AppContext) => `${c.get("config").baseURL}/api/slack/callback`;
/** Where the browser lands after Slack: Settings, with the outcome for the Slack section to show. */
const backToSettings = (c: AppContext, result: "connected" | "invalid" | "denied" | "failed" | "taken") => c.redirect(`/settings?slack=${result}`);

type ConnectionRow = { bot_token: string; channels: string };

/** The caller's own connection and its bot token: 404 for anyone else's, 409 when the token can't be read. */
async function ownedConnection(c: AppContext) {
  const { team, user } = c.req.param() as { team: string; user: string };
  const row = await c.env.DB.prepare("SELECT bot_token,channels FROM slack_connections WHERE team_id=? AND slack_user_id=? AND user_id=?")
    .bind(team, user, ownerOf(c))
    .first<ConnectionRow>();
  if (!row) throw notFound("Slack connection");
  const token = await openToken(c.get("config"), row.bot_token);
  if (!token) throw new HttpError(409, "Linklog can no longer read this Slack connection. Add Linklog to Slack again.", "slack-reconnect");
  return { team, user, token, selected: JSON.parse(row.channels) as string[] };
}

async function channelsOrThrow(token: string, slackUserId: string): Promise<Channel[]> {
  try {
    return await pickableChannels(token, slackUserId);
  } catch (error) {
    if (!(error instanceof SlackApiError)) throw error;
    log("slack_channels_failed", { method: error.method, error: error.error });
    throw new HttpError(502, "Slack didn't send the channel list. Try again.", "slack-unavailable");
  }
}

export const slackConnectRoutes = new Hono<AppEnv>()
  // "Add to Slack" links here. The state Slack carries back is a nonce; the signed cookie says which user
  // started the install with it, so a callback only completes for that user in that browser.
  .get("/slack/install", async (c) => {
    const slack = requireSlack(c);
    const config = c.get("config"), userId = ownerOf(c);
    await chargeOrThrow(c.env.DB, [{ key: `slack-install:${userId}`, limit: LIMITS.slackInstallsPerUser, cost: 1 }], "Too many attempts to add Linklog to Slack. Try again later.");
    const nonce = crypto.randomUUID();
    await setSignedCookie(c, STATE_COOKIE, `${userId}.${nonce}`, config.secret, { httpOnly: true, sameSite: "Lax", secure: !isLocalEnv(config.appEnv), path: COOKIE_PATH, maxAge: 600 });
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({ client_id: slack.clientId, scope: BOT_SCOPES.join(","), redirect_uri: redirectUri(c), state: nonce }).toString();
    return c.redirect(url.toString());
  })
  .get("/slack/callback", async (c) => {
    const slack = requireSlack(c);
    const config = c.get("config"), userId = ownerOf(c);
    const signed = await getSignedCookie(c, config.secret, STATE_COOKIE);
    // One use, whatever the outcome: a replayed redirect finds no cookie.
    deleteCookie(c, STATE_COOKIE, { path: COOKIE_PATH, httpOnly: true, sameSite: "Lax", secure: !isLocalEnv(config.appEnv) });
    const state = c.req.query("state");
    if (!state || signed !== `${userId}.${state}`) {
      log("slack_install_rejected", { reason: signed ? "state" : signed === false ? "signature" : "cookie" });
      return backToSettings(c, "invalid");
    }
    if (c.req.query("error")) return backToSettings(c, "denied");
    const code = c.req.query("code");
    if (!code) return backToSettings(c, "failed");

    let installation;
    try {
      installation = await exchangeCode(slack, code, redirectUri(c));
    } catch (error) {
      if (!(error instanceof SlackApiError)) throw error;
      log("slack_install_failed", { error: error.error });
      return backToSettings(c, "failed");
    }
    const { teamId, teamName, slackUserId, botUserId, botToken } = installation;
    // A Slack identity belongs to one Linklog user: anyone else's attempt changes nothing. Re-authorizing
    // updates the row in place and keeps its channels.
    const saved = await c.env.DB.prepare(
      `INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,created_at,installed_at) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(team_id,slack_user_id) DO UPDATE SET
         team_name=excluded.team_name,bot_token=excluded.bot_token,bot_user_id=excluded.bot_user_id,installed_at=excluded.installed_at
       WHERE slack_connections.user_id=excluded.user_id`,
    )
      .bind(teamId, slackUserId, userId, teamName, await sealToken(config, botToken), botUserId, new Date().toISOString(), Date.now())
      .run();
    if (!saved.meta.changes) {
      log("slack_install_taken");
      return backToSettings(c, "taken");
    }
    return backToSettings(c, "connected");
  })
  .get("/slack/connections", async (c) => {
    requireSlack(c);
    const { results } = await c.env.DB.prepare(
      "SELECT team_id,team_name,slack_user_id,channels,installed_at FROM slack_connections WHERE user_id=? ORDER BY team_name,team_id,slack_user_id",
    )
      .bind(ownerOf(c))
      .all<{ team_id: string; team_name: string; slack_user_id: string; channels: string; installed_at: number }>();
    return json({
      connections: results.map((r) => ({ teamId: r.team_id, teamName: r.team_name, slackUserId: r.slack_user_id, channels: JSON.parse(r.channels) as string[], installedAt: r.installed_at })),
    });
  })
  .get("/slack/connections/:team/:user/channels", async (c) => {
    requireSlack(c);
    const { user, token, selected } = await ownedConnection(c);
    return json({ channels: await channelsOrThrow(token, user), selected });
  })
  // Only channels from the current list are stored: ones this Slack user is in and the bot is in too.
  .put("/slack/connections/:team/:user/channels", async (c) => {
    requireSlack(c);
    const wanted = c.get("body").channels;
    if (!Array.isArray(wanted) || wanted.some((id) => typeof id !== "string" || !CHANNEL_ID.test(id)))
      throw badRequest("Send `channels`: a list of Slack channel ids.");
    const { team, user, token } = await ownedConnection(c);
    const pickable = new Set((await channelsOrThrow(token, user)).map((ch) => ch.id));
    const channels = [...new Set(wanted as string[])];
    const unknown = channels.filter((id) => !pickable.has(id));
    if (unknown.length) throw badRequest(`Pick channels from the list: ${unknown.join(", ")} isn't one you and Linklog's bot are both in.`);
    const done = await c.env.DB.prepare("UPDATE slack_connections SET channels=? WHERE team_id=? AND slack_user_id=? AND user_id=?")
      .bind(JSON.stringify(channels), team, user, ownerOf(c))
      .run();
    if (!done.meta.changes) throw notFound("Slack connection");
    return json({ channels });
  });
