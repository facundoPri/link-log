// Who may use a provider pool (FAC-167). A slot is a row in provider_leases and the line for one is provider_waiters.
// D1 decides: every change below is one transaction, so a slot is never given twice or to a job that stopped running.
// The event sent to a job that was given a slot only wakes it. A lost, repeated or late event changes nothing: every
// waiting job also looks in D1 on its own clock, sooner the closer it is to its turn (sleepFor).
import { errorDetail } from "./error-detail";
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
 * How long a waiting job sleeps before it looks again on its own, in case its event never comes: about what the jobs
 * ahead of it need, so the next ones look every few seconds and the far ones hardly ever. The longest sleep is shorter
 * than a lease: a job always looks before a slot it was given runs out.
 */
const PAGE_MS = 10_000, MIN_SLEEP_MS = 15_000, MAX_SLEEP_MS = 240_000;
const sleepFor = (ahead: number, slots: number) => Math.min(MAX_SLEEP_MS, Math.max(MIN_SLEEP_MS, Math.ceil(((ahead + 1) * PAGE_MS) / slots)));

/** The end of the line. One counter numbers the places and the turns, so either can be compared with the other. */
const LAST = "(SELECT 1+max(coalesce((SELECT max(seq) FROM provider_waiters),0),coalesce((SELECT max(turn) FROM provider_turns),0)))";
/**
 * Frees the slots that ran out and gives every free one to the next job in line that can use it. A job that let its
 * slot run out unused goes to the back, so a dead Workflow can't hold up the line.
 */
function fill(env: Env, pool: Pool, now: number) {
  const db = env.DB, limit = poolLimit(env, pool);
  // Off unless set. A Browser slot goes to the first job whose site has fewer pages open than this (FAC-645).
  // The + keeps SQLite on the few slots in use: through the domain index it reads every link of a site, per job in line.
  const perSite = pool === "browser" ? positive(env.BROWSER_SITE_CONCURRENCY) : null;
  const siteFree = perSite === null ? "" : `AND (SELECT count(*) FROM provider_leases h JOIN jobs hj ON hj.id=h.job_id JOIN links hl ON hl.id=hj.link_id
    WHERE h.pool=w.pool AND +hl.domain=(SELECT domain FROM links WHERE id=j.link_id))<?`;
  // Accounts take turns (ADR 0015). An account's place is where its first job joined the line or its last turn,
  // whichever came later: one that joins, or that was just given a slot, goes behind the others that wait. Every
  // query starts by counting the slots, so with none free the line is not read.
  const canUse = `j.status='running' AND NOT EXISTS (SELECT 1 FROM provider_leases l WHERE l.job_id=w.job_id) ${siteFree}`;
  const site = perSite === null ? [] : [perSite];
  const used = "(SELECT count(*) used FROM provider_leases WHERE pool=?)";
  const turn = db.prepare(
    `INSERT INTO provider_turns(user_id,pool,turn) SELECT a.user_id,a.pool,${LAST}
     FROM ${used} CROSS JOIN (SELECT user_id,pool,min(seq) joined FROM provider_waiters WHERE pool=? GROUP BY user_id) a LEFT JOIN provider_turns t ON t.user_id=a.user_id AND t.pool=a.pool
     WHERE used<? AND EXISTS (SELECT 1 FROM provider_waiters w JOIN jobs j ON j.id=w.job_id WHERE w.user_id=a.user_id AND w.pool=a.pool AND ${canUse})
     ORDER BY max(a.joined,coalesce(t.turn,0)) LIMIT 1
     ON CONFLICT(user_id,pool) DO UPDATE SET turn=excluded.turn`,
  ).bind(pool, pool, limit, ...site);
  // The slot goes to that account, the last one given a turn, for its earliest job. If no account could take a turn, this finds nothing either.
  const give = db.prepare(
    `INSERT INTO provider_leases(job_id,pool,expires_at) SELECT w.job_id,w.pool,? FROM ${used} CROSS JOIN provider_waiters w CROSS JOIN jobs j
     WHERE used<? AND w.pool=? AND w.user_id=(SELECT user_id FROM provider_turns WHERE pool=? ORDER BY turn DESC LIMIT 1) AND j.id=w.job_id AND ${canUse}
     ORDER BY w.arrival,w.seq LIMIT 1`,
  ).bind(now + LEASE_MS, pool, limit, pool, pool, ...site);
  return [
    db.prepare(`INSERT OR REPLACE INTO provider_waiters(seq,job_id,user_id,pool,arrival) SELECT ${LAST}+row_number() OVER (ORDER BY seq),job_id,user_id,pool,(SELECT max(rowid) FROM jobs) FROM provider_waiters WHERE job_id IN (SELECT job_id FROM provider_leases WHERE expires_at<?)`).bind(now),
    db.prepare("DELETE FROM provider_leases WHERE expires_at<?").bind(now),
    // One slot at a time, because each one given changes whose turn it is and which sites are full.
    ...Array.from({ length: limit }, () => [turn, give]).flat(),
  ];
}
type Account = { own: number; jobs: number; before: number };
const accountsInLine = (db: D1Database, pool: Pool, job: { id: string; user_id: string }) => db.prepare(
  "SELECT user_id=? own,count(*) jobs,sum(arrival<(SELECT arrival FROM provider_waiters WHERE job_id=?)) before FROM provider_waiters WHERE pool=? GROUP BY user_id",
).bind(job.user_id, job.id, pool);
/** About how many slots are given before this job's: its account's earlier jobs, and as many turns of each other one. */
const ahead = (accounts: Account[]) => {
  const before = accounts.find((a) => a.own)?.before ?? 0;
  return accounts.reduce((n, a) => n + (a.own ? 0 : Math.min(a.jobs, before + 1)), before);
};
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
      console.warn(JSON.stringify({ event: "slot_wake_failed", job_id: id, detail: errorDetail(error) }));
    }
  }));
}

