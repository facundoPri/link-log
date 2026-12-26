import { dispatchChunks, dispatchSelection, saveAutoTagSelection } from "./auto-tag-selection";
import type { JobConfig } from "./handlers";
import { BATCH_KINDS, parseBatchKind, runsInJevQueue, sendJobs, type BatchKind } from "./job-routing";
import { ABANDONED_MS, takeOver } from "./jev-queue";
import { sendNotices } from "./alert-notices";
import { jobFailureAlert, reportError } from "./alerts";
import { errorDetail } from "./error-detail";
import { badRequest } from "./http/context";
import { batchesTouching, capabilities, parseLensDefinition } from "./store";
import { jevUnavailable } from "../src/attention";
import { restoredContentStateSql } from "./content-state";
import type { Lens, Tag } from "../src/types";
import { JEV_FAILURE_MESSAGES, type JevReason } from "../src/failures";
import { assertRoom, assertTagsToRun, METER_OF, overLimit, quotaKey, quotaOf, refusal } from "./quotas";
import { fillSlots, leaveSlots, NOT_STARTED, wakeJobs, idsOf } from "./slots";
import { INTERRUPTED_USAGE } from "./usage";
export type JobRow = {
  id: string;
  batch_id: string;
  /** A job targets either a saved link or a browser capture, never both. */
  link_id: string | null;
  target_id?: string | null;
  status: string;
};
export type Config = JobConfig;
export const contentMissing = "Content missing. Extract it first.";
// A link runs one job at a time. A job enqueued while another is queued, running or waiting on the same link
// waits in D1 (never in the Queue) and starts when the jobs before it settle, oldest first.
const busy = "status IN ('queued','running','waiting')";
/**
 * How long the cron keeps sending a job that never starts, or a Jev job whose answer can't be saved, before it ends
 * as a failure (ADR 0012). A day, so a daily quota or a long outage passes first.
 */
export const GIVE_UP_MS = 24 * 60 * 60_000;
const NEVER_STARTED = `This could not start for ${GIVE_UP_MS / 3_600_000} hours. Try again.`;
/** Jobs given up in one cron run, which bounds its D1 queries. The next run takes the rest. */
const GIVE_UP_PER_RUN = 50;
/** A link is busy while it has a queued, running or waiting job; one-off link edits wait for it to be idle. */
export const linkIdle = "NOT EXISTS (SELECT 1 FROM jobs WHERE link_id=? AND status IN ('queued','running','waiting'))";
/** Jev refused because none of the links in the request has content or an extraction on the way. */
export class NothingToRun extends Error {
  constructor(message: string, readonly skipped: string[]) {
    super(message);
  }
}
/**
 * Cancels the Jev jobs waiting on links whose extraction was just cancelled: they depended on it.
 * `cancelled` selects those extract jobs (alias e). Must run, in the same transaction, after they are
 * marked Cancelled and before promoteWaiting, so no dependent ever starts. Per-link cancel (FAC-55) reuses it.
 */
export const cancelDependents = (db: D1Database, cancelled: string, params: unknown[], now: string) =>
  db.prepare(
    `UPDATE jobs SET status='failed',step='Cancelled',error='Cancelled: its extraction was cancelled',completed_at=? WHERE status='waiting' AND batch_id IN (SELECT id FROM batches WHERE kind IN ('autotag','lens','query')) AND link_id IN (SELECT e.link_id FROM jobs e JOIN batches eb ON eb.id=e.batch_id WHERE eb.kind='extract' AND e.status='failed' AND e.step='Cancelled' AND ${cancelled})`,
  ).bind(now, ...params);
const ahead = (j: string) =>
  `NOT EXISTS (SELECT 1 FROM jobs a WHERE a.link_id=${j}.link_id AND (a.status IN ('queued','running') OR (a.status='waiting' AND (a.created_at<${j}.created_at OR (a.created_at=${j}.created_at AND a.rowid<${j}.rowid)))))`;
