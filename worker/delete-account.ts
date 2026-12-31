// Deleting an account and everything stored for it (FAC-629). The user's own DELETE /api/account and the owner's
// scripts/delete-account.ts share these steps, in this order:
//   1. Slack: Linklog is uninstalled from the workspaces where this account has the last connection. A refusal never
//      blocks the deletion.
//   2. D1, one transaction (deleteRows). From here the account is gone: its sessions and API keys answer 401 on their
//      next request, and no write of a job still running can land, because every one needs its rows. It also notes which
//      subscriptions to cancel at the payment provider. That is tried at once, and by the cron until it works.
//   3. The per-user counters and the files under users/<id>/ (sweep). Step 2 leaves the id in `account_deletions`, so
//      the cron repeats this step until it works and for SETTLE_MS more, for whatever was being stored meanwhile.
// Never log an email, a workspace's name or a token here.
import { errorDetail } from "./error-detail";
import { stopWorkflow } from "./jobs";
import { fillSlots } from "./slots";
import { parseBatchKind, runsInJevQueue } from "./job-routing";
import { finishCancellations, forgetPayments } from "./payments";
import { disconnectSlack, slackConfig, type SlackApp } from "./slack";

/** The Slack app's credentials and the secret that seals its tokens. */
export type SlackAccess = SlackApp & { secret: string };

const SAFE_ID = /^[A-Za-z0-9_-]{16,}$/;
export const assertSafeId = (id: string) => {
  if (!SAFE_ID.test(id)) throw new Error(`Refusing: user id "${id}" does not look like an id, so users/<id>/ could match other users' objects.`);
};

export const r2Prefix = (userId: string) => `users/${userId}/`;
/** Every per-user counter in app_rate_limits. `email:to:<sha256>` is per address, not per account: it expires on its own within 2 days. */
export const counterKeys = (userId: string) =>
  ["writes", "links", "lookups", "mcp", "slack-install", "account-delete", "youtube-transcripts", "feedback", "feedback-issues"].map((name) => `${name}:${userId}`);

/** The workspaces where this user has the only Slack connection: deleting the account uninstalls Linklog from them. */
export async function lastSlackWorkspaces(db: D1Database, userId: string) {
  const { results } = await db
    .prepare("SELECT s.team_id,s.team_name FROM slack_connections s WHERE s.user_id=? AND NOT EXISTS (SELECT 1 FROM slack_connections o WHERE o.team_id=s.team_id AND o.user_id<>s.user_id) GROUP BY s.team_id ORDER BY s.team_name")
    .bind(userId)
    .all<{ team_id: string; team_name: string }>();
  return results;
}

/** A workspace that may still have the app. `error`: Slack's error name, `unreadable_token`, `not_configured` or `unexpected`. */
export type SlackLeft = { teamId: string; teamName: string; error: string };

/**
 * Step 1: disconnects each of the user's Slack connections like the Disconnect button, so a workspace's last one
 * uninstalls the app. Returns the workspaces where that failed, for whatever reason; their rows go with the account.
 * All at once, because each may take Slack's whole timeout.
 */
export async function uninstallSlack(db: D1Database, slack: SlackAccess | null, userId: string): Promise<SlackLeft[]> {
  if (!slack) return (await lastSlackWorkspaces(db, userId)).map((w) => ({ teamId: w.team_id, teamName: w.team_name, error: "not_configured" }));
  const { results } = await db
    .prepare("SELECT team_id,team_name,slack_user_id,installed_at FROM slack_connections WHERE user_id=? ORDER BY team_name")
    .bind(userId)
    .all<{ team_id: string; team_name: string; slack_user_id: string; installed_at: number }>();
  const left = await Promise.all(
    results.map(async (row): Promise<SlackLeft[]> => {
      const kept = (error: string) => [{ teamId: row.team_id, teamName: row.team_name, error }];
      try {
        const result = await disconnectSlack(db, slack, slack.secret, { teamId: row.team_id, slackUserId: row.slack_user_id, userId, installedAt: row.installed_at });
        return result.status === "failed" ? kept(result.error) : result.status === "unreadable" ? kept("unreadable_token") : [];
      } catch {
        return kept("unexpected");
      }
    }),
  );
  return left.flat();
}

/**
 * Step 2. browser_targets is the one foreign key without ON DELETE, so it goes first; the user row cascades to every
 * other table. Sign-in and reset links already emailed go too: a sign-in link would create the account again. So does a
 * trip to Google to connect it.
 */
export const deleteRows = (db: D1Database, user: { id: string; email: string }, now = Date.now()) =>
  db.batch([
    db.prepare("DELETE FROM browser_targets WHERE request_id IN (SELECT request_id FROM browser_requests WHERE user_id=?)").bind(user.id),
    // The value is the user id (password reset) or JSON with the address as it was typed (sign-in link) or the user id (connecting Google).
    db.prepare("DELETE FROM verification WHERE value=?1 OR CASE WHEN json_valid(value) THEN lower(json_extract(value,'$.email'))=?2 OR json_extract(value,'$.link.userId')=?1 END").bind(user.id, user.email.toLowerCase()),
    // Only for a user who exists. One restored by hand may still be listed: the mark is renewed, so its hour starts again.
    db.prepare('INSERT INTO account_deletions(user_id,deleted_at) SELECT id,? FROM "user" WHERE id=? ON CONFLICT(user_id) DO UPDATE SET deleted_at=excluded.deleted_at').bind(now, user.id),
    ...forgetPayments(db, user.id, now),
    db.prepare('DELETE FROM "user" WHERE id=?').bind(user.id),
  ]);

