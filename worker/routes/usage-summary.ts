import { Hono, type Context } from "hono";
import type { Usage } from "../../src/types";
import { LIMITS, windowUsage } from "../limits";
import { json, ROWS_HEADER } from "../store";
import { monthUsage } from "../usage-features";
import { ownerOf, type AppEnv } from "../http/context";
import { paymentsOf } from "../payments";
import { planUsage } from "../quotas";

// A Slack batch's group is its workspace, prefixed so it can never meet an API key id in the join.
const SLACK_GROUP = "slack:";
const GROUP_OF = (b: string) =>
  `CASE json_extract(${b}.config,'$.source') WHEN 'slack' THEN '${SLACK_GROUP}'||json_extract(${b}.config,'$.teamId') ELSE json_extract(${b}.config,'$.apiKeyId') END`;
const NAME_OF = (b: string) =>
  `CASE json_extract(${b}.config,'$.source') WHEN 'slack' THEN json_extract(${b}.config,'$.teamName') ELSE json_extract(${b}.config,'$.apiKeyName') END`;

/**
 * The web app says with this header that it reads runs only. A web app request (they all send `x-linklog-rows`) without
 * it comes from a tab opened before FAC-638: its Settings page needs the costs this answer no longer has and would go
 * blank, but it does show an error. Remove once no such tab can still be open.
 */
const USAGE_HEADER = "x-linklog-usage";
const fromOldTab = (c: Context<AppEnv>) => !!c.req.header(ROWS_HEADER) && !c.req.header(USAGE_HEADER);

/**
 * The links window, this calendar month's (UTC) new Links and the month's runs per
 * feature, of the signed-in owner, read live. With PLAN_LIMITS=1, also the plan and what is used of it, which counts
 * differently (worker/quotas.ts): a link deleted since still counts, and a failed run does not.
 * With payments on (local and test environments only), also the subscription.
 * Duplicates create no Link and no job, so they never count. Links are hard-deleted, so a deleted
 * Link drops out of its month's count.
 * Each of the month's Links counts once, under what created it: addLinks writes a Link and its
 * extract batch with the same timestamp, so the creating batch is the one whose created_at equals
 * the Link's. A later batch that only re-queued the Link (an interrupted save) did not create it.
 * A creating batch labelled with an API key puts the Link under that key, one from Slack under its
 * workspace; any other, or none left, leaves it to Web. A key that still exists shows its current
 * name; a deleted one the name of its newest batch, marked "deleted"; a workspace the name stored
 * with its newest batch. A Revoked API key keeps its row. One statement groups the Links
 * by what created them: the group with no key is Web, and the month's total is the sum of the
 * groups, so they always add up.
 */
export const usageSummaryRoutes = new Hono<AppEnv>().get("/usage/summary", async (c) => {
  if (fromOldTab(c)) return json({ error: "Linklog was updated. Reload this page to see your usage." }, 409);
  const db = c.env.DB, userId = ownerOf(c), now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const [links, plan, payments, features, groups] = await Promise.all([
    windowUsage(db, `links:${userId}`, LIMITS.linksPerUser),
    planUsage(c.env, userId),
    paymentsOf(c.env, userId),
    monthUsage(db, userId, start, end),
    db
      .prepare(
        `SELECT s.key_id,count(*) n,max(k.id) listed,max(k.enabled) enabled,
                coalesce(max(k.name),(SELECT ${NAME_OF('b2')} FROM batches b2
                  WHERE b2.user_id=?1 AND b2.kind='extract' AND ${GROUP_OF('b2')}=s.key_id
                  ORDER BY b2.created_at DESC,b2.id DESC LIMIT 1)) name
         FROM (
           SELECT (SELECT ${GROUP_OF('b')} FROM jobs j JOIN batches b ON b.id=j.batch_id
                   WHERE j.link_id=l.id AND b.user_id=l.user_id AND b.kind='extract' AND b.created_at=l.created_at
                   ORDER BY b.id LIMIT 1) key_id
           FROM links l WHERE l.user_id=?1 AND l.created_at>=?2 AND l.created_at<?3
         ) s LEFT JOIN apikey k ON k.id=s.key_id AND k."referenceId"=?1
         GROUP BY s.key_id ORDER BY n DESC,s.key_id`,
      )
      .bind(userId, start, end)
      .all<{ key_id: string | null; name: string | null; n: number; listed: string | null; enabled: number | null }>(),
  ]);
  const slack = groups.results
    .filter((r) => r.key_id?.startsWith(SLACK_GROUP))
    .map((r) => ({ teamId: r.key_id!.slice(SLACK_GROUP.length), name: r.name ?? "", links: r.n }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.teamId.localeCompare(b.teamId));
  const apiKeys = groups.results.filter((r) => r.key_id !== null && !r.key_id.startsWith(SLACK_GROUP)).map((r) => ({ id: r.key_id!, name: r.name ?? "", links: r.n, status: !r.listed ? ("deleted" as const) : r.enabled === 1 ? ("active" as const) : ("revoked" as const) }));
  const web = groups.results.find((r) => r.key_id === null)?.n ?? 0;
  const body: Usage = {
    quotas: { links },
    ...(plan && { plan }),
    ...(payments && { payments }),
    month: { start, links: groups.results.reduce((sum, r) => sum + r.n, 0), web, apiKeys, slack, features },
  };
  return json(body);
});
