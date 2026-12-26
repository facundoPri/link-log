import type { OpenFailure, OpenFailures } from "../src/types";
import { activityErrors } from "./activity-errors";
import { retentionDays } from "./browser";
import { batchesById } from "./store";

/** What bounds the read: how many of the owner's newest batches it looks at, and how many with open failures it answers. */
const BATCHES_READ = 500;
const BATCHES_ANSWERED = 30;

/**
 * The owner's open failures (see GLOSSARY.md): of all the jobs of one action (kind and lens) on one link, or on one
 * open tab's page, the newest batch's decides, cancelled jobs aside. A failed one is open while something is left to do:
 * - An extraction, while its link is in the library's Needs attention.
 * - A lens, while the lens exists.
 * - A tab's, for the days its record is kept (`?2`; the sweep that blanks its `url`, FAC-359, may be behind).
 * A deleted link's job belongs to nothing, and a legacy Ask can't run again. Batches are ordered by rowid, as Retry does.
 * `moving` says that the batch still had work to do at this moment.
 */
const OPEN_FAILURES = `WITH recent AS MATERIALIZED (
  SELECT rowid seq,id,kind,json_extract(config,'$.lens.id') lens,json_extract(config,'$.autoTagParent') parent FROM batches WHERE user_id=?1 ORDER BY created_at DESC LIMIT ${BATCHES_READ}
), ranked AS (
  SELECT j.id,j.batch_id,j.link_id,j.status,j.error,j.reason,j.rowid job_seq,r.seq,r.kind,r.lens,r.parent,
    rank() OVER (PARTITION BY r.kind,r.lens,coalesce(j.link_id,t.url) ORDER BY r.seq DESC) newest
  FROM recent r JOIN jobs j ON j.batch_id=r.id LEFT JOIN browser_targets t ON t.id=j.target_id
  WHERE j.step IS NOT 'Cancelled' AND (j.link_id IS NOT NULL OR (t.url<>'' AND t.created_at>=?2))
), open AS MATERIALIZED (
  SELECT f.id,f.batch_id,f.error,f.reason,f.seq,f.job_seq FROM ranked f LEFT JOIN links l ON l.id=f.link_id AND l.user_id=?1
  WHERE f.parent IS NULL AND f.newest=1 AND f.status='failed' AND f.kind<>'query'
    AND (f.kind NOT IN ('extract','preview') OR l.attention_kind IS NOT NULL)
    AND (f.kind NOT IN ('lens','browser-lens') OR EXISTS (SELECT 1 FROM lenses WHERE id=f.lens AND user_id=?1))
), answered AS MATERIALIZED (
  SELECT seq,EXISTS (SELECT 1 FROM jobs WHERE batch_id=b.batch_id AND status IN ('queued','running','waiting')) moving
  FROM (SELECT DISTINCT seq,batch_id FROM open ORDER BY seq DESC LIMIT ${BATCHES_ANSWERED}) b
)
SELECT o.id,o.batch_id,o.error,o.reason,a.moving FROM answered a JOIN open o ON o.seq=a.seq ORDER BY o.seq DESC,o.job_seq`;

export async function openFailures(env: Env, userId: string): Promise<OpenFailures> {
  const kept = new Date(Date.now() - retentionDays(env) * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(OPEN_FAILURES).bind(userId, kept).all<OpenFailure & { moving: number }>();
  const batches = await batchesById(env, userId, [...new Set(results.map((f) => f.batch_id))]);
  // A batch that ended between the two reads: its counters are final, and nobody would ask again for the failure its last
  // job may have left. An ended batch no longer moves, so this reads again once per batch that ends meanwhile.
  const ended = new Set(batches.flatMap((b) => (b.active ? [] : [b.id])));
  if (results.some((f) => f.moving && ended.has(f.batch_id))) return openFailures(env, userId);
  return { batches, failures: await activityErrors(env.DB, userId, results.map(({ moving: _, ...f }) => f)) };
}
