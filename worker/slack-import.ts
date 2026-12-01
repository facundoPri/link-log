// Importing a Slack channel's past messages (FAC-323). One Workflow run per import, one conversations.history page
// per step: Slack allows an app outside the Marketplace 1 call per minute, at most 15 messages per call. Each page
// is read newest first and its messages are saved right away, one addLinks call per message at the message's own
// time (savedAt), so the library order never depends on the order of the calls. The checkpoint is the oldest
// message handled: a restart replays the finished steps, and a new run reads only what is older.
// Never log a token or message text.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { LIMITS, LimitError, chargeOrThrow } from "./limits";
import { addLinks } from "./links";
import { MAX_MESSAGE_LINKS, channelHistory, countedMessage, messageLinks, millisTs, openToken, tsMillis } from "./slack";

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

export class SlackImportWorkflow extends WorkflowEntrypoint<Env, SlackImportParams> {
  override async run(event: WorkflowEvent<SlackImportParams>, step: WorkflowStep) {
    await importChannel(this.env, event.payload, step);
  }
}

export async function importChannel(env: Env, params: SlackImportParams, step: WorkflowStep, { stepBudget = STEP_BUDGET } = {}) {
  const db = env.DB;
  const { teamId, slackUserId, channelId } = params;
  const instance = importInstanceId(params);
  const key = [teamId, slackUserId, channelId, instance];
  const mine = "team_id=? AND slack_user_id=? AND channel_id=? AND instance_id=? AND status='running'";
  /** This instance's running import and its connection, or null once it is no longer this instance's to run. */
  const current = () =>
    db.prepare(
      `SELECT i.user_id,i.checkpoint,c.installed_at,c.bot_token,c.team_name FROM slack_imports i
       JOIN slack_connections c ON c.team_id=i.team_id AND c.slack_user_id=i.slack_user_id
       WHERE i.team_id=? AND i.slack_user_id=? AND i.channel_id=? AND i.instance_id=? AND i.status='running'`,
    ).bind(...key).first<{ user_id: string; checkpoint: string | null; installed_at: number; bot_token: string; team_name: string }>();
  /** Records the messages handled up to `checkpoint`; `done` ends the import. */
  const progress = (checkpoint: string | null, read: number, links: number, done = false) =>
    db.prepare(
      `UPDATE slack_imports SET checkpoint=coalesce(?,checkpoint),messages_read=messages_read+?,links_found=links_found+?,updated_at=?${done ? ",status='done'" : ""} WHERE ${mine}`,
    ).bind(checkpoint, read, links, new Date().toISOString(), ...key).run();

  let steps = 0;
  const run = <T>(name: string, fn: () => Promise<T>) => (steps++, step.do(name, fn as () => Promise<never>) as Promise<T>);

  for (let page = 0; ; page++) {
    let read: Page;
    for (let attempt = 0; ; attempt++) {
      read = await run<Page>(`read-${page}-${attempt}`, async () => {
        const row = await current();
        if (!row) return { stop: true };
        const token = await openToken({ secret: String(env.BETTER_AUTH_SECRET) }, row.bot_token);
        if (!token) throw new Error("The Slack connection's bot token can't be read.");
        // Before connecting only: later messages came through live events.
        const result = await channelHistory(token, channelId, row.checkpoint ?? millisTs(row.installed_at));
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
            const saved = results.filter((r) => "id" in r).length;
            await progress(message.ts, unrecorded, saved);
            return { saved };
          } catch (error) {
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
    await run(`page-${page}`, async () => void (await progress(read.messages.at(-1)?.ts ?? null, unrecorded, 0, done)));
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
