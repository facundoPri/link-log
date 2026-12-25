// Slack connections (FAC-321, ADR 0004), behind the private API's session, same-origin and write-quota checks.
//   GET /slack/install                          → Slack's authorize page, with a nonce bound to the user by a signed cookie
//   GET /slack/callback                         → creates or updates the Slack connection, then /settings/slack?slack=<result>
//   GET /slack/connections                      → the user's Slack connections (never a token)
//   GET|PUT /slack/connections/:team/:user/channels → the channels they can pick, and which ones count
//   DELETE /slack/connections/:team/:user       → disconnects it; the workspace's last one also uninstalls the app
//   POST /slack/connections/:team/:user/channels/:channel/import → imports an allowed channel's past messages
//   POST /slack/connections/:team/:user/channels/:channel/import/cancel → stops it after the message in progress
//   GET /slack/connections/:team/:user/imports  → the connection's imports and their progress (Settings polls it)
// Without the Slack configuration every one of them answers 404.
// The events route is public, signed by Slack instead (slackEventRoutes, mounted before the private API):
//   POST /slack/events                          → saves the links of a message to its author's library, and
//                                                  forgets a workspace Slack removed the app from
import { Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { reportError } from "../alerts";
import { isLocalEnv } from "../config";
import { HttpError, badRequest, notFound, ownerOf, type AppContext, type AppEnv } from "../http/context";
import { MAX_BODY_BYTES, readBoundedBytes } from "../http/middleware";
import { LIMITS, LimitError, chargeOrThrow } from "../limits";
import { PlanLimitError } from "../quotas";
import { addLinks } from "../links";
import { importInstanceId, slackFault, type SlackImportParams } from "../slack-import";
import { json } from "../store";
import {
  AUTHORIZE_URL, BOT_SCOPES, MAX_MESSAGE_LINKS, SlackApiError, countedMessage, disconnectSlack, exchangeCode, forgetWorkspace, messageLinks, openToken, pickableChannels, sealToken,
  slackConfig, slackSigned,
  type Channel, type MessageEvent,
} from "../slack";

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
/** Where the browser lands after Slack: Settings › Slack, with the outcome to show. */
const backToSettings = (c: AppContext, result: "connected" | "invalid" | "denied" | "failed" | "taken") => c.redirect(`/settings/slack?slack=${result}`);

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

/**
 * Whether a Slack import's Workflow instance may still run it. Only an instance that ended (errored, terminated,
 * complete) or doesn't exist is not; an instance whose status can't be read counts as alive, so a start never runs
 * two instances of one import.
 */
async function instanceAlive(env: Env, id: string) {
  try {
    const { status } = await (await env.SLACK_IMPORT.get(id)).status();
    return !["errored", "terminated", "complete"].includes(status);
  } catch (error) {
    return !/not.?found/i.test(String(error));
  }
}

type ImportRow = { channel_id: string; status: string; reason: string | null; messages_read: number; links_found: number };
const IMPORT_COLUMNS = "channel_id,status,reason,messages_read,links_found";
// `reason` says why a failed import stopped, in words for the user. `linksFound` counts the Links it added.
const importView = (row: ImportRow) => ({ channelId: row.channel_id, status: row.status, reason: row.reason, messagesRead: row.messages_read, linksFound: row.links_found });

const ORPHANED = "The import stopped unexpectedly.";
/** Marks a running import failed when its instance no longer runs it; a newer run under another instance is kept. */
async function failOrphan(c: AppContext, team: string, user: string, channel: string, instanceId: string) {
  log("slack_import_orphaned");
  const { meta } = await c.env.DB
    .prepare("UPDATE slack_imports SET status='failed',reason=?,updated_at=? WHERE team_id=? AND slack_user_id=? AND channel_id=? AND instance_id=? AND status='running'")
    .bind(ORPHANED, new Date().toISOString(), team, user, channel, instanceId)
    .run();
  // Several tabs may find the same one: only the write that ended it tells.
  if (meta.changes) c.executionCtx.waitUntil(reportError(c.env, { kind: "background", subject: "slack/import", cause: "interrupted" }));
}
/** A running import updates its row at least once a minute, except while it waits out a quota or Retry-After. */
const STALE_MS = 5 * 60_000;

/** Refusals of an install that say nothing about us: a code used twice or too late, and a kind of workspace we don't support. */
const USER_INSTALL_ERRORS = ["invalid_code", "code_already_used", "enterprise_install"];

/** The caller's import of a channel, as the routes answer it: 404 for none, or someone else's. */
async function importOf(c: AppContext, team: string, user: string, channel: string) {
  const row = await c.env.DB.prepare(`SELECT ${IMPORT_COLUMNS} FROM slack_imports WHERE team_id=? AND slack_user_id=? AND channel_id=? AND user_id=?`)
    .bind(team, user, channel, ownerOf(c))
    .first<ImportRow>();
  if (!row) throw notFound("Slack import");
  return importView(row);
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
      if (!USER_INSTALL_ERRORS.includes(error.error))
        c.executionCtx.waitUntil(reportError(c.env, { kind: "background", subject: "slack/install", cause: slackFault(error.error) }));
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
    const [done] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE slack_connections SET channels=? WHERE team_id=? AND slack_user_id=? AND user_id=?").bind(JSON.stringify(channels), team, user, ownerOf(c)),
      // A channel no longer allowed stops its import, as its live messages stop counting.
      c.env.DB.prepare(
        "UPDATE slack_imports SET status='cancelled',updated_at=? WHERE team_id=? AND slack_user_id=? AND user_id=? AND status='running' AND channel_id NOT IN (SELECT value FROM json_each(?))",
      ).bind(new Date().toISOString(), team, user, ownerOf(c), JSON.stringify(channels)),
    ]);
    if (!done!.meta.changes) throw notFound("Slack connection");
    return json({ channels });
  })
  // Reads no Slack token, so progress shows even for a connection whose token can't be read any more.
  .get("/slack/connections/:team/:user/imports", async (c) => {
    requireSlack(c);
    const { team, user } = c.req.param();
    const connection = await c.env.DB.prepare("SELECT 1 FROM slack_connections WHERE team_id=? AND slack_user_id=? AND user_id=?").bind(team, user, ownerOf(c)).first();
    if (!connection) throw notFound("Slack connection");
    const { results } = await c.env.DB.prepare(`SELECT ${IMPORT_COLUMNS},instance_id,updated_at FROM slack_imports WHERE team_id=? AND slack_user_id=? AND user_id=? ORDER BY started_at,channel_id`)
      .bind(team, user, ownerOf(c))
      .all<ImportRow & { instance_id: string; updated_at: string }>();
    // A run whose instance died would show as running forever, with its Import button disabled. One that hasn't
    // written for a while is checked: if its instance ended or is gone, it is failed, and the row offers the button.
    for (const row of results) {
      if (row.status !== "running" || Date.parse(row.updated_at) > Date.now() - STALE_MS || (await instanceAlive(c.env, row.instance_id))) continue;
      await failOrphan(c, team, user, row.channel_id, row.instance_id);
      Object.assign(row, { status: "failed", reason: ORPHANED });
    }
    return json({ imports: results.map(importView) });
  })
  // One import per channel at a time: starting while one runs answers 409. A finished or stopped import starts again
  // from its checkpoint, so it reads only messages older than the ones it already handled.
  .post("/slack/connections/:team/:user/channels/:channel/import", async (c) => {
    requireSlack(c);
    const { team, user, selected } = await ownedConnection(c);
    const channel = c.req.param("channel");
    if (!selected.includes(channel)) throw new HttpError(409, "Allow this channel in Linklog before importing its past messages.", "slack-channel-not-allowed");
    const userId = ownerOf(c), db = c.env.DB, now = new Date().toISOString();
    const params: SlackImportParams = { teamId: team, slackUserId: user, channelId: channel, run: crypto.randomUUID(), generation: 0 };
    const instanceId = importInstanceId(params);
    const key = [team, user, channel];
    const before = await db.prepare("SELECT status,instance_id FROM slack_imports WHERE team_id=? AND slack_user_id=? AND channel_id=?").bind(...key).first<{ status: string; instance_id: string }>();
    // A running import whose instance no longer runs it (errored, terminated, or gone after a deploy) would answer 409
    // forever: it is marked failed, then started again from its checkpoint.
    if (before?.status === "running" && !(await instanceAlive(c.env, before.instance_id))) {
      await failOrphan(c, team, user, channel, before.instance_id);
      before.status = "failed";
    }
    const started = await db.prepare(
      `INSERT INTO slack_imports(team_id,slack_user_id,channel_id,user_id,status,instance_id,started_at,updated_at) VALUES(?,?,?,?,'running',?,?,?)
       ON CONFLICT(team_id,slack_user_id,channel_id) DO UPDATE SET status='running',reason=NULL,instance_id=excluded.instance_id,started_at=excluded.started_at,updated_at=excluded.updated_at
       WHERE slack_imports.status<>'running'`,
    ).bind(...key, userId, instanceId, now, now).run();
    if (!started.meta.changes) throw new HttpError(409, "This channel is already being imported.", "slack-import-running");
    try {
      await c.env.SLACK_IMPORT.create({ id: instanceId, params });
    } catch (error) {
      // Nothing runs this import: put it back as it was, so it can be started again.
      await (before
        ? db.prepare("UPDATE slack_imports SET status=? WHERE team_id=? AND slack_user_id=? AND channel_id=? AND instance_id=?").bind(before.status, ...key, instanceId)
        : db.prepare("DELETE FROM slack_imports WHERE team_id=? AND slack_user_id=? AND channel_id=? AND instance_id=?").bind(...key, instanceId)
      ).run();
      throw error;
    }
    return json({ import: await importOf(c, team, user, channel) }, 202);
  })
  // Stops the import after the message in progress; the Links it saved stay, and starting it again resumes from its
  // checkpoint. An import that isn't running is answered as it is. Needs no bot token, so it works on an unreadable one.
  .post("/slack/connections/:team/:user/channels/:channel/import/cancel", async (c) => {
    requireSlack(c);
    const { team, user, channel } = c.req.param();
    await c.env.DB.prepare("UPDATE slack_imports SET status='cancelled',updated_at=? WHERE team_id=? AND slack_user_id=? AND channel_id=? AND user_id=? AND status='running'")
      .bind(new Date().toISOString(), team, user, channel, ownerOf(c))
      .run();
    return json({ import: await importOf(c, team, user, channel) });
  })
  // `installedAt` is the one GET /slack/connections listed: it names the installation the user means, so a stale
  // disconnect never removes (or uninstalls) a newer one. FAC-322 refetches the list on "already-disconnected".
  // Someone else's connection answers "already-disconnected" too, never 404, so it can't reveal who is linked.
  .delete("/slack/connections/:team/:user", async (c) => {
    const slack = requireSlack(c);
    const installedAt = c.get("body").installedAt;
    if (typeof installedAt !== "number" || !Number.isSafeInteger(installedAt) || installedAt < 0)
      throw badRequest("Send `installedAt`: the connection's installedAt from GET /api/slack/connections.");
    const { team, user } = c.req.param();
    const result = await disconnectSlack(c.env.DB, slack, c.get("config").secret, { teamId: team, slackUserId: user, userId: ownerOf(c), installedAt });
    switch (result.status) {
      case "unreadable":
        throw new HttpError(409, "Linklog can no longer read this Slack connection. Add Linklog to Slack again, then disconnect.", "slack-reconnect");
      case "failed":
        log("slack_uninstall_failed", { error: result.error });
        throw new HttpError(502, "Slack didn't confirm removing Linklog from the workspace. Try again.", "slack-unavailable");
      default:
        return json({ status: result.status });
    }
  });