/** Moves the next waiting job of each idle link (or of one link) to queued. Safe to repeat. `guard` adds a condition. */
export const promoteWaiting = (db: D1Database, linkId?: string, guard?: { sql: string; params: unknown[] }) =>
  db.prepare(`UPDATE jobs SET status='queued' WHERE status='waiting' AND link_id IS NOT NULL${linkId ? " AND link_id=?" : ""} AND ${ahead("jobs")}${guard ? ` AND ${guard.sql}` : ""}`)
    .bind(...(linkId ? [linkId] : []), ...(guard?.params ?? []));
/**
 * Jev refused the account for this job: the rest of its batch would fail the same way, so its queued and waiting
 * jobs stop without calling. The statements apply only once this job settled with that reason, in the same
 * transaction. Returns the stopped jobs' links, whose next waiting jobs start after it.
 */
export async function accountStop({ db, job, now, httpStatus }: { db: D1Database; job: { id: string; batch_id: string }; now: string; httpStatus: number | null }) {
  const links = (await db.prepare("SELECT link_id FROM jobs WHERE batch_id=? AND id<>? AND status IN ('queued','waiting')")
    .bind(job.batch_id, job.id).all<{ link_id: string | null }>()).results.map((r) => r.link_id);
  console.log(JSON.stringify({ event: "jev_batch_stopped", batch_id: job.batch_id, job_id: job.id, http_status: httpStatus, stopped: links.length }));
  return {
    links,
    statements: [
      db.prepare(
        `UPDATE jobs SET status='failed',step='Stopped',error=?,reason='account_stopped',completed_at=? WHERE batch_id=? AND id<>? AND status IN ('queued','waiting') AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='failed' AND reason='account')`,
      ).bind(JEV_FAILURE_MESSAGES.account_stopped, now, job.batch_id, job.id, job.id),
      // Jobs of other batches waiting behind a stopped one start now.
      promoteWaiting(db),
    ],
  };
}
/** Sends the queued jobs of these links. A lost send is resent by recover(), and dispatch ignores repeats. */
export async function startNext(env: Env, linkIds: (string | null)[]) {
  const ids = [...new Set(linkIds.filter((id): id is string => !!id))];
  if (!ids.length) return;
  const rows = await env.DB.prepare(`SELECT j.id,b.kind FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status='queued' AND j.link_id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids)).all<{ id: string; kind: string }>();
  if (!rows.results.length) return;
  await dispatchChunks(env, rows.results.map((r) => ({ id: r.id, kind: parseBatchKind(r.kind) })));
}
/** The job finished (done, failed or cancelled) before the cancel could stop it. */
export class JobFinished extends Error {}
// Stops a running job's workflow. An instance that already ended (or never existed) has nothing to stop;
// anything else unknown keeps the job running rather than cancelling it under a live workflow.
export async function stopWorkflow(env: Env, id: string) {
  try {
    await (await env.PROCESS_LINK.get(id)).terminate();
  } catch (error) {
    const status = await env.PROCESS_LINK.get(id).then((i) => i.status()).catch((e: unknown) => (/not.?found/i.test(String(e)) ? null : undefined));
    console.log(JSON.stringify({ event: "job_terminate_failed", job_id: id, instance: status === undefined ? "unknown" : status?.status ?? "missing", detail: errorDetail(error) }));
    if (status === undefined || (status && !["complete", "errored", "terminated"].includes(status.status)))
      throw badRequest("Could not stop this job. Try again.");
  }
}
/** Drop only this selection's unstarted extractions. Another action may still need one. */
export function cancelPrerequisites(db: D1Database, userId: string, parent: string, prerequisite: string, now: string, jobId?: string) {
  return db.prepare(`UPDATE jobs SET status='failed',step='Cancelled',error='Cancelled',attempt_started_at=NULL,completed_at=?1
    WHERE batch_id=?2 AND (status='queued' OR ${NOT_STARTED})
      AND EXISTS (SELECT 1 FROM batches WHERE id=?2 AND user_id=?3 AND kind='extract' AND json_extract(config,'$.autoTagParent')=?4)
      AND link_id IN (SELECT link_id FROM jobs WHERE batch_id=?4 AND step='Cancelled' AND completed_at=?1 AND (?5 IS NULL OR id=?5))
      AND NOT EXISTS (SELECT 1 FROM jobs other WHERE other.link_id=jobs.link_id AND other.status='waiting')`)
    .bind(now, prerequisite, userId, parent, jobId ?? null);
}

/**
 * Cancels one job (FAC-55). A queued or waiting job is dropped; a running Workflow job has its workflow terminated first.
 * Either way it ends as Cancelled, as if it had never been requested: what already ran is kept, a queued
 * extraction's link goes back to how it was, the slot is released, Needs attention is never touched, and the
 * link's next waiting job starts. Cancelling an extraction also cancels the Jev jobs waiting for it.
 * Every write is guarded by the status read here, so a job settling at the same time either finishes first
 * (JobFinished) or finds itself cancelled and leaves it alone.
 */
export async function cancelJob(env: Env, userId: string, id: string) {
  for (let round = 0; round < 3; round++) {
    const job = await env.DB.prepare("SELECT j.id,j.batch_id,j.link_id,j.status,b.kind,json_extract(b.config,'$.prerequisite') prerequisite FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.id=? AND b.user_id=?")
      .bind(id, userId).first<JobRow & { kind: string; prerequisite: string | null }>();
    if (!job) return null;
    const kind = parseBatchKind(job.kind);
    if (job.status === "done" || job.status === "failed") throw new JobFinished("This job already finished.");
    // A Jev queue job has no Workflow to stop: the cancel alone fences its writes, and a call already sent
    // finishes (billed) with its answer discarded. A Jev job still in a Workflow from before the queue is
    // fenced the same way, since every one of its writes and its call claim require it running.
    if (job.status === "running" && !runsInJevQueue(kind)) await stopWorkflow(env, id);
    const now = new Date().toISOString();
    const won = "EXISTS (SELECT 1 FROM jobs WHERE id=? AND step='Cancelled' AND completed_at=?)";
    const extract = kind === "extract" && !!job.link_id;
    const prerequisite = kind === "autotag" && job.status === "waiting" && job.link_id ? job.prerequisite : null;
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE jobs SET status='failed',step='Cancelled',error=CASE WHEN jev_call IS NOT NULL THEN ? ELSE 'Cancelled' END,reason=NULL,attempt_started_at=NULL,completed_at=? WHERE id=? AND status IN (${job.status === "running" ? "'running'" : "'queued','waiting'"})`,
      ).bind(JEV_FAILURE_MESSAGES.cancelled_sent, now, id),
      ...(extract ? [cancelDependents(env.DB, "e.id=? AND e.completed_at=?", [id, now], now)] : []),
      ...(prerequisite ? [cancelPrerequisites(env.DB, userId, job.batch_id, prerequisite, now, id)] : []),
      // A provider call cut short may still be billed; its usage row is priced like recover() does.
      env.DB.prepare(`UPDATE usage_events SET ${INTERRUPTED_USAGE} WHERE job_id=? AND status='started' AND ${won}`).bind(id, id, now),
      ...leaveSlots(env.DB, prerequisite
        ? "job_id IN (SELECT id FROM jobs WHERE batch_id=? AND link_id=? AND step='Cancelled' AND completed_at=?)"
        : `job_id=? AND ${won}`, prerequisite ? [prerequisite, job.link_id, now] : [id, id, now]),
      ...(extract || prerequisite
        ? [env.DB.prepare(
            `UPDATE links SET content_state=${restoredContentStateSql} WHERE id=? AND content_state='queued' AND ${won} AND NOT EXISTS (SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.link_id=links.id AND j.status IN ('queued','running','waiting') AND b.kind='extract')`,
          ).bind(job.link_id, id, now)]
        : []),
      ...(job.link_id ? [promoteWaiting(env.DB, job.link_id)] : []),
    ]);
    // The job moved on meanwhile (queued to running, or settled): look again.
    if (!results[0]!.meta.changes) continue;
    const dependents = extract ? results[1]!.meta.changes : 0;
    console.log(JSON.stringify({ event: "job_cancelled", job_id: id, batch_id: job.batch_id, kind: job.kind, from: job.status, dependents }));
    if (prerequisite && results[1]!.meta.changes) {
      await fillSlots(env);
      await wakeJobs(env, idsOf(results[4]!));
    }
    if (job.status === "running" && !runsInJevQueue(kind)) await fillSlots(env);
    if (job.link_id && results.at(-1)!.meta.changes) await startNext(env, [job.link_id]);
    // Its link and the batches the cancel moved, for the answer that reports them (see libraryReply).
    return { from: job.status, dependents, linkId: job.link_id, batches: [...new Set([job.batch_id, ...(job.link_id ? await batchesTouching(env.DB, [job.link_id], now) : [])])] };
  }
  throw badRequest("The job changed meanwhile. Try again.");
}
/** Whether an extraction of the link is on its way, so a Jev job on it can wait for its content. */
const extracting = `EXISTS (SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.link_id=links.id AND j.${busy} AND b.kind='extract')`;
/**
 * The page sends a large selection as several batches. This refuses the whole of it before the first one starts when the
 * plan has no room for every link that would run.
 */
