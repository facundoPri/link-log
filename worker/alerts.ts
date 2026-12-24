import type { Alert, AlertFeed } from "../src/types";
import { errorType } from "./http/context";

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
  } catch (failure) {
    console.error(JSON.stringify({ event: "alert_record_failed", kind, errorType: errorType(failure) }));
  }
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
