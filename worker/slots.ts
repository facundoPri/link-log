// Who may use a provider pool (FAC-167). A slot is a row in provider_leases and the line for one is provider_waiters.
// D1 decides: every change below is one transaction, so a slot is never given twice or to a job that stopped running.
// The event sent to a job that was given a slot only wakes it. If that event is lost, repeated or late, the job finds
// the truth in D1 when it looks, and the cron (refillSlots) wakes it again.
import type { Pool } from "./handlers";

const POOL_LIMITS = { browser: 2, jev: 16 } as const;
const positive = (value: string | undefined) => (Number(value) > 0 && Number.isFinite(Number(value)) ? Math.ceil(Number(value)) : null);
export const poolLimit = (env: Env, pool: Pool) =>
  positive(pool === "browser" ? env.BROWSER_CONCURRENCY : env.JEV_CONCURRENCY) ?? POOL_LIMITS[pool];

/** A slot nobody renewed for this long is free: the job that had it is gone. */
const LEASE_MS = 300_000;
const WAITING_STEP = { browser: "Waiting for Browser slot", jev: "Waiting for Jev slot" } as const;

/** The type of the event that wakes a waiting Workflow. */
export const SLOT_EVENT = "slot-ready";
/**
 * A waiting job looks again on its own after this long, in case neither its event nor the cron's reached it. It is a
 * last resort for one job: if no event arrived at all, the line would move only as its jobs look, a few per interval.
 */
export const SLOT_RECHECK = "15 minutes";

/**
 * Frees the slots that ran out and gives every free one to the first job in line that can use it. A job that let its
 * slot run out unused goes to the back, so a dead Workflow can't hold up the line.
 */
function fill(env: Env, pool: Pool, now: number) {
  const db = env.DB, limit = poolLimit(env, pool);
  // Off unless set. A Browser slot goes to the first job whose site has fewer pages open than this (FAC-645).
  // The + keeps SQLite on the few slots in use: through the domain index it reads every link of a site, per job in line.
  const perSite = pool === "browser" ? positive(env.BROWSER_SITE_CONCURRENCY) : null;
  const siteFree = perSite === null ? "" : `AND (SELECT count(*) FROM provider_leases h JOIN jobs hj ON hj.id=h.job_id JOIN links hl ON hl.id=hj.link_id
    WHERE h.pool=w.pool AND +hl.domain=(SELECT domain FROM links WHERE id=j.link_id))<?`;
  const give = db.prepare(
    `INSERT OR IGNORE INTO provider_leases(job_id,pool,expires_at) SELECT w.job_id,w.pool,? FROM provider_waiters w JOIN jobs j ON j.id=w.job_id
     WHERE w.pool=? AND j.status='running' AND (SELECT count(*) FROM provider_leases WHERE pool=?)<?
       AND NOT EXISTS (SELECT 1 FROM provider_leases l WHERE l.job_id=w.job_id) ${siteFree}
     ORDER BY w.seq LIMIT 1`,
  ).bind(now + LEASE_MS, pool, pool, limit, ...(perSite === null ? [] : [perSite]));
  return [
    db.prepare("INSERT OR REPLACE INTO provider_waiters(job_id,pool) SELECT job_id,pool FROM provider_waiters WHERE job_id IN (SELECT job_id FROM provider_leases WHERE expires_at<?) ORDER BY seq").bind(now),
    db.prepare("DELETE FROM provider_leases WHERE expires_at<?").bind(now),
    // One slot per statement, because each one given changes which sites are full.
    ...Array.from({ length: limit }, () => give),
  ];
}
/**
 * Fills the pool after these statements, in one transaction, and returns the jobs to wake: every one that has a slot
 * and has not started to use it, so a job whose event could not be sent before is included.
 */
async function fillAfter(env: Env, pool: Pool, before: D1PreparedStatement[] = []) {
  const results = await env.DB.batch([...before, ...fill(env, pool, Date.now()), handedOut(env.DB, pool)]);
  return idsOf(results.at(-1)!);
}
const handedOut = (db: D1Database, pool: Pool) =>
  db.prepare("SELECT w.job_id FROM provider_waiters w JOIN provider_leases l ON l.job_id=w.job_id WHERE w.pool=?").bind(pool);
