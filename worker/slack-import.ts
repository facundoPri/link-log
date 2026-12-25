// Importing a Slack channel's past messages (FAC-323). One Workflow run per import, one conversations.history page
// per step: Slack allows an app outside the Marketplace 1 call per minute, at most 15 messages per call. Each page
// is read newest first and its messages are saved right away, one addLinks call per message at the message's own
// time (savedAt), so the library order never depends on the order of the calls. The checkpoint is the oldest
// message handled: a restart replays the finished steps, and a new run reads only what is older.
// Never log a token or message text.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { reportError } from "./alerts";
import { LIMITS, LimitError, chargeOrThrow } from "./limits";
import { addLinks } from "./links";
import { PlanLimitError } from "./quotas";
import { MAX_MESSAGE_LINKS, SlackApiError, channelHistory, countedMessage, messageLinks, millisTs, openToken, tsMillis } from "./slack";

/** One import of one channel. `run` names the import's instances: `<run>-<generation>`. */
export type SlackImportParams = { teamId: string; slackUserId: string; channelId: string; run: string; generation: number };
export const importInstanceId = (p: Pick<SlackImportParams, "run" | "generation">) => `${p.run}-${p.generation}`;

/**
 * Steps one instance takes before handing over to the next. Cloudflare allows 10,000 per instance on Workers Paid
 * and 1,024 on Workers Free (sleeps don't count); a page takes at most 17 plus its waits, so 900 fits either plan.
 */
const STEP_BUDGET = 900;

/** A message read: its ts and the links to save (none when it isn't the connection user's own counted message). */
type Read = { ts: string; urls: string[] };
type Page = { stop: true } | { retryAfter: number } | { messages: Read[]; hasMore: boolean };
type Added = { stop: true } | { wait: number } | { saved: number };