/**
 * A running job asks for a slot. It keeps the one it has, takes a free one if it is next, or waits in line, in the
 * place it already had if it is there. "gone": the job is no longer running (cancelled), so it gets nothing.
 */
export async function takeSlot(env: Env, pool: Pool, job: { id: string; user_id: string }): Promise<"held" | "gone" | { lookAgainMs: number }> {
  const now = Date.now(), db = env.DB, id = job.id;
  const held = "EXISTS (SELECT 1 FROM provider_leases WHERE job_id=?)";
  const results = await db.batch([
    db.prepare("UPDATE provider_leases SET expires_at=? WHERE job_id=?").bind(now + LEASE_MS, id),
    db.prepare(`INSERT OR IGNORE INTO provider_waiters(seq,job_id,user_id,pool,arrival) SELECT ${LAST},id,?,?,rowid FROM jobs WHERE id=? AND status='running' AND NOT ${held}`).bind(job.user_id, pool, id, id),
    ...fill(env, pool, now),
    db.prepare(`DELETE FROM provider_waiters WHERE job_id=? AND ${held}`).bind(id, id),
    db.prepare(`UPDATE jobs SET step=? WHERE id=? AND status='running' AND step IS NOT ? AND NOT ${held}`).bind(WAITING_STEP[pool], id, WAITING_STEP[pool], id),
    accountsInLine(db, pool, job),
    // The slots given above may be for jobs ahead of this one.
    handedOut(db, pool),
    db.prepare(`SELECT ${held} held,EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running') running`).bind(id, id),
  ]);
  const state = results.at(-1)!.results[0] as { held: number; running: number };
  await wakeJobs(env, idsOf(results.at(-2)!));
  if (state.held) return "held";
  if (!state.running) return "gone";
  return { lookAgainMs: sleepFor(ahead(results.at(-3)!.results as Account[]), poolLimit(env, pool)) };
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

/** Gives out the Browser slots of jobs that were just ended from outside. It never fails its caller: the next jobs in line do the same when they look. */
export async function fillSlots(env: Env) {
  try {
    await wakeJobs(env, await fillAfter(env, "browser"));
  } catch (error) {
    console.error(JSON.stringify({ event: "slot_fill_deferred", detail: errorDetail(error) }));
  }
}

/**
 * Cron: drops the places of jobs that ended without leaving the line, and the turns of accounts that wait for nothing.
 * It gives no slots: a free one is found by the next jobs in line, which look every few seconds.
 */
export async function tidySlots(env: Env) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM provider_waiters WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE id=provider_waiters.job_id AND status='running')"),
    env.DB.prepare("DELETE FROM provider_turns WHERE NOT EXISTS (SELECT 1 FROM provider_waiters w WHERE w.user_id=provider_turns.user_id AND w.pool=provider_turns.pool)"),
  ]);
}