export async function assertSelectionFits(env: Env, userId: string, kind: "autotag" | "lens", selection: unknown) {
  const quota = await quotaOf(env, userId);
  if (!quota) return;
  if (!Array.isArray(selection) || selection.some((id) => typeof id !== "string")) throw badRequest("Invalid selection.");
  const needed = await env.DB.prepare(`SELECT count(*) n FROM links WHERE user_id=? AND id IN (SELECT value FROM json_each(?)) AND (content_key IS NOT NULL OR ${extracting})`)
    .bind(userId, JSON.stringify(selection)).first<number>("n");
  await assertRoom(env, quota, METER_OF[kind]!, needed!);
}
export async function enqueue(
  env: Env,
  userId: string,
  ids: string[],
  kind: Extract<BatchKind, "extract" | "preview" | "autotag" | "lens">,
  lensId?: string,
  extract: Pick<Config, "track" | "step"> = {},
  retryOf?: string,
  selection?: { extractFirst: boolean | Set<string>; waitUntil: (work: Promise<void>) => void },
) {
  const jev = kind === "autotag" || kind === "lens";
  ids = [...new Set(ids)];
  // The selection path writes one set in D1 and dispatches separately. Legacy calls still send one chunk.
  if (selection && kind === "autotag") {
    if (!ids.length || ids.length > 50_000) throw badRequest("Select between 1 and 50,000 links.");
  } else if (!ids.length || ids.length > 100) throw badRequest("Select between 1 and 100 links per batch.");
  const unavailable = !jev ? null : jevUnavailable(capabilities(env));
  if (unavailable) {
    console.error(JSON.stringify({ event: "jev_not_configured", kind, provider: capabilities(env).provider, links: ids.length }));
    throw badRequest(unavailable);
  }

  const links = await env.DB.prepare(
    `SELECT id,content_key,${extracting} extracting,EXISTS (SELECT 1 FROM jobs j WHERE j.link_id=links.id AND j.${busy}) busy FROM links WHERE user_id=? AND id IN (SELECT value FROM json_each(?))`,
  )
    .bind(userId, JSON.stringify(ids))
    .all<{ id: string; content_key: string | null; extracting: number; busy: number }>();
  if (links.results.length !== ids.length)
    throw badRequest("One of the links no longer exists.");
  // Jev runs on links with content or with an extraction on the way; it never starts an extraction itself.
  const missing = jev ? links.results.filter((l) => !l.content_key && !l.extracting) : [];
  const targets: string[] = [], skipped: string[] = [];
  const consent = selection?.extractFirst;
  for (const link of missing) {
    if (!link.busy && (consent === true || (consent && consent.has(link.id)))) targets.push(link.id);
    else skipped.push(link.id);
  }
  if (skipped.length === ids.length)
    throw new NothingToRun(ids.length === 1 ? "This link has no content yet. Extract it first." : "None of the selected links have content yet. Extract them first.", skipped);
  if (!jev && links.results.some((l) => l.busy))
    throw badRequest("Some selected links are still processing.");
  const excluded = new Set(skipped);
  ids = ids.filter((id) => !excluded.has(id));
  const meter = METER_OF[kind], quota = meter ? await quotaOf(env, userId) : null;
  let config: Config = {};
  if (kind === "autotag") {
    const tags = await env.DB.prepare(
      "SELECT id,name,description,threshold,version FROM tags WHERE user_id=? ORDER BY name",
    ).bind(userId).all<Tag>();
    if (!tags.results.length) throw badRequest("Create at least one tag.");
    if (quota) assertTagsToRun(quota, tags.results.length);
    if (selection) {
      const { id, prerequisite } = await saveAutoTagSelection(env, userId, ids, tags.results, quota, targets, retryOf);
      selection.waitUntil(dispatchSelection(env, id, prerequisite));
      return { id, skipped };
    }
    config = { tags: tags.results };
  }
  if (kind === "lens") {
    const row = await env.DB.prepare("SELECT id,name,type,question,options,threshold,version,created_at,scope FROM lenses WHERE id=? AND user_id=?")
      .bind(lensId ?? "", userId)
      .first<Record<string, unknown>>();
    if (!row) throw badRequest("The lens no longer exists.");
    if (row.scope === "browser")
      throw badRequest("Browser lenses evaluate open tabs, not saved links.");
    const lens = {
      ...(row as unknown as Lens),
      ...parseLensDefinition(
        row.type as Lens["type"],
        String(row.options),
      ),
    };
    config = { lens };
  }
  if (kind === "extract") config = { ...(extract.track && { track: extract.track }), ...(extract.step && { step: extract.step }) };
  const id = crypto.randomUUID(),
    now = new Date().toISOString();
  // A retry skips links that a later run of the same kind (and lens) already recovered or is still running,
  // checked in each insert, so a repeated or double-clicked Retry never pays for the same link twice.
  const redone = retryOf
    ? " AND NOT EXISTS (SELECT 1 FROM batches ob, jobs r JOIN batches rb ON rb.id=r.batch_id WHERE ob.id=? AND r.link_id=? AND rb.kind=ob.kind AND rb.rowid>ob.rowid AND r.status IN ('queued','running','waiting','done') AND json_extract(rb.config,'$.lens.id') IS json_extract(ob.config,'$.lens.id'))"
    : "";
  try {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,?,?,?)",
    ).bind(id, userId, kind, JSON.stringify(config), now),
    // Decided inside the transaction, so a concurrent enqueue can't put two active jobs on one link.
    ...ids.map((link_id) =>
      env.DB.prepare(
        `INSERT INTO jobs(id,batch_id,link_id,status,created_at,quota_key) SELECT ?,?,?,CASE WHEN ${jev ? '1' : '0'} AND EXISTS (SELECT 1 FROM jobs WHERE link_id=? AND ${busy}) THEN 'waiting' ELSE 'queued' END,?,? WHERE 1${redone}`,
      ).bind(crypto.randomUUID(), id, link_id, link_id, now, quotaKey(quota, meter), ...(retryOf ? [retryOf, link_id] : [])),
    ),
    ...(kind === "extract"
      ? ids.map((link) =>
          env.DB.prepare(
            // The last error and reason stay until the new attempt settles, so a cancel can restore them.
            "UPDATE links SET content_state='queued' WHERE id=? AND user_id=? AND EXISTS (SELECT 1 FROM jobs WHERE batch_id=? AND link_id=links.id)",
          ).bind(link, userId, id),
        )
      : []),
    ...(quota && meter ? [overLimit(env.DB, quota, meter, id)] : []),
  ]);
  } catch (error) {
    if (!jev && await env.DB.prepare("SELECT 1 FROM jobs WHERE link_id IN (SELECT value FROM json_each(?)) AND status IN ('queued','running','waiting') LIMIT 1").bind(JSON.stringify(ids)).first()) throw badRequest("Some selected links are still processing.");
    throw await refusal(env, error, quota, meter, ids.length);
  }
  if (retryOf && !(await env.DB.prepare("SELECT 1 FROM jobs WHERE batch_id=?").bind(id).first())) {
    await env.DB.prepare("DELETE FROM batches WHERE id=? AND NOT EXISTS (SELECT 1 FROM jobs WHERE batch_id=?)").bind(id, id).run();
    throw badRequest("These links were already retried.");
  }
  // D1 is the durable outbox. If dispatch fails, scheduled recovery resends these IDs.
  const queued = await env.DB.prepare("SELECT id FROM jobs WHERE batch_id=? AND status='queued'").bind(id).all<{ id: string }>();
  try {
    if (queued.results.length) await sendJobs(env, queued.results.map(({ id }) => ({ id, kind })));
  } catch {
    console.error("Queue dispatch deferred to outbox recovery");
  }
  return { id, skipped };
}
/**
 * Settles as Interrupted a job that nothing is running, and says whether this call did it. Every write is guarded by
 * that: a job cancelled or settled meanwhile is left alone, and so is whatever runs on its link now. It is not a final
 * failure of the link, which goes back to how it was, like a cancelled job's, unless another extraction owns its
 * queued state. The link's next waiting job is promoted, not sent.
 */
