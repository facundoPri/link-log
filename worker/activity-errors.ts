import { withoutBilling } from "../src/failures";
import type { OpenFailure } from "../src/types";
import { contentMissing } from "./jobs";

/** Keep the auto-tag job's identity for Retry, but show why its own requested extraction failed.
 * An unrelated extraction on the same link never supplies a reason. */
export async function activityErrors<T extends OpenFailure>(db: D1Database, userId: string, jobs: T[]) {
  const missing = jobs.filter((j) => j.error === contentMissing).map((j) => j.id);
  const causes = new Map<string, Pick<OpenFailure, "error" | "reason">>();
  if (missing.length) {
    const rows = await db
      .prepare(
        `SELECT j.id,e.error,e.reason FROM jobs j
      JOIN batches b ON b.id=j.batch_id AND b.user_id=? AND b.kind='autotag'
      JOIN batches p ON p.id=json_extract(b.config,'$.prerequisite') AND p.user_id=b.user_id AND p.kind='extract'
      JOIN jobs e ON e.link_id=j.link_id AND e.batch_id=p.id AND e.status='failed' AND e.step IS NOT 'Cancelled'
      WHERE j.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(userId, JSON.stringify(missing))
      .all<OpenFailure>();
    for (const { id, error, reason } of rows.results) causes.set(id, { error, reason });
  }
  return jobs.map((job) => {
    const { error, reason } = causes.get(job.id) ?? job;
    return { ...job, reason, error: error && withoutBilling(error) };
  });
}