/** A message, or one of the events that remove the app from a workspace. */
type SlackEvent = MessageEvent & { tokens?: { oauth?: unknown; bot?: unknown } };

const received = () => new Response(null, { status: 200 });

/**
 * Slack's Events API. Only Slack's signature authenticates a request: there is no session or API key, and no user
 * id comes from the request. A message lands only in the library of the Linklog user linked to its author
 * (team_id, event.user), and only from a channel that user chose. Everything else answers 200 and is dropped
 * unread, as Slack expects; a 429 (writes budget) or 5xx makes Slack deliver it again. A redelivery saves Duplicates.
 */
export const slackEventRoutes = new Hono<AppEnv>().post("/slack/events", async (c) => {
  const slack = requireSlack(c);
  if (Number(c.req.header("content-length") || 0) > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
  const raw = await readBoundedBytes(c.req.raw, MAX_BODY_BYTES);
  if (!(await slackSigned(slack.signingSecret, c.req.header("x-slack-request-timestamp") ?? "", c.req.header("x-slack-signature") ?? "", raw))) {
    log("slack_event_rejected");
    return json({ error: "Invalid signature." }, 401);
  }
  let envelope: { type?: unknown; challenge?: unknown; team_id?: unknown; event_time?: unknown; event?: SlackEvent } | null;
  try {
    envelope = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw badRequest("Body is not valid JSON.");
  }
  if (envelope?.type === "url_verification") return json({ challenge: envelope.challenge });
  const team = envelope?.team_id, event = envelope?.event;
  if (envelope?.type !== "event_callback" || typeof team !== "string" || !event) return received();
  // The app was removed from the workspace (Slack sends both, in any order). Only installations from before the
  // end of the event's second go, so a delayed event leaves a newer one in place.
  if (event.type === "app_uninstalled" || (event.type === "tokens_revoked" && Array.isArray(event.tokens?.bot) && event.tokens.bot.length)) {
    const eventTime = envelope.event_time;
    if (typeof eventTime === "number" && Number.isSafeInteger(eventTime)) log("slack_workspace_removed", { event: event.type, rows: String(await forgetWorkspace(c.env.DB, team, eventTime)) });
    return received();
  }
  if (!countedMessage(event, team)) return received();
  const urls = messageLinks(typeof event.text === "string" ? event.text : "", MAX_MESSAGE_LINKS);
  if (!urls.length) return received();

  const connection = await c.env.DB.prepare("SELECT user_id,team_name,channels FROM slack_connections WHERE team_id=? AND slack_user_id=?")
    .bind(team, event.user)
    .first<{ user_id: string; team_name: string; channels: string }>();
  if (!connection || !(JSON.parse(connection.channels) as string[]).includes(event.channel)) return received();

  // Charged before addLinks knows whether the links are Duplicates, so a redelivery spends 1 write too.
  await chargeOrThrow(c.env.DB, [{ key: `writes:${connection.user_id}`, limit: LIMITS.writesPerUser, cost: 1, code: "writes" }]);
  if (urls.length > MAX_MESSAGE_LINKS) log("slack_links_truncated", { saved: String(MAX_MESSAGE_LINKS) });
  try {
    await addLinks(c.env, connection.user_id, urls.slice(0, MAX_MESSAGE_LINKS), { source: { source: "slack", teamId: team, teamName: connection.team_name } });
  } catch (error) {
    // Slack would retry a 429 within minutes, long before the hourly links window resets: the message is dropped.
    // A plan's limits don't reset by then either.
    if (!(error instanceof PlanLimitError || (error instanceof LimitError && error.code === "links"))) throw error;
    log("slack_links_limited");
  }
  return received();
});
