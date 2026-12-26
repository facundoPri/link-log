import { DAY_FLOOR_USD, DAY_LIMIT_USD, NEAR_LIMIT, STALL_AGE_MIN, STALL_IDLE_MIN, USUAL_DAYS, USUAL_FACTOR } from "../src/alerts";
import type { Alert, AlertFeed } from "../src/types";
import { sendNotices } from "./alert-notices";
import { errorType, HttpError } from "./http/context";
import { contentMissing } from "./jobs";
import { windowUsage, type Limit } from "./limits";
import { INTERRUPTED_ERROR, UNBILLED_PROVIDERS } from "./usage";

/**
 * A fault to record. `subject` names code (a route's pattern, a task), never a request's own path or a user's data.
 * Its cause comes from the error, or is a label written in our code where the error's type would say little.
 */
export type Signal = { kind: "request" | "background"; subject: string } & ({ error: unknown } | { cause: string });

/**
 * Our own code (`slack-unavailable`) or the error's type (`TypeError`, `Error D1_ERROR`). Any other name could carry
 * text of someone's, so it is not stored.
 */
const causeOf = (error: unknown) =>
  (error instanceof HttpError && error.code) || /^\w{0,40}(Error|Exception)( D1_[A-Z_]{1,30})?$/.exec(errorType(error))?.[0] || "unknown";

/** The feed's next cursor. D1 runs one write at a time, so numbers become visible in order and none is skipped. */
const NEXT_SEQ = "(SELECT coalesce(max(seq),0)+1 FROM alerts)";
/** More of a known fault (one occurrence, unless the row says how many): it adds to the open alert, or reopens a resolved one as a new episode. */
const ON_REPEAT = `ON CONFLICT(id) DO UPDATE SET
  episode=episode+(status='resolved'),
  count=CASE status WHEN 'open' THEN count+excluded.count ELSE excluded.count END,
  opened_at=CASE status WHEN 'open' THEN opened_at ELSE excluded.opened_at END,
  status='open',resolution=NULL,resolved_at=NULL,job_id=excluded.job_id,last_seen_at=max(last_seen_at,excluded.last_seen_at),seq=${NEXT_SEQ}`;

/**
 * Records a fault. It never throws: a fault that can't be recorded (D1 itself is down) must not change the answer
 * being given, and stays in Workers Logs.
 */
