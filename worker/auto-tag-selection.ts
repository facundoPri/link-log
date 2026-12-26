import { badRequest } from "./http/context";
import { sendJobs, type JobToSend } from "./job-routing";
import { assertRoom, overLimit, quotaKey, refusal, type Quota } from "./quotas";
import type { Tag } from "../src/types";

/** The caller already checked ownership and the tag set. One transaction reserves all units, including
 * links waiting for content. No client-side upload cursor can strand a partially submitted selection.
 * A retry checks newer work inside the same write, before creating any prerequisite jobs. */
export async function saveAutoTagSelection(
  env: Env,
  userId: string,
  ids: string[],
  tags: Tag[],
  quota: Quota | null,
  extract: string[],
  retryOf?: string,
) {
  const db = env.DB,
    id = crypto.randomUUID(),
    now = new Date().toISOString();
  const prerequisite = extract.length ? crypto.randomUUID() : null;
  if (quota && !retryOf) await assertRoom(env, quota, "autotags", ids.length);
  const statements = [
    db
      .prepare("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,'autotag',?,?)")
      .bind(id, userId, JSON.stringify({ tags, ...(prerequisite && { prerequisite }) }), now),
    db
      .prepare(
        `INSERT INTO jobs(id,batch_id,link_id,status,created_at,quota_key)
      SELECT lower(hex(randomblob(16))),?1,s.value,
        CASE WHEN s.value IN (SELECT value FROM json_each(?2)) OR EXISTS (
          SELECT 1 FROM jobs WHERE link_id=s.value AND status IN ('queued','running','waiting')
        ) THEN 'waiting' ELSE 'queued' END,?3,?4 FROM json_each(?5) s
      WHERE ?6 IS NULL OR NOT EXISTS (
        SELECT 1 FROM batches original, jobs j JOIN batches b ON b.id=j.batch_id
        WHERE original.id=?6 AND j.link_id=s.value AND b.user_id=original.user_id
          AND b.kind='autotag' AND b.rowid>original.rowid AND j.status IN ('queued','running','waiting','done')
      )`,
      )
      .bind(id, JSON.stringify(extract), now, quotaKey(quota, "autotags"), JSON.stringify(ids), retryOf ?? null),
  ];
  if (prerequisite)
    statements.push(
      db
        .prepare("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,'extract',?,?)")
        .bind(prerequisite, userId, JSON.stringify({ autoTagParent: id }), now),
      db
        .prepare(
          `INSERT INTO jobs(id,batch_id,link_id,status,created_at)
      SELECT lower(hex(randomblob(16))),?,link_id,'queued',? FROM jobs
      WHERE batch_id=? AND link_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM jobs active WHERE active.link_id=jobs.link_id AND active.status IN ('queued','running'))`,
        )
        .bind(prerequisite, now, id, JSON.stringify(extract)),
      db
        .prepare("UPDATE links SET content_state='queued' WHERE user_id=? AND id IN (SELECT link_id FROM jobs WHERE batch_id=?)")
        .bind(userId, prerequisite),
    );
  if (quota) statements.push(overLimit(db, quota, "autotags", id));
  if (retryOf || prerequisite)
    statements.push(
      db
        .prepare(`DELETE FROM batches WHERE id IN (?,?) AND NOT EXISTS (SELECT 1 FROM jobs WHERE batch_id=batches.id)`)
        .bind(id, prerequisite),
    );
  const results = await db.batch(statements).catch(async (error) => {
    throw await refusal(env, error, quota, "autotags", ids.length);
  });
  if (!results[1]!.meta.changes) throw badRequest("These links were already retried.");
  return { id, prerequisite };
}

/** A queue message carries only a job id. A partial send leaves all jobs in D1 for normal outbox recovery. */
export async function dispatchSelection(env: Env, id: string, prerequisite: string | null) {
  const queued = await env.DB.prepare(
    `SELECT j.id,b.kind FROM jobs j JOIN batches b ON b.id=j.batch_id
    WHERE j.batch_id IN (?,?) AND j.status='queued'`,
  )
    .bind(id, prerequisite)
    .all<JobToSend>();
  await dispatchChunks(env, queued.results);
}

export async function dispatchChunks(env: Env, jobs: JobToSend[]) {
  for (let i = 0; i < jobs.length; i += 100) {
    try {
      await sendJobs(env, jobs.slice(i, i + 100));
    } catch {
      console.error("Queue dispatch deferred to outbox recovery");
    }
  }
}
