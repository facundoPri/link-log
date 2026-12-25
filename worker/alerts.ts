import { STALL_AGE_MIN, STALL_IDLE_MIN } from "../src/alerts";
import type { Alert, AlertFeed } from "../src/types";
import { sendNotices } from "./alert-notices";
import { errorType, HttpError } from "./http/context";
import { contentMissing } from "./jobs";

/** A fault to record. `subject` names code (a route's pattern, a task), never a request's own path or a user's data. */
export type Signal = { kind: "request" | "background"; subject: string; error: unknown };

/**
 * Our own code (`slack-unavailable`) or the error's type (`TypeError`, `Error D1_ERROR`). Any other name could carry
 * text of someone's, so it is not stored.
 */
const causeOf = (error: unknown) =>
  (error instanceof HttpError && error.code) || /^\w{0,40}(Error|Exception)( D1_[A-Z_]{1,30})?$/.exec(errorType(error))?.[0] || "unknown";

/** The feed's next cursor. D1 runs one write at a time, so numbers become visible in order and none is skipped. */
const NEXT_SEQ = "(SELECT coalesce(max(seq),0)+1 FROM alerts)";
/** Another occurrence of a known fault: it adds to the open alert, or reopens a resolved one as a new episode. */
const ON_REPEAT = `ON CONFLICT(id) DO UPDATE SET
  episode=episode+(status='resolved'),
  count=CASE status WHEN 'open' THEN count+1 ELSE 1 END,
  opened_at=CASE status WHEN 'open' THEN opened_at ELSE excluded.opened_at END,
  status='open',resolution=NULL,resolved_at=NULL,job_id=excluded.job_id,last_seen_at=max(last_seen_at,excluded.last_seen_at),seq=${NEXT_SEQ}`;

/**
 * Records a fault. It never throws: a fault that can't be recorded (D1 itself is down) must not change the answer
 * being given, and stays in Workers Logs.
 */
export async function reportError(env: Env, { kind, subject, error }: Signal) {
  const cause = causeOf(error);
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO alerts(id,kind,subject,cause,status,first_seen_at,opened_at,last_seen_at,seq) VALUES(?,?,?,?,'open',?,?,?,${NEXT_SEQ}) ${ON_REPEAT}`,
    ).bind(`${kind}:${subject}:${cause}`, kind, subject, cause, now, now, now).run();
    await sendNotices(env);
  } catch (failure) {
    console.error(JSON.stringify({ event: "alert_record_failed", kind, errorType: errorType(failure) }));
  }
}

/** What a job alert is about: the kind of job and, once it is known, the source it read (`extract/youtube`). */
const JOB_SUBJECT = "b.kind||coalesce('/'||j.adapter,'')";

/**
 * The failure reasons that are ours or a provider's to fix. A site that blocks, is down or has no such page, a login
 * wall, a cancel and content too long are normal results of a link, so they never open an alert.
 */
const OUR_REASONS = [
  "service_unavailable", "unknown", "interrupted", "storage_busy", "before_call", "not_configured", "account", "provider_error", "no_answer", "network", "invalid_response",
];

/** A link or content that was gone before its job ran is a normal result too. */
const normalResult = (message: string) => message === contentMissing || message.includes("no longer exists");

/**
 * Records the failure of a job that is about to be settled. It goes in the transaction that settles it, before the
 * UPDATE and with the same `from` states as that one's WHERE, so a job counts once however many times it is settled.
 * Empty when the failure is a normal result.
 */
export function jobFailureAlert(db: D1Database, job: { id: string; from: ("queued" | "running")[]; reason: string | null; message: string; now: string }) {
  const cause = job.reason ?? "unknown";
  if (!OUR_REASONS.includes(cause) || normalResult(job.message)) return [];
  return [db.prepare(
    `INSERT INTO alerts(id,kind,subject,cause,status,job_id,first_seen_at,opened_at,last_seen_at,seq)
     SELECT 'job:'||subject||':'||?1,'job',subject,?1,'open',?2,?3,?3,?3,${NEXT_SEQ} FROM (
       SELECT ${JOB_SUBJECT} subject FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.id=?2 AND j.status IN (${job.from.map((s) => `'${s}'`).join(",")})
     ) WHERE true ${ON_REPEAT}`,
  ).bind(cause, job.id, job.now)];
}

const MINUTE_MS = 60_000;
/** A job alert recovers once this long passes without another failure and the same work has succeeded since. */
const QUIET_MS = 60 * MINUTE_MS;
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
  // A job that died before it chose its source (no adapter yet, or still at its preview) is answered by any of its kind.
  const worked = `a.kind='job' AND a.last_seen_at<? AND EXISTS (
    SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status='done' AND j.completed_at>a.last_seen_at AND a.subject IN (${JOB_SUBJECT},b.kind,b.kind||'/preview'))`;
  while ((await recover(worked, at(QUIET_MS))).meta.changes);

  // Batches without an owner never run (see recover() in worker/jobs.ts), so they are not waiting for anything.
  // A job that was cancelled, interrupted or given up did not finish, so it does not show that work is moving.
  const stuck = await env.DB.prepare(
    `SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status IN ('queued','running') AND j.created_at<? AND b.user_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM jobs d WHERE d.completed_at>? AND d.step NOT IN ('Cancelled','Interrupted')) ORDER BY j.created_at LIMIT 1`,
  ).bind(at(STALL_AGE_MIN * MINUTE_MS), at(STALL_IDLE_MIN * MINUTE_MS)).first<{ id: string }>();
  if (!stuck) return void (await recover("a.id=?", STALLED));
  await env.DB.prepare(
    `INSERT INTO alerts(id,kind,subject,cause,status,job_id,first_seen_at,opened_at,last_seen_at,seq)
     SELECT ?1,'stalled','jobs','no_progress','open',?2,?3,?3,?3,${NEXT_SEQ} WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE id=?1 AND status='open') ${ON_REPEAT}`,
  ).bind(STALLED, stuck.id, at()).run();
}

/** The cron's pass over the alerts: their state first, then the notices that are due. */
export async function watchAlerts(env: Env) {
  await checkAlerts(env);
  await sendNotices(env);
}

const COLUMNS =
  "id,kind,subject,cause,status,resolution,episode,count,job_id jobId,first_seen_at firstSeenAt,opened_at openedAt,last_seen_at lastSeenAt,resolved_at resolvedAt,seq";

/** Every alert as it is now, open ones first. Never a part of them: the cursor promises that nothing before it is missing. */
export async function readFeed(db: D1Database): Promise<AlertFeed> {
  const { results } = await db.prepare(`SELECT ${COLUMNS} FROM alerts ORDER BY status='open' DESC,last_seen_at DESC`).all<Alert>();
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
        const { results } = await db.prepare(`SELECT ${COLUMNS} FROM alerts WHERE seq>? ORDER BY seq LIMIT 50`).bind(cursor).all<Alert>();
        if (cancelled) return;
        // Also with news in hand: the next stream sends them, once it has checked the admin again.
        if (Date.now() >= ends) return controller.close();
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
