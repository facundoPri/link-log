import type { Alert, AlertFeed } from "../src/types";
import { sendNotices } from "./alert-notices";
import { errorType } from "./http/context";
import { contentMissing } from "./jobs";

/** A fault to record. Its labels name code (a route pattern, a task, an error's type), never a user's data. */
export type Signal = { kind: "request" | "background"; subject: string; error: unknown };

/** The shape every label must have. Anything else could carry a message or a URL, so it is not stored. */
const LABEL = /^[\w./:*? -]{1,80}$/;
const label = (value: string) => (LABEL.test(value) ? value : "unknown");

/** The feed's next cursor. D1 runs one write at a time, so numbers become visible in order and none is skipped. */
const NEXT_SEQ = "(SELECT coalesce(max(seq),0)+1 FROM alerts)";
/** Another occurrence of a known fault: it adds to the open alert, or reopens a resolved one as a new episode. */
const ON_REPEAT = `ON CONFLICT(id) DO UPDATE SET
  episode=episode+(status='resolved'),
  count=CASE status WHEN 'open' THEN count+1 ELSE 1 END,
  opened_at=CASE status WHEN 'open' THEN opened_at ELSE excluded.opened_at END,
  status='open',resolution=NULL,resolved_at=NULL,job_id=excluded.job_id,last_seen_at=excluded.last_seen_at,seq=${NEXT_SEQ}`;

/**
 * Records a fault. It never throws: a fault that can't be recorded (D1 itself is down) must not change the answer
 * being given, and stays in Workers Logs.
 */