export async function reportError(env: Env, signal: Signal) {
  const { kind, subject } = signal;
  const cause = "cause" in signal ? signal.cause : causeOf(signal.error);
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
/** A job alert, or one of calls without a price, recovers once this long passes without another and the same work has succeeded since. */
const QUIET_MS = 60 * MINUTE_MS;
const STALLED = "stalled:jobs:no_progress";

/** Closes the open alerts (`a`) that match, as recovered. One at a time: `seq` is unique and one statement would give them all the same. */
async function closeRecovered(env: Env, now: number, where: string, ...params: string[]) {
  const close = env.DB.prepare(
    `UPDATE alerts SET status='resolved',resolution='recovered',resolved_at=?,seq=${NEXT_SEQ} WHERE id=(SELECT a.id FROM alerts a WHERE a.status='open' AND ${where} LIMIT 1)`,
  ).bind(new Date(now).toISOString(), ...params);
  while ((await close.run()).meta.changes);
}

/** Job alerts: closes what recovered and watches for work that stopped without any error. */
async function checkJobs(env: Env, now: number) {
  const at = (ago = 0) => new Date(now - ago).toISOString();
  // A job that died before it chose its source (no adapter yet, or still at its preview) is answered by any of its kind.
  await closeRecovered(env, now, `a.kind='job' AND a.last_seen_at<? AND EXISTS (
    SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status='done' AND j.completed_at>a.last_seen_at AND a.subject IN (${JOB_SUBJECT},b.kind,b.kind||'/preview'))`,
    at(QUIET_MS),
  );

  // Batches without an owner never run (see recover() in worker/jobs.ts), so they are not waiting for anything.
  // A job that was cancelled, interrupted or given up did not finish, so it does not show that work is moving.
  const stuck = await env.DB.prepare(
    `SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status IN ('queued','running') AND j.created_at<? AND b.user_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM jobs d WHERE d.completed_at>? AND d.step NOT IN ('Cancelled','Interrupted')) ORDER BY j.created_at LIMIT 1`,
  ).bind(at(STALL_AGE_MIN * MINUTE_MS), at(STALL_IDLE_MIN * MINUTE_MS)).first<{ id: string }>();
  if (!stuck) return closeRecovered(env, now, "a.id=?", STALLED);
  await env.DB.prepare(
    `INSERT INTO alerts(id,kind,subject,cause,status,job_id,first_seen_at,opened_at,last_seen_at,seq)
     SELECT ?1,'stalled','jobs','no_progress','open',?2,?3,?3,?3,${NEXT_SEQ} WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE id=?1 AND status='open') ${ON_REPEAT}`,
  ).bind(STALLED, stuck.id, at()).run();
}

const DAY_MS = 86_400_000;
/** The UTC day `ago` days before `now`, as the start of the ISO times stored in it. */
const dayOf = (now: number, ago = 0) => new Date(now - ago * DAY_MS).toISOString().slice(0, 10);

/** A finished provider call whose cost is unknown. */
const NO_ESTIMATE = "status IN ('done','failed') AND estimated_usd IS NULL";
/**
 * One of those that no alert has counted yet. The check below marks each one it counts in `rate_snapshot`, the row's
 * note of what was known about its price: a call cut short is settled long after it started, so no time or total can
 * tell which ones are new.
 */
const UNPRICED = `created_at>=? AND ${NO_ESTIMATE}
  AND provider NOT IN (${UNBILLED_PROVIDERS.map((p) => `'${p}'`).join(",")}) AND json_extract(rate_snapshot,'$.unpriced_alerted') IS NULL`;
const UNPRICED_CAUSE = `CASE WHEN status='done' THEN 'done' WHEN error='${INTERRUPTED_ERROR}' THEN 'interrupted' ELSE 'failed' END`;

/**
 * Calls without a price, from the first one on: each provider's service and each reason is an alert. It reads the calls
 * since the start of yesterday, which is far longer than recover() takes to settle one that was cut short.
 */
async function checkUnpriced(env: Env, now: number) {
  const since = dayOf(now, 1);
  const { results } = await env.DB.prepare(`SELECT DISTINCT provider,service,${UNPRICED_CAUSE} cause FROM usage_events WHERE ${UNPRICED}`)
    .bind(since).all<{ provider: string; service: string; cause: string }>();
  for (const { provider, service, cause } of results) {
    const group = `${UNPRICED} AND provider=? AND service=? AND ${UNPRICED_CAUSE}=?`;
    const subject = `${provider}/${service}`;
    const at = new Date(now).toISOString();
    // One transaction, so each call counts once even if two runs overlap.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO alerts(id,kind,subject,cause,status,count,job_id,first_seen_at,opened_at,last_seen_at,seq)
         SELECT ?,'unpriced',?,?,'open',calls,job_id,?,?,?,${NEXT_SEQ} FROM (SELECT count(*) calls,job_id,max(created_at) FROM usage_events WHERE ${group}) WHERE calls>0 ${ON_REPEAT}`,
      ).bind(`unpriced:${subject}:${cause}`, subject, cause, at, at, at, since, provider, service, cause),
      env.DB.prepare(`UPDATE usage_events SET rate_snapshot=json_set(rate_snapshot,'$.unpriced_alerted',1) WHERE ${group}`).bind(since, provider, service, cause),
    ]);
  }
  // The alert's last time is when a check counted the call. The service may have worked again before that, so the calls
  // themselves say which came last.
  const ofSubject = "created_at>=? AND provider||'/'||service=a.subject";
  await closeRecovered(env, now, `a.kind='unpriced' AND a.last_seen_at<?
    AND (SELECT max(created_at) FROM usage_events WHERE ${ofSubject} AND status='done' AND estimated_usd IS NOT NULL)
      >coalesce((SELECT max(created_at) FROM usage_events WHERE ${ofSubject} AND ${NO_ESTIMATE} AND ${UNPRICED_CAUSE}=a.cause),'')`,
    new Date(now - QUIET_MS).toISOString(), since, since,
  );
}

/** Records what happened on a UTC day, once per day: `at` is a time in it. Resolved, it stays so until another day. */
const recordDay = (db: D1Database, { kind, subject, cause, at }: { kind: "spend" | "limit"; subject: string; cause: string; at: string }) =>
  db.prepare(
    `INSERT INTO alerts(id,kind,subject,cause,status,first_seen_at,opened_at,last_seen_at,seq)
     SELECT ?1,?2,?3,?4,'open',?5,?5,?5,${NEXT_SEQ} WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE id=?1 AND last_seen_at>=?6) ${ON_REPEAT}`,
  ).bind(`${kind}:${subject}:${cause}`, kind, subject, cause, at, at.slice(0, 10)).run();

/** The estimated cost of each UTC day from `from` up to `to`, not included, with the time of its last call. A day without calls is missing. */
const spendByDay = async (db: D1Database, from: string, to: string) => {
  const { results } = await db.prepare("SELECT substr(created_at,1,10) day,coalesce(sum(estimated_usd),0) usd,max(created_at) last FROM usage_events WHERE created_at>=? AND created_at<? GROUP BY 1")
    .bind(from, to).all<{ day: string; usd: number; last: string }>();
  return new Map(results.map((r) => [r.day, r]));
};

/**
 * Whether a day cost over `USUAL_FACTOR` times the median of the `USUAL_DAYS` before it, where a day without calls cost
 * $0. Without that many full days since the first call there is no usual yet, so it never says yes.
 */
async function overUsual(db: D1Database, day: string, usd: number) {
  const from = dayOf(Date.parse(day), USUAL_DAYS);
  const first = await db.prepare("SELECT min(created_at) at FROM usage_events").first<string>("at");
  if (!first || first >= from) return false;
  const spent = [...(await spendByDay(db, from, day)).values()].map((d) => d.usd);
  const days = [...spent, ...Array<number>(USUAL_DAYS - spent.length).fill(0)].sort((a, b) => a - b);
  return usd > USUAL_FACTOR * days[Math.floor(USUAL_DAYS / 2)]!;
}

/**
 * What is measured per UTC day: opens the alert of a day that cost too much, and closes the daily alerts after a full
 * day without theirs. Yesterday is checked too, for what it spent after its last check. A day over the limit is that
 * alert alone, so one expensive day is not told twice, unless it had already been told as unusual.
 */
async function checkDays(env: Env, now: number) {
  const [today, yesterday] = [dayOf(now), dayOf(now, 1)];
  const spent = await spendByDay(env.DB, yesterday, dayOf(now, -1));
  for (const day of [yesterday, today]) {
    const { usd, last } = spent.get(day) ?? { usd: 0, last: "" };
    const cause = usd > DAY_LIMIT_USD ? "over_limit" : usd > DAY_FLOOR_USD && (await overUsual(env.DB, day, usd)) ? "over_usual" : null;
    if (cause) await recordDay(env.DB, { kind: "spend", subject: "daily", cause, at: last });
  }
  await closeRecovered(env, now, "a.kind IN ('spend','limit') AND a.last_seen_at<?", yesterday);
}

/**
 * Opens an alert once the day's sign-in emails reach `NEAR_LIMIT` of their quota. `now` is when one was charged, so the
 * read is of the same day. Like reportError, it never throws.
 */
export async function reportEmailUse(env: Env, { key, limit }: { key: string; limit: Limit }, now: number) {
  try {
    const { used, max } = await windowUsage(env.DB, key, limit, now);
    if (used < NEAR_LIMIT * max) return;
    const recorded = await recordDay(env.DB, { kind: "limit", subject: "auth_email", cause: "near_daily_limit", at: new Date(now).toISOString() });
    if (recorded.meta.changes) await sendNotices(env);
  } catch (failure) {
    console.error(JSON.stringify({ event: "alert_record_failed", kind: "limit", errorType: errorType(failure) }));
  }
}

/**
 * The cron's pass over the alerts: their state first, then the notices that are due. A check that fails stops neither
 * the others nor the notices. Request and background alerts stay open until an operator closes them, since nothing proves
 * they are fixed.
 */
export async function watchAlerts(env: Env) {
  const now = Date.now();
  const failures: unknown[] = [];
  for (const check of [checkJobs, checkUnpriced, checkDays]) await check(env, now).catch((error: unknown) => failures.push(error));
  await sendNotices(env);
  // The cron reports the one thrown here (worker/index.ts).
  const [first, ...others] = failures;
  for (const error of others) await reportError(env, { kind: "background", subject: "cron/watchAlerts", error });
  if (first) throw first;
}

const COLUMNS =
  "id,kind,subject,cause,status,resolution,episode,count,job_id jobId,first_seen_at firstSeenAt,opened_at openedAt,last_seen_at lastSeenAt,resolved_at resolvedAt,seq";

/** Every alert as it is now, open ones first. Never a part of them: the cursor promises that nothing before it is missing. */
export async function readFeed(db: D1Database): Promise<AlertFeed> {
  const { results } = await db.prepare(`SELECT ${COLUMNS} FROM alerts ORDER BY status='open' DESC,last_seen_at DESC`).all<Alert>();
  return { alerts: results, cursor: Math.max(0, ...results.map((a) => a.seq)) };
}

/** Closes an open alert's current episode for an operator. Null when that episode is not the open one any more. */
export const resolveAlert = (db: D1Database, id: string, episode: number) =>
  db.prepare(`UPDATE alerts SET status='resolved',resolution='admin',resolved_at=?,seq=${NEXT_SEQ} WHERE id=? AND episode=? AND status='open' RETURNING ${COLUMNS}`)
    .bind(new Date().toISOString(), id, episode).first<Alert>();

const POLL_MS = 1_000;
/** Under the 10 s after which an idle connection may be dropped on the way. */
const HEARTBEAT_POLLS = 5;
/** Each stream is short, so an Access session that ended or an operator taken off the list stops receiving within this time. */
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
        // Also with news in hand: the next stream sends them, once it has checked the operator again.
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