async function interrupt(env: Env, job: { id: string; link_id: string | null }, { from, message, reason }: { from: ("queued" | "running")[]; message: string; reason?: JevReason }) {
  const now = new Date().toISOString();
  const won = "EXISTS (SELECT 1 FROM jobs WHERE id=? AND step='Interrupted' AND completed_at=?)";
  const alert = jobFailureAlert(env.DB, { id: job.id, from, reason: reason ?? "interrupted", message, now });
  const results = await env.DB.batch([
    ...alert,
    env.DB.prepare(
      `UPDATE jobs SET status='failed',step='Interrupted',error=?,reason=coalesce(?,reason),completed_at=? WHERE id=? AND status IN (${from.map((s) => `'${s}'`).join(",")})`,
    ).bind(message, reason ?? null, now, job.id),
    env.DB.prepare(
      `UPDATE links SET content_state=${restoredContentStateSql},content_error=CASE WHEN content_key IS NULL THEN content_error ELSE ? END WHERE id=? AND content_state='queued' AND ${won} AND NOT EXISTS (SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.link_id=links.id AND j.${busy} AND b.kind='extract')`,
    ).bind(message, job.link_id, job.id, now),
    ...leaveSlots(env.DB, `job_id=? AND ${won}`, [job.id, job.id, now]),
    ...(job.link_id ? [promoteWaiting(env.DB, job.link_id, { sql: won, params: [job.id, now] })] : []),
  ]);
  return results[alert.length]!.meta.changes > 0;
}
/**
 * Ends the jobs that recovery has been sending for GIVE_UP_MS without result: queued ones that never start, and Jev
 * ones whose runner is gone and whose answer can't be saved. It needs only D1, so it works with the queues down.
 * The day counts from the job's turn: it was created, or the job ahead of it on its link ended. It starts over when a
 * Jev call is sent, so an answer already paid for gets a whole day to be saved, and for a queued job when it last
 * started. It never does for a running one's `started_at`, which every delivery that takes the job over moves.
 * A job running in a Workflow is left to dispatch, which asks the Workflow.
 */