export async function reportError(env: Env, { kind, subject, error }: Signal) {
  const [what, cause] = [label(subject), label(errorType(error))];
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO alerts(id,kind,subject,cause,status,first_seen_at,opened_at,last_seen_at,seq) VALUES(?,?,?,?,'open',?,?,?,${NEXT_SEQ}) ${ON_REPEAT}`,
    ).bind(`${kind}:${what}:${cause}`, kind, what, cause, now, now, now).run();
    await sendNotices(env);
  } catch (failure) {
    console.error(JSON.stringify({ event: "alert_record_failed", kind, errorType: errorType(failure) }));
  }
}

/**
 * The failure reasons that are ours or a provider's to fix. A site that blocks, is down or has no such page, a login
 * wall, a cancel and content too long are normal results of a link, so they never open an alert.
 */
const OUR_REASONS = [
  "service_unavailable", "unknown", "interrupted", "storage_busy", "before_call", "not_configured", "account", "provider_error", "no_answer", "network", "invalid_response",
];

/**
 * The statement that records a job's failure, for the transaction that settles it: both commit or neither does, and a
 * repeated settlement (another `completedAt`, or none) records nothing. Everything it stores is read from the job's row.
 * A job whose link or content was gone before it ran is a normal result too.
 */
export const jobFailureAlert = (db: D1Database, jobId: string, completedAt: string) =>
  db.prepare(
    `INSERT INTO alerts(id,kind,subject,cause,status,job_id,first_seen_at,opened_at,last_seen_at,seq)
     SELECT 'job:'||subject||':'||cause,'job',subject,cause,'open',?1,?2,?2,?2,${NEXT_SEQ} FROM (
       SELECT b.kind||coalesce('/'||j.adapter,'') subject,CASE j.step WHEN 'Interrupted' THEN 'interrupted' ELSE coalesce(j.reason,'unknown') END cause
       FROM jobs j JOIN batches b ON b.id=j.batch_id
       WHERE j.id=?1 AND j.status='failed' AND j.completed_at=?2 AND j.step<>'Cancelled' AND coalesce(j.error,'')<>?3 AND instr(coalesce(j.error,''),'no longer exists')=0
     ) WHERE cause IN (${OUR_REASONS.map((r) => `'${r}'`).join(",")}) ${ON_REPEAT}`,
  ).bind(jobId, completedAt, contentMissing);

/** A job alert recovers once this long passes without another failure and the same kind of job has succeeded since. */
const QUIET_MS = 60 * 60_000;
/** Work is stalled when a job has waited or run for this long and no job has finished for `STALL_IDLE_MS`. */
const STALL_AGE_MS = 20 * 60_000;
const STALL_IDLE_MS = 10 * 60_000;
const STALLED = "stalled:jobs:no_progress";

/**
 * The cron's check: closes what recovered and watches for work that stopped without any error. Request and background
 * alerts stay open until an admin closes them, since nothing proves they are fixed.
 */
async function checkAlerts(env: Env) {
  const now = Date.now();
  const at = (ago = 0) => new Date(now - ago).toISOString();
  const recover = (where: string, ...params: string[]) =>
    env.DB.prepare(
      // One alert at a time: `seq` is unique and one statement would give them all the same.
      `UPDATE alerts SET status='resolved',resolution='recovered',resolved_at=?,seq=${NEXT_SEQ} WHERE id=(SELECT a.id FROM alerts a WHERE a.status='open' AND ${where} LIMIT 1)`,
    ).bind(at(), ...params).run();
  const worked = `a.kind='job' AND a.last_seen_at<? AND EXISTS (
    SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status='done' AND j.completed_at>a.last_seen_at AND instr(a.subject||'/',b.kind||'/')=1)`;
  while ((await recover(worked, at(QUIET_MS))).meta.changes);

  // Batches without an owner never run (see recover() in worker/jobs.ts), so they are not waiting for anything.
  const stuck = await env.DB.prepare(
    `SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status IN ('queued','running') AND j.created_at<? AND b.user_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM jobs d WHERE d.completed_at>? AND d.step<>'Cancelled') ORDER BY j.created_at LIMIT 1`,
  ).bind(at(STALL_AGE_MS), at(STALL_IDLE_MS)).first<{ id: string }>();
  if (!stuck) return void (await recover("a.id=?", STALLED));
  await env.DB.prepare(
    `INSERT INTO alerts(id,kind,subject,cause,status,job_id,first_seen_at,opened_at,last_seen_at,seq)
     SELECT ?1,'stalled','jobs','no_progress','open',?2,?3,?3,?3,${NEXT_SEQ} WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE id=?1 AND status='open') ${ON_REPEAT}`,
  ).bind(STALLED, stuck.id, at()).run();
}

/** The cron's pass over the alerts: their state first, then the notices, with the ones that failed before. */
export async function watchAlerts(env: Env) {
  await checkAlerts(env);
  await sendNotices(env, { retry: true });
}

const COLUMNS =
  "id,kind,subject,cause,status,resolution,episode,count,job_id jobId,first_seen_at firstSeenAt,opened_at openedAt,last_seen_at lastSeenAt,resolved_at resolvedAt,seq";
const FEED_LIMIT = 200;

/** The alerts as they are now: open ones first, then the latest seen. */
export async function readFeed(db: D1Database): Promise<AlertFeed> {
  const { results } = await db.prepare(`SELECT ${COLUMNS} FROM alerts ORDER BY status='open' DESC,last_seen_at DESC LIMIT ${FEED_LIMIT}`).all<Alert>();
  return { alerts: results, cursor: Math.max(0, ...results.map((a) => a.seq)) };
}

/** Closes an open alert's current episode for an admin. Null when that episode is not the open one any more. */
export const resolveAlert = (db: D1Database, id: string, episode: number) =>
  db.prepare(`UPDATE alerts SET status='resolved',resolution='admin',resolved_at=?,seq=${NEXT_SEQ} WHERE id=? AND episode=? AND status='open' RETURNING ${COLUMNS}`)
    .bind(new Date().toISOString(), id, episode).first<Alert>();

const POLL_MS = 1_000;
/** Under the 10 s after which an idle connection may be dropped on the way. */
const HEARTBEAT_POLLS = 5;
/** Each stream is short, so a session that ended or an admin taken off the list stops receiving within this time. */
const STREAM_MS = 40_000;
const RECONNECT_MS = 500;

/**
 * Server-sent events with every alert that changes after `after`, each with its `seq` as the event id. The browser
 * reconnects by itself with the last id it got, so nothing is lost or sent twice across the gap; an alert that changed
 * several times in between arrives once, as it is now. It looks at D1 once a second, which needs no service beyond the
 * Worker's own.
 */
export function alertStream(db: D1Database, after: number) {
  const encoder = new TextEncoder();
  const ends = Date.now() + STREAM_MS;
  let cursor = after;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(encoder.encode(`retry: ${RECONNECT_MS}\n\n`)),
    async pull(controller) {
      for (let poll = 1; !cancelled; poll++) {
        if (Date.now() >= ends) return controller.close();
        const { results } = await db.prepare(`SELECT ${COLUMNS} FROM alerts WHERE seq>? ORDER BY seq LIMIT 50`).bind(cursor).all<Alert>();
        if (cancelled) return;
        if (results.length) {
          cursor = results.at(-1)!.seq;
          return controller.enqueue(encoder.encode(results.map((a) => `id: ${a.seq}\nevent: alert\ndata: ${JSON.stringify(a)}\n\n`).join("")));
        }
        if (poll % HEARTBEAT_POLLS === 0) return controller.enqueue(encoder.encode(":\n\n"));
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    },
    cancel: () => void (cancelled = true),
  });
}
