import type { AdminUsage, AdminUsageRow } from "../src/types";
import { FREE_SERVICES, OTHER, featureOf } from "./usage-features";

type EventRow = { day: string; kind: string | null; service: string; calls: number; failed: number; input: number; output: number; browser_ms: number; usd: number; unpriced: number };

// The sums both queries share. A finished call without an estimate is a pricing gap (ADR 0001), except for the free services.
const SUMS = `count(*) calls,coalesce(sum(u.estimated_usd),0) usd,
  sum(u.estimated_usd IS NULL AND u.service NOT IN (${FREE_SERVICES.map((s) => `'${s}'`).join(",")})) unpriced`;
// Finished calls only: one still under way has no units or cost yet.
const FINISHED = "u.status IN ('done','failed') AND u.created_at>=?1 AND u.created_at<?2";

/** What every user's finished provider calls used between two UTC days, both included, and the users who spent the most. */
export async function adminUsage(db: D1Database, from: string, to: string): Promise<AdminUsage> {
  const end = new Date(Date.parse(to) + 86_400_000).toISOString().slice(0, 10);
  const [events, users] = await Promise.all([
    db
      .prepare(
        `SELECT substr(u.created_at,1,10) day,b.kind,u.service,sum(u.status='failed') failed,coalesce(sum(u.input_tokens),0) input,
                coalesce(sum(u.output_tokens),0) output,coalesce(sum(u.browser_ms),0) browser_ms,${SUMS}
         FROM usage_events u LEFT JOIN batches b ON b.id=u.batch_id
         WHERE ${FINISHED} GROUP BY 1,2,3 ORDER BY day DESC,u.service`,
      )
      .bind(from, end)
      .all<EventRow>(),
    db
      .prepare(
        `SELECT u.user_id id,o.email,${SUMS} FROM usage_events u JOIN "user" o ON o.id=u.user_id
         WHERE ${FINISHED} GROUP BY u.user_id ORDER BY usd DESC,calls DESC,o.email LIMIT 20`,
      )
      .bind(from, end)
      .all<{ id: string; email: string; calls: number; usd: number; unpriced: number }>(),
  ]);
  // Several batch kinds can belong to one feature.
  const rows = new Map<string, AdminUsageRow>();
  for (const e of events.results) {
    const feature = featureOf(e.kind, e.service)?.label ?? OTHER.label;
    const key = [e.day, e.service, feature].join("|");
    const row = rows.get(key) ?? { day: e.day, service: e.service, feature, calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, browserMs: 0, usd: 0, unpricedCalls: 0 };
    row.calls += e.calls;
    row.failed += e.failed;
    row.inputTokens += e.input;
    row.outputTokens += e.output;
    row.browserMs += e.browser_ms;
    row.usd += e.usd;
    row.unpricedCalls += e.unpriced;
    rows.set(key, row);
  }
  return {
    from,
    to,
    rows: [...rows.values()],
    users: users.results.map(({ unpriced, ...u }) => ({ ...u, unpricedCalls: unpriced })),
  };
}
