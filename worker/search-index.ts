import { errorDetail } from "./error-detail";
import { badRequest } from "./http/context";
import { contentKeyBelongs } from "./store";

// The text of every link's content, in D1's full-text index (migrations/0049_link_search.sql). The content lives in R2
// and is written from several places, so none of them writes here: a trigger marks the link as pending, and this copies
// the text, from the cron and right before an assistant searches. No model is involved.

/** The most characters of a link's content that can be searched. The text is in D1 twice (as it is and as the index), and D1 holds 10 GB for everyone. */
export const INDEXED_CHARS = 100_000;
/** Links the cron indexes per run, for everyone. A library from before the index takes a few runs. */
const PER_RUN = 100;
/** Links one search indexes first, for its owner. */
const PER_SEARCH = 20;
const AT_ONCE = 5;

type Pending = { id: number; pending: number; link_id: string; user_id: string; content_key: string };

/** Indexes up to `limit` pending links, of one owner or everyone. One that fails goes behind the others; returns how many did. */
async function indexPending(env: Env, limit: number, userId?: string) {
  const { results } = await env.DB.prepare(
    `SELECT t.id,t.pending,l.id link_id,l.user_id,l.content_key FROM link_texts t JOIN links l ON l.id=t.link_id
      WHERE t.pending>0 AND l.content_key IS NOT NULL AND ${userId ? "l.user_id=?" : "l.user_id IS NOT NULL"} ORDER BY t.pending,t.id LIMIT ?`,
  ).bind(...(userId ? [userId] : []), limit).all<Pending>();
  let failed = 0;
  const work = async () => {
    for (let row = results.shift(); row; row = results.shift()) {
      try {
        const object = contentKeyBelongs(row.content_key, row.user_id, row.link_id) ? await env.CONTENT.get(row.content_key) : null;
        // A missing file is indexed as empty: there is nothing to wait for.
        const text = object ? (await object.text()).replace(/\s+/g, " ").slice(0, INDEXED_CHARS) : "";
        // Only if this is still the link's content; a newer one left it pending for the next time.
        const current = "EXISTS (SELECT 1 FROM links WHERE id=? AND content_key=?)";
        await env.DB.batch([
          env.DB.prepare(`UPDATE link_search SET content=? WHERE rowid=? AND ${current}`).bind(text, row.id, row.link_id, row.content_key),
          env.DB.prepare(`UPDATE link_texts SET pending=0 WHERE id=? AND ${current}`).bind(row.id, row.link_id, row.content_key),
        ]);
      } catch (error) {
        failed++;
        console.error(JSON.stringify({ event: "link_index_failed", link_id: row.link_id, detail: errorDetail(error) }));
        // Unless a newer content put it first again.
        await env.DB.prepare("UPDATE link_texts SET pending=pending+1 WHERE id=? AND pending=?").bind(row.id, row.pending).run().catch(() => {});
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return failed;
}

/** The cron's part. A failure is thrown at the end, so it becomes an alert. */
export async function indexContents(env: Env) {
  const failed = await indexPending(env, PER_RUN);
  if (failed) throw new Error(`Could not index the content of ${failed} links.`);
}

/** Indexes what an owner has pending, up to a point, and returns how many of their links are left. */
export async function indexOwner(env: Env, userId: string) {
  await indexPending(env, PER_SEARCH, userId);
  const row = await env.DB.prepare("SELECT count(*) n FROM link_texts t JOIN links l ON l.id=t.link_id WHERE t.pending>0 AND l.content_key IS NOT NULL AND l.user_id=?")
    .bind(userId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export type SearchIn = "title" | "content" | "both";
const MAX_WORDS = 32;

/** One or two Latin letters or digits: as the start of a word they match nearly every link, which is slow and no use. */
const isShort = (word: string) => /^[\p{Script=Latin}\p{N}]{1,2}$/u.test(word.replace(/[^\p{L}\p{N}]/gu, ""));

/**
 * The full-text query for what someone typed: every word, each as the start of a word of the text, unless it is a
 * short one, which has to be the whole word. A word goes in as a quoted string, so nothing in it is search syntax.
 * Null when there is nothing to search for.
 */
export function matchOf(query: string, where: SearchIn) {
  const typed = query.replace(/[\p{Cc}\p{Cs}]/gu, " ").split(/\s+/).filter(Boolean);
  if (!typed.length) return null;
  // The index drops punctuation, so a "word" made only of it would match nothing.
  const words = typed.filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (!words.length) throw badRequest("Search for at least one letter or a number.");
  if (words.length > MAX_WORDS) throw badRequest(`Search for at most ${MAX_WORDS} words.`);
  return `{${where === "both" ? "title content" : where}} : (${words.map((w) => `"${w.replaceAll('"', '""')}"${isShort(w) ? "" : " *"}`).join(" AND ")})`;
}

/** The words around the match in the content of these links of the owner, by link id. */
export async function snippets(db: D1Database, userId: string, match: string, linkIds: string[]) {
  const { results } = await db.prepare(
    `SELECT t.link_id,substr(snippet(link_search,1,'','','…',40),1,2000) text FROM link_search JOIN link_texts t ON t.id=link_search.rowid JOIN links l ON l.id=t.link_id
      WHERE link_search MATCH ?1 AND l.user_id=?2 AND l.id IN (SELECT value FROM json_each(?3))`,
  ).bind(match, userId, JSON.stringify(linkIds)).all<{ link_id: string; text: string }>();
  return new Map(results.map((r) => [r.link_id, r.text]));
}