export const idsOf = (result: D1Result) => (result.results as { job_id: string }[]).map((r) => r.job_id);

/** Wakes these jobs' Workflows. Safe to repeat: a woken job looks in D1 before it does anything. */
export async function wakeJobs(env: Env, ids: string[]) {
  await Promise.all(ids.map(async (id) => {
    try {
      await (await env.PROCESS_LINK.get(id)).sendEvent({ type: SLOT_EVENT, payload: {} });
    } catch (error) {
      console.warn(JSON.stringify({ event: "slot_wake_failed", job_id: id, detail: String(error).slice(0, 300) }));
    }
  }));
}

/**
 * A running job asks for a slot. It keeps the one it has, takes a free one if nobody is ahead, or waits in line, in the
 * place it already had if it is there. "gone": the job is no longer running (cancelled), so it gets nothing.
 */
export async function takeSlot(env: Env, pool: Pool, jobId: string): Promise<"held" | "waiting" | "gone"> {
  const now = Date.now(), db = env.DB;
  const held = "EXISTS (SELECT 1 FROM provider_leases WHERE job_id=?)";
  const results = await db.batch([
    db.prepare("UPDATE provider_leases SET expires_at=? WHERE job_id=?").bind(now + LEASE_MS, jobId),
    db.prepare(`INSERT OR IGNORE INTO provider_waiters(job_id,pool) SELECT ?,? WHERE EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running') AND NOT ${held}`).bind(jobId, pool, jobId, jobId),
    ...fill(env, pool, now),
    db.prepare(`DELETE FROM provider_waiters WHERE job_id=? AND ${held}`).bind(jobId, jobId),
    db.prepare(`UPDATE jobs SET step=? WHERE id=? AND status='running' AND step IS NOT ? AND NOT ${held}`).bind(WAITING_STEP[pool], jobId, WAITING_STEP[pool], jobId),
    // The slots given above may be for jobs ahead of this one.
    handedOut(db, pool),
    db.prepare(`SELECT ${held} held,EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running') running`).bind(jobId, jobId),
  ]);
  const state = results.at(-1)!.results[0] as { held: number; running: number };
  await wakeJobs(env, idsOf(results.at(-2)!));
  return state.held ? "held" : state.running ? "waiting" : "gone";
}

/** A running job that has not started to use a slot: it is in line, or was given one and has not looked yet. */
export const NOT_STARTED = `(status='running' AND step='${WAITING_STEP.browser}' AND (NOT EXISTS (SELECT 1 FROM provider_leases WHERE job_id=jobs.id) OR EXISTS (SELECT 1 FROM provider_waiters WHERE job_id=jobs.id)))`;

/**
 * Takes the jobs that match `where` out of their slots and out of the line, and returns the ones that were in line.
 * For the transaction that ends them; then call fillSlots.
 */
export const leaveSlots = (db: D1Database, where: string, params: unknown[]) => [
  db.prepare(`DELETE FROM provider_leases WHERE ${where}`).bind(...params),
  db.prepare(`DELETE FROM provider_waiters WHERE ${where} RETURNING job_id`).bind(...params),
];

/** Frees the job's slot and gives it to the next one. Throws only if D1 fails, before anything changed. */
export async function releaseSlot(env: Env, pool: Pool, jobId: string) {
  await wakeJobs(env, await fillAfter(env, pool, leaveSlots(env.DB, "job_id=?", [jobId])));
}

/** Gives out the Browser slots of jobs that were just ended from outside. It never fails its caller: the cron does the same. */
export async function fillSlots(env: Env) {
  try {
    await wakeJobs(env, await fillAfter(env, "browser"));
  } catch (error) {
    console.error(JSON.stringify({ event: "slot_fill_deferred", detail: String(error).slice(0, 300) }));
  }
}

/** Cron: repairs what a crash or a lost event left. Also drops the places of jobs that ended without leaving. */
export async function refillSlots(env: Env) {
  await env.DB.prepare("DELETE FROM provider_waiters WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE id=provider_waiters.job_id AND status='running')").run();
  for (const pool of Object.keys(POOL_LIMITS) as Pool[]) await wakeJobs(env, await fillAfter(env, pool));
}
