import type { Counts, Lens } from "../src/types";
import { parseLensDefinition } from "./store";

type LensRow = Pick<Lens, "id" | "type" | "threshold"> & { options: string };
type Row = Record<string, number | string>;

// The options of a multi lens whose probability in this result reaches the lens threshold: lensSelectedKeys, in SQL.
const SELECTED = "SELECT k.key FROM json_each(r.answer,'$.probabilities') k WHERE k.value>=?2 AND k.key IN (SELECT value FROM json_each(?3))";

/**
 * The numbers the sidebar, the rail and the lens header show, counted in D1 over the owner's whole library, so they
 * hold for links the list has not loaded. Every statement is scoped to the owner: links by user_id, tags through the
 * owner's links, results through the owner's lenses.
 *
 * A lens's results are counted by verdict as the lens header does: a noul lens as yes, unsure or no (`lensBucket`),
 * a choice lens by the chosen key, a multi lens by each option that reaches the threshold (`lensSelectedKeys`) or
 * "none". tests/counts.test.ts compares each with the shared functions.
 */
export async function libraryCounts(env: Env, userId: string): Promise<Counts> {
  const lenses = (await env.DB.prepare("SELECT id,type,threshold,options FROM lenses WHERE user_id=?").bind(userId).all<LensRow>()).results;
  const [totals, perTag, perLens, perVerdict, ...perOption] = await env.DB.batch<Row>([
    env.DB.prepare(
      'SELECT count(*) "all",coalesce(sum(NOT EXISTS (SELECT 1 FROM link_tags t WHERE t.link_id=links.id)),0) untagged,coalesce(sum(attention_kind IS NOT NULL),0) attention FROM links WHERE user_id=?',
    ).bind(userId),
    env.DB.prepare("SELECT t.tag_id id,count(*) n FROM link_tags t JOIN links l ON l.id=t.link_id WHERE l.user_id=? GROUP BY t.tag_id").bind(userId),
    env.DB.prepare("SELECT r.lens_id id,count(*) n FROM lens_results r JOIN lenses x ON x.id=r.lens_id WHERE x.user_id=? GROUP BY r.lens_id").bind(userId),
    env.DB.prepare(
      `SELECT r.lens_id id,CASE x.type
          WHEN 'noul' THEN CASE WHEN json_extract(r.answer,'$.noul')>=x.threshold THEN 'yes' WHEN json_extract(r.answer,'$.noul')>=0.5 THEN 'unsure' ELSE 'no' END
          ELSE json_extract(r.answer,'$.choice') END bucket,count(*) n
        FROM lens_results r JOIN lenses x ON x.id=r.lens_id WHERE x.user_id=? AND x.type IN ('noul','choice') GROUP BY r.lens_id,bucket`,
    ).bind(userId),
    ...lenses
      .filter((lens) => lens.type === "multi")
      .map((lens) => {
        const keys = JSON.stringify(parseLensDefinition(lens.type, lens.options).options.map((o) => o.key));
        return env.DB.prepare(
          `SELECT ?1 id,k.key bucket,count(*) n FROM lens_results r JOIN json_each(r.answer,'$.probabilities') k WHERE r.lens_id=?1 AND k.value>=?2 AND k.key IN (SELECT value FROM json_each(?3)) GROUP BY k.key
           UNION ALL SELECT ?1,'none',count(*) FROM lens_results r WHERE r.lens_id=?1 AND NOT EXISTS (${SELECTED})`,
        ).bind(lens.id, lens.threshold, keys);
      }),
  ]);
  const counts: Counts = {
    all: Number(totals!.results[0]!.all),
    untagged: Number(totals!.results[0]!.untagged),
    attention: Number(totals!.results[0]!.attention),
    tags: Object.fromEntries(perTag!.results.map((r) => [String(r.id), Number(r.n)])),
    lenses: Object.fromEntries(perLens!.results.map((r) => [String(r.id), { total: Number(r.n), buckets: {} }])),
  };
  for (const r of [...perVerdict!.results, ...perOption.flatMap((o) => o.results)]) {
    const n = Number(r.n);
    const lens = counts.lenses[String(r.id)];
    if (lens && n) lens.buckets[String(r.bucket)] = n;
  }
  return counts;
}