/** Step 3, first half. */
export async function deleteCounters(db: D1Database, userId: string) {
  const keys = counterKeys(userId);
  await db.prepare(`DELETE FROM app_rate_limits WHERE key IN (${keys.map(() => "?").join(",")})`).bind(...keys).run();
}

/** Step 3, second half. Lists from the start each time, so an object stored meanwhile is found too. */
export async function deleteObjects(bucket: R2Bucket, userId: string) {
  assertSafeId(userId);
  let page = await bucket.list({ prefix: r2Prefix(userId) });
  while (page.objects.length) {
    await bucket.delete(page.objects.map((o) => o.key));
    page = await bucket.list({ prefix: r2Prefix(userId) });
  }
}

async function sweep(env: Env, userId: string) {
  await deleteCounters(env.DB, userId);
  await deleteObjects(env.CONTENT, userId);
}

/** The Workflow instances running for the user: they would go on fetching and paying for deleted links. */
async function runningJobs(db: D1Database, userId: string) {
  const { results } = await db.prepare("SELECT j.id,b.kind FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE b.user_id=? AND j.status='running'").bind(userId).all<{ id: string; kind: string }>();
  return results.filter((j) => !runsInJevQueue(parseBatchKind(j.kind))).map((j) => j.id);
}
async function runningImports(db: D1Database, userId: string) {
  const { results } = await db.prepare("SELECT instance_id FROM slack_imports WHERE user_id=? AND status='running'").bind(userId).all<{ instance_id: string }>();
  return results.map((i) => i.instance_id);
}

/** Stops them, a few at a time. Best effort: one that goes on finds no rows, stores nothing in D1, and its files are swept. */
async function stopWork(env: Env, jobs: string[], imports: string[]) {
  const stops = [...jobs.map((id) => () => stopWorkflow(env, id)), ...imports.map((id) => async () => (await env.SLACK_IMPORT.get(id)).terminate())];
  let failed = 0;
  while (stops.length) failed += (await Promise.allSettled(stops.splice(0, 6).map((stop) => stop()))).filter((r) => r.status === "rejected").length;
  if (failed) console.log(JSON.stringify({ event: "account_delete_stop_failed", instances: failed }));
}

/**
 * Deletes the account of the signed-in user. It resolves once the rows are gone; `cleanup` stops the work in flight and
 * sweeps the files, for the caller to keep alive after answering. If `cleanup` is cut short the cron finishes it. If the
 * rows can't be deleted it throws and the account is whole, except for Slack connections already disconnected.
 */
export async function deleteOwnAccount(env: Env, secret: string, user: { id: string; email: string }) {
  assertSafeId(user.id);
  // Disconnecting a workspace deletes its imports, so they are read before; the jobs as late as possible, because Slack can take seconds.
  const imports = await runningImports(env.DB, user.id);
  const slack = slackConfig(env);
  const left = await uninstallSlack(env.DB, slack && { ...slack, secret }, user.id);
  const jobs = await runningJobs(env.DB, user.id);
  await deleteRows(env.DB, user);
  for (const { error } of left) console.warn(JSON.stringify({ event: "account_delete_slack_left", error }));
  const cleanup = async () => {
    // At the same time as the rest, so that neither waits for the other. Only a few, this account's among them: the cron
    // does the others, and reports a failure.
    const cancelled = finishCancellations(env, Date.now(), 3).catch(() => console.warn(JSON.stringify({ event: "account_delete_cancel_deferred" })));
    try {
      await stopWork(env, jobs, imports);
      // The rows took the slots of these jobs with them: other accounts' jobs may be waiting for one.
      if (jobs.length) await fillSlots(env);
      await sweep(env, user.id);
    } catch (error) {
      console.error(JSON.stringify({ event: "account_sweep_deferred", detail: errorDetail(error) }));
    }
    await cancelled;
  };
  return { slackNotRemoved: [...new Set(left.map((w) => w.teamName))], cleanup: cleanup() };
}

/** How long after a deletion its files are still swept: longer than a request, a Workflow step or a queue consumer can be storing one. */
export const SETTLE_MS = 60 * 60_000;

/**
 * The cron's part of step 3, for every account in `account_deletions`. An id stays there until a sweep SETTLE_MS after
 * the deletion works. One that fails doesn't stop the rest; the failure is thrown at the end, so it becomes an alert.
 */
export async function finishAccountDeletions(env: Env, now = Date.now()) {
  const { results } = await env.DB.prepare("SELECT user_id,deleted_at FROM account_deletions ORDER BY deleted_at").all<{ user_id: string; deleted_at: number }>();
  let failure: unknown;
  for (const { user_id, deleted_at } of results) {
    try {
      // Never the files of a user who exists: only a database restored by hand could hold both.
      if (await env.DB.prepare('SELECT 1 FROM "user" WHERE id=?').bind(user_id).first()) continue;
      await sweep(env, user_id);
      // Only the mark this sweep read: a deletion meanwhile renewed it, and needs its own hour.
      if (now - deleted_at >= SETTLE_MS) await env.DB.prepare("DELETE FROM account_deletions WHERE user_id=? AND deleted_at=?").bind(user_id, deleted_at).run();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}