async function giveUp(env: Env, now: number) {
  const { results } = await env.DB.prepare(
    `SELECT j.id,j.link_id,j.status,j.started_at,j.jev_call,b.kind FROM jobs j JOIN batches b ON b.id=j.batch_id
     WHERE b.user_id IS NOT NULL AND j.created_at<?1
       AND ((j.status='queued' AND coalesce(j.started_at,0)<?2) OR (j.status='running' AND j.started_at<?3
         AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.id=j.jev_call AND u.created_at>=?1)))
       AND NOT EXISTS (SELECT 1 FROM jobs a WHERE a.link_id=j.link_id AND a.completed_at>=?1 AND (a.created_at<j.created_at OR (a.created_at=j.created_at AND a.rowid<j.rowid)))
     ORDER BY j.created_at LIMIT ${GIVE_UP_PER_RUN}`,
  ).bind(new Date(now - GIVE_UP_MS).toISOString(), now - GIVE_UP_MS, now - ABANDONED_MS)
    .all<{ id: string; link_id: string | null; status: "queued" | "running"; started_at: number | null; jev_call: string | null; kind: string }>();
  for (const job of results) {
    try {
      // The same claim a delivery makes, so a job is never given up under one that has just taken it over.
      if (job.status === "running" && !(await takeOver(env.DB, job, now))) continue;
      const jev = BATCH_KINDS.some((kind) => kind === job.kind && runsInJevQueue(kind));
      const given = await interrupt(env, job, {
        from: [job.status],
        ...(job.jev_call
          ? { reason: "interrupted", message: JEV_FAILURE_MESSAGES.interrupted }
          : { reason: jev ? "before_call" : undefined, message: NEVER_STARTED }),
      });
      if (given) console.error(JSON.stringify({ event: "job_given_up", job_id: job.id, kind: job.kind.slice(0, 100), from: job.status }));
    } catch (error) {
      await reportError(env, { kind: "background", subject: "cron/give-up", error });
    }
  }
}
export async function recover(env: Env) {
  const now = Date.now();
  // Housekeeping for app counters and expired auth verification rows. Better Auth prunes its own
  // rateLimit rows only when some key's window rolls over; rows idle for a day (windows are at
  // most 60 s; lastRequest is epoch milliseconds) are dead and go here too.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM app_rate_limits WHERE window_start<?").bind(Math.floor(now / 1000) - 2 * 86400),
    env.DB.prepare('DELETE FROM "rateLimit" WHERE "lastRequest"<?').bind(now - 86400_000),
    env.DB.prepare('DELETE FROM "verification" WHERE "expiresAt"<?').bind(new Date(now).toISOString()),
    env.DB.prepare('DELETE FROM "session" WHERE "expiresAt"<?').bind(new Date(now).toISOString()),
  ]);
  await giveUp(env, now);
  await env.DB.prepare(`UPDATE usage_events SET ${INTERRUPTED_USAGE} WHERE status='started' AND job_id IN (SELECT id FROM jobs WHERE status IN ('done','failed'))`).run();
  // A waiting job whose predecessor settled without promoting it (a crash in between) starts here.
  await promoteWaiting(env.DB).run();
  const rows = await env.DB.prepare(
    // Unassigned legacy batches stay untouched until adjudicated; they have no owner to run as.
    // A running job the consumer never started (no started_at) belongs to a Workflow.
    // Known kinds come first, so jobs of a kind this code does not know can't fill the window and starve the rest.
    // Then each kind and status takes turns, so a hundred long extractions can't keep a lost job from being sent.
    `SELECT j.id,b.kind,j.status='running' AND j.started_at IS NULL AS in_workflow FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE b.user_id IS NOT NULL AND j.status IN ('queued','running') ORDER BY b.kind NOT IN (${BATCH_KINDS.map(() => "?").join(",")}),row_number() OVER (PARTITION BY b.kind,j.status ORDER BY j.created_at),j.created_at LIMIT 100`,
  ).bind(...BATCH_KINDS).all<{ id: string; kind: string; in_workflow: number }>();
  // A row with a kind this code does not know is skipped and logged, so it never blocks recovering the rest.
  const jobs = rows.results.flatMap((r) => {
    try {
      return [{ id: r.id, kind: parseBatchKind(r.kind), inWorkflow: !!r.in_workflow }];
    } catch {
      console.error(JSON.stringify({ event: "recover_unknown_kind", job_id: r.id, kind: String(r.kind).slice(0, 100) }));
      return [];
    }
  });
  if (jobs.length) await sendJobs(env, jobs);
}
export async function dispatch(batch: MessageBatch<{ id: string }>, env: Env) {
  for (const m of batch.messages) {
    try {
      const job = await env.DB.prepare("SELECT * FROM jobs WHERE id=?")
        .bind(m.body.id)
        .first<JobRow>();
      // A waiting job is started by promotion, never by a stray message.
      if (!job || ["done", "failed", "waiting"].includes(job.status)) {
        m.ack();
        continue;
      }
      try {
        await env.PROCESS_LINK.create({ id: job.id, params: { id: job.id } });
      } catch (error) {
        // A redelivery must never create a second workflow or repeat its paid steps.
        const instance = await env.PROCESS_LINK.get(job.id);
        const status = await instance.status();
        if (!status) throw error;
        if (["errored", "terminated", "complete"].includes(status.status)) {
          const message = job.target_id ? "The evaluation was interrupted. Retry it explicitly." : "Extraction was interrupted. Try again.";
          if (await interrupt(env, job, { from: ["queued", "running"], message })) {
            await fillSlots(env);
            await startNext(env, [job.link_id]);
          }
          await sendNotices(env);
        }
      }
      m.ack();
    } catch (error) {
      await reportError(env, { kind: "background", subject: "queue/dispatch", error });
      m.retry({ delaySeconds: 15 });
    }
  }
}