const RECONNECT = "Slack no longer lets Linklog read this workspace. Add Linklog to Slack again, then import again.";
/** Why an import failed, in the words Settings shows, by Slack's error name. */
const REFUSALS: Record<string, string> = {
  not_in_channel: "Linklog's bot is no longer in this channel. Add it to the channel in Slack, then import again.",
  channel_not_found: "Slack can't find this channel anymore.",
  token_revoked: RECONNECT,
  token_expired: RECONNECT,
  invalid_auth: RECONNECT,
  not_authed: RECONNECT,
  account_inactive: RECONNECT,
  missing_scope: RECONNECT,
  no_permission: RECONNECT,
};
const UNREADABLE = "Linklog can no longer read this Slack connection. Add Linklog to Slack again, then import again.";
const PLAN_FULL = "Your plan has no room for the next message's links. See Usage. When there is room, import again: it goes on from here.";
const STOPPED = "The import stopped because Slack or Linklog didn't answer. Try again.";
// Slack's answers for a failure on its side or on the way: the step retries them, and only when they outlast the
// retries does the import fail (STOPPED).
const TRANSIENT = new Set(["unreachable", "invalid_response", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);
const refusal = (error: string) => REFUSALS[error] ?? `Slack refused to send this channel's messages (${error}).`;
const log = (event: string, extra: Record<string, string> = {}) => console.warn(JSON.stringify({ event, ...extra }));
/**
 * The cause an alert gives a failed call to Slack: it is down, or it refuses us for something we have to fix. Slack's
 * own error name stays in the logs, since an alert only holds labels of ours.
 */
export const slackFault = (error: string) => (TRANSIENT.has(error) ? "slack-unavailable" : "slack-refused");

export class SlackImportWorkflow extends WorkflowEntrypoint<Env, SlackImportParams> {
  override async run(event: WorkflowEvent<SlackImportParams>, step: WorkflowStep) {
    await importChannel(this.env, event.payload, step);
  }
}

/**
 * Runs one instance of an import. It stops at its next step once the import is no longer running under this instance:
 * cancelled, its channel no longer allowed, restarted as another instance, or deleted with its connection. A Slack
 * refusal, an unreadable token, or an error that outlasts a step's retries ends it as failed, with a reason.
 */
export async function importChannel(env: Env, params: SlackImportParams, step: WorkflowStep, options: { stepBudget?: number } = {}) {
  try {
    await runImport(env, params, step, options);
  } catch (error) {
    log("slack_import_failed", { error: error instanceof SlackApiError ? error.error : error instanceof Error ? error.name : "unknown" });
    // An error that crossed a Workflow step may have lost its class, so Slack's is told by its message too. Only a
    // transient one gets here.
    const slack = error instanceof SlackApiError || (error instanceof Error && /^Slack [\w.]+ failed: /.test(error.message));
    await step.do("record-failure", () => failImport(env, params, STOPPED, slack ? { cause: "slack-unavailable" } : { error }));
  }
}

/**
 * Ends this instance's running import as failed. A `fault` of ours or Slack's is an alert, told only by the write that
 * ended the import, so a repeated step or a cancelled import tells nothing.
 */
async function failImport(env: Env, p: SlackImportParams, reason: string, fault?: { error: unknown } | { cause: string }) {
  const { meta } = await env.DB
    .prepare("UPDATE slack_imports SET status='failed',reason=?,updated_at=? WHERE team_id=? AND slack_user_id=? AND channel_id=? AND instance_id=? AND status='running'")
    .bind(reason, new Date().toISOString(), p.teamId, p.slackUserId, p.channelId, importInstanceId(p))
    .run();
  if (fault && meta.changes) await reportError(env, { kind: "background", subject: "slack/import", ...fault });
}

async function runImport(env: Env, params: SlackImportParams, step: WorkflowStep, { stepBudget = STEP_BUDGET } = {}) {
  const db = env.DB;
  const { teamId, slackUserId, channelId } = params;
  const instance = importInstanceId(params);
  const key = [teamId, slackUserId, channelId, instance];
  const mine = "team_id=? AND slack_user_id=? AND channel_id=? AND instance_id=?";
  /** This instance's running import and its connection, or null once it is no longer this instance's to run. */
  const current = () =>
    db.prepare(
      `SELECT i.user_id,i.checkpoint,c.installed_at,c.bot_token,c.team_name FROM slack_imports i
       JOIN slack_connections c ON c.team_id=i.team_id AND c.slack_user_id=i.slack_user_id
       WHERE i.team_id=? AND i.slack_user_id=? AND i.channel_id=? AND i.instance_id=? AND i.status='running'`,
    ).bind(...key).first<{ user_id: string; checkpoint: string | null; installed_at: number; bot_token: string; team_name: string }>();
  /**
   * Records the messages handled down to `checkpoint`, only when it is older than the saved one: a step retried after
   * its writes landed counts nothing twice. A Cancel that arrived meanwhile still gets the message's checkpoint.
   */
  const progress = (checkpoint: string, read: number, links: number) =>
    db.prepare(
      `UPDATE slack_imports SET checkpoint=?1,messages_read=messages_read+?2,links_found=links_found+?3,updated_at=?4
       WHERE team_id=?5 AND slack_user_id=?6 AND channel_id=?7 AND instance_id=?8 AND (checkpoint IS NULL OR CAST(?1 AS REAL) < CAST(checkpoint AS REAL))`,
    ).bind(checkpoint, read, links, new Date().toISOString(), ...key).run();
  const finish = () =>
    db.prepare(`UPDATE slack_imports SET status='done',updated_at=? WHERE ${mine} AND status='running'`).bind(new Date().toISOString(), ...key).run();

  let steps = 0;
  const run = <T>(name: string, fn: () => Promise<T>) => (steps++, step.do(name, fn as () => Promise<never>) as Promise<T>);

  for (let page = 0; ; page++) {
    let read: Page;
    for (let attempt = 0; ; attempt++) {
      read = await run<Page>(`read-${page}-${attempt}`, async () => {
        const row = await current();
        if (!row) return { stop: true };
        const token = await openToken({ secret: String(env.BETTER_AUTH_SECRET) }, row.bot_token);
        if (!token) {
          log("slack_import_failed", { error: "unreadable_token" });
          await failImport(env, params, UNREADABLE, { cause: "slack-token-unreadable" });
          return { stop: true };
        }
        let result;
        try {
          // Before connecting only: later messages came through live events.
          result = await channelHistory(token, channelId, row.checkpoint ?? millisTs(row.installed_at));
        } catch (error) {
          if (!(error instanceof SlackApiError) || TRANSIENT.has(error.error)) throw error;
          log("slack_import_failed", { error: error.error });
          // A bot taken out of the channel or a workspace that removed the app is the user's to solve, not a fault.
          await failImport(env, params, refusal(error.error), Object.hasOwn(REFUSALS, error.error) ? undefined : { cause: "slack-refused" });
          return { stop: true };
        }
        if ("retryAfter" in result) return result;
        return {
          hasMore: result.hasMore,
          messages: result.messages.map((m) => ({
            ts: m.ts,
            urls: countedMessage({ ...m, channel: channelId }, teamId) && m.user === slackUserId && typeof m.text === "string"
              ? messageLinks(m.text, MAX_MESSAGE_LINKS).slice(0, MAX_MESSAGE_LINKS)
              : [],
          })),
        };
      });
      if (!("retryAfter" in read)) break;
      await step.sleep(`slack-wait-${page}-${attempt}`, `${read.retryAfter} seconds`);
    }
    if ("stop" in read) return;

    let unrecorded = 0;
    for (const message of read.messages) {
      unrecorded++;
      if (!message.urls.length) continue;
      for (let attempt = 0; ; attempt++) {
        const added = await run<Added>(`add-${message.ts}-${attempt}`, async () => {
          const row = await current();
          if (!row) return { stop: true };
          const userId = row.user_id;
          let charged;
          try {
            // Charged before addLinks knows whether the links are Duplicates, as for a live message.
            charged = await chargeOrThrow(db, [{ key: `writes:${userId}`, limit: LIMITS.writesPerUser, cost: 1, code: "writes" }]);
            const results = await addLinks(env, userId, message.urls, {
              source: { source: "slack", teamId, teamName: row.team_name, channelId },
              savedAt: tsMillis(message.ts),
            });
            // New Links only: a Duplicate, or a URL this import saved from a newer message, was already counted or saved.
            const saved = results.filter((r) => "created" in r && r.created).length;
            await progress(message.ts, unrecorded, saved);
            return { saved };
          } catch (error) {
            if (error instanceof PlanLimitError) {
              // It can take weeks to have room again: the import ends, and its checkpoint is where the next one starts.
              await charged?.release();
              await failImport(env, params, PLAN_FULL);
              return { stop: true };
            }
            if (!(error instanceof LimitError)) throw error;
            await charged?.release();
            return { wait: error.retryAfter ?? 60 };
          }
        });
        if ("stop" in added) return;
        if ("saved" in added) break;
        await step.sleep(`quota-${message.ts}-${attempt}`, `${added.wait} seconds`);
      }
      unrecorded = 0;
    }

    const done = !read.hasMore || !read.messages.length;
    const oldest = read.messages.at(-1)?.ts;
    await run(`page-${page}`, async () => {
      if (oldest) await progress(oldest, unrecorded, 0);
      if (done) await finish();
    });
    if (done) return;
    await step.sleep(`pace-${page}`, "1 minute");
    if (steps >= stepBudget) {
      const next = { ...params, generation: params.generation + 1 };
      await run(`continue-${next.generation}`, async () => {
        const moved = await db.prepare("UPDATE slack_imports SET instance_id=?,updated_at=? WHERE team_id=? AND slack_user_id=? AND channel_id=? AND instance_id IN (?,?) AND status='running'")
          .bind(importInstanceId(next), new Date().toISOString(), teamId, slackUserId, channelId, instance, importInstanceId(next))
          .run();
        if (!moved.meta.changes) return;
        try {
          await env.SLACK_IMPORT.create({ id: importInstanceId(next), params: next });
        } catch (error) {
          // A retry of this step after the instance was created.
          if (!/already exists/i.test(String(error))) throw error;
        }
      });
      return;
    }
  }
}
