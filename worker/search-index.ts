import { errorDetail } from "./error-detail";
import { badRequest } from "./http/context";
import { contentKeyBelongs } from "./store";

// The words of every link, in plain D1 tables (migrations/0049_link_search.sql). The content lives in R2 and is written
// from several places, so none of them writes here: a trigger marks the link as pending, and this writes its words, from
// the cron and right before an assistant searches. It only reads `links` and R2, and each link is a transaction of its
// own: cut short, what was done stays and the rest is still pending. No model is involved.

/** The most characters of a link's content that can be searched. */
export const INDEXED_CHARS = 100_000;
/** Contents the cron indexes per run, for everyone. A library from before the index takes a few runs. */
const PER_RUN = 100;
/** Contents one search indexes first, for its owner. */
const PER_SEARCH = 20;
const AT_ONCE = 5;
/** Titles per call. They are short and already in D1. */
const TITLES = 2000, TITLES_PER_STATEMENT = 100;
/** Characters per row of link_words: at most 3 bytes each, so the row fits an INSERT of 100,000 bytes. */
export const PART_CHARS = 20_000;
/** Longer words, such as encoded data, are cut, here and in a query. */
const WORD_CHARS = 64;
const TITLE_WORDS_CHARS = 2000;

const WORD = /[\p{L}\p{N}\p{M}]+/gu;
/** Without case or accents. Only the accents that combine with a letter go: in other scripts a mark can be a vowel. A final sigma is a sigma, and ß is ss. */
const fold = (text: string) =>
  /^[\x00-\x7f]*$/.test(text) ? text.toLowerCase() : text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ς/g, "σ").replace(/ß/g, "ss").normalize("NFC");
const cut = (word: string) => (word.length > WORD_CHARS ? word.slice(0, WORD_CHARS).replace(/[\ud800-\udbff]$/, "") : word);
/** A text's different words, as they are stored and looked for. */
const wordsOf = (text: string) => [...new Set((fold(text).match(WORD) ?? []).map(cut))];
/** The part of a content that can be searched. Blank space doesn't count. */
const searchable = (content: string) => content.replace(/\s+/g, " ").slice(0, INDEXED_CHARS);

/** The words in rows of up to `max` characters. */
function parts(words: string[], max: number) {
  const rows: string[] = [];
  let row = " ";
  for (const word of words) {
    if (row.length + word.length + 1 > max) rows.push(row), (row = " ");
    row += `${word} `;
  }
  return row === " " ? rows : [...rows, row];
}

type Pending = { pending: number; link_id: string; user_id: string; content_key: string };
const ofOwner = (userId?: string) => (userId ? "l.user_id=?" : "l.user_id IS NOT NULL");

async function indexTitles(env: Env, userId?: string) {
  const { results } = await env.DB.prepare(`SELECT l.id,l.title FROM link_texts t JOIN links l ON l.id=t.link_id WHERE t.title_pending=1 AND ${ofOwner(userId)} LIMIT ${TITLES}`)
    .bind(...(userId ? [userId] : [])).all<{ id: string; title: string }>();
  const statements: D1PreparedStatement[] = [];
  while (results.length) {
    const rows = results.splice(0, TITLES_PER_STATEMENT).map((r) => ({ ...r, words: parts(wordsOf(r.title), TITLE_WORDS_CHARS)[0] ?? "" }));
    // Only while it is still the link's title.
    statements.push(env.DB.prepare(
      "UPDATE link_texts SET title=j.value->>'words',title_pending=0 FROM json_each(?) j JOIN links l ON l.id=j.value->>'id' AND l.title=j.value->>'title' WHERE link_texts.link_id=l.id",
    ).bind(JSON.stringify(rows)));
  }
  if (statements.length) await env.DB.batch(statements);
}

/** Indexes up to `limit` pending contents, of one owner or everyone. The newest first, and one that fails goes behind the others; returns how many did. */
async function indexPending(env: Env, limit: number, userId?: string) {
  const { results } = await env.DB.prepare(
    `SELECT t.pending,l.id link_id,l.user_id,l.content_key FROM link_texts t JOIN links l ON l.id=t.link_id
      WHERE t.pending>0 AND l.content_key IS NOT NULL AND ${ofOwner(userId)} ORDER BY t.pending,l.created_at DESC LIMIT ?`,
  ).bind(...(userId ? [userId] : []), limit).all<Pending>();
  let failed = 0;
  const work = async () => {
    for (let row = results.shift(); row; row = results.shift()) {
      try {
        const object = contentKeyBelongs(row.content_key, row.user_id, row.link_id) ? await env.CONTENT.get(row.content_key) : null;
        // A missing file is indexed as empty: there is nothing to wait for.
        const words = object ? wordsOf(searchable(await object.text())) : [];
        // Only if this is still the link's content; a newer one left it pending for the next time.
        const current = "EXISTS (SELECT 1 FROM links WHERE id=?1 AND content_key=?2)";
        await env.DB.batch([
          env.DB.prepare(`DELETE FROM link_words WHERE link_id=?1 AND ${current}`).bind(row.link_id, row.content_key),
          ...parts(words, PART_CHARS).map((text, part) =>
            env.DB.prepare(`INSERT INTO link_words(link_id,part,words) SELECT ?1,?3,?4 WHERE ${current}`).bind(row.link_id, row.content_key, part, text)),
          env.DB.prepare(`UPDATE link_texts SET pending=0 WHERE link_id=?1 AND ${current}`).bind(row.link_id, row.content_key),
        ]);
      } catch (error) {
        failed++;
        console.error(JSON.stringify({ event: "link_index_failed", link_id: row.link_id, detail: errorDetail(error) }));
        // Unless a newer content put it first again.
        await env.DB.prepare("UPDATE link_texts SET pending=pending+1 WHERE link_id=? AND pending=?").bind(row.link_id, row.pending).run().catch(() => {});
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return failed;
}

/** The cron's part. A failure is thrown at the end, so it becomes an alert. */
export async function indexContents(env: Env) {
  await indexTitles(env);
  const failed = await indexPending(env, PER_RUN);
  if (failed) throw new Error(`Could not index the content of ${failed} links.`);
}

export type SearchIn = "title" | "content" | "both";

/** Indexes what a search of this owner needs, up to a point, and returns how many of their links are left. */
export async function indexOwner(env: Env, userId: string, where: SearchIn) {
  if (where !== "content") await indexTitles(env, userId);
  if (where !== "title") await indexPending(env, PER_SEARCH, userId);
  const left = [...(where !== "content" ? ["t.title_pending=1"] : []), ...(where !== "title" ? ["(t.pending>0 AND l.content_key IS NOT NULL)"] : [])];
  const row = await env.DB.prepare(`SELECT count(*) n FROM link_texts t JOIN links l ON l.id=t.link_id WHERE (${left.join(" OR ")}) AND l.user_id=?`).bind(userId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** What to look for in the words of a link: each of these pieces of text, in its title, its content or either. */
export type Match = { in: SearchIn; find: string[] };
const MAX_WORDS = 32;
/** One or two Latin letters or digits: as the start of a word they match nearly every link, which is no use. */
const isShort = (word: string) => /^[\p{Script=Latin}\p{N}]{1,2}$/u.test(word);

/**
 * What someone typed as what to look for: every word, each as the start of a word of the text, or the whole word if it is
 * a short one. Something typed together, such as node.js, is its words, and only the last one can be a start. It is
 * compared as text, so nothing in it is syntax. Null when there is nothing to search for.
 */
export function matchOf(query: string, where: SearchIn): Match | null {
  const typed = query.split(/\s+/).filter(Boolean);
  if (!typed.length) return null;
  const find = new Set(typed.flatMap((t) => (fold(t).match(WORD) ?? []).map(cut).map((word, i, all) => ` ${word}${i < all.length - 1 || isShort(word) ? " " : ""}`)));
  if (!find.size) throw badRequest("Search for at least one letter or a number.");
  if (find.size > MAX_WORDS) throw badRequest(`Search for at most ${MAX_WORDS} words.`);
  // The longest are the rarest: the first one that is missing settles a link.
  return { in: where, find: [...find].sort((a, b) => b.length - a.length) };
}

/** The SQL condition, over `links l`, for a link to match, and its parameter. */
export function matchSql({ in: where, find }: Match) {
  const title = "EXISTS (SELECT 1 FROM link_texts t WHERE t.link_id=l.id AND instr(t.title,w.value)>0)";
  const content = "EXISTS (SELECT 1 FROM link_words p WHERE p.link_id=l.id AND instr(p.words,w.value)>0)";
  return { sql: `NOT EXISTS (SELECT 1 FROM json_each(?) w WHERE NOT (${where === "title" ? title : where === "content" ? content : `${title} OR ${content}`}))`, param: JSON.stringify(find) };
}

const SNIPPET_BEFORE = 100;
/** The text around the first word that matches, from the start of a word. */
export function snippetOf(content: string, find: string[], max: number) {
  const text = searchable(content);
  for (const { 0: word, index } of text.matchAll(WORD)) {
    const stored = ` ${cut(fold(word))} `;
    if (!find.some((f) => stored.startsWith(f))) continue;
    const from = index <= SNIPPET_BEFORE ? 0 : Math.min(index, text.indexOf(" ", index - SNIPPET_BEFORE) + 1);
    const end = from + max - 2;
    return `${from ? "…" : ""}${text.slice(from, end).toWellFormed().trim()}${end < text.length ? "…" : ""}`;
  }
  return null;
}

/** The snippets of these links of the owner whose content matches, by link id, read from the content itself. */
export async function snippets(env: Env, userId: string, find: string[], linkIds: string[], max: number) {
  const { results } = await env.DB.prepare(
    `SELECT l.id,l.content_key key FROM links l WHERE l.user_id=?1 AND l.id IN (SELECT value FROM json_each(?2)) AND l.content_key IS NOT NULL
      AND EXISTS (SELECT 1 FROM link_words p JOIN json_each(?3) w ON instr(p.words,w.value)>0 WHERE p.link_id=l.id)`,
  ).bind(userId, JSON.stringify(linkIds), JSON.stringify(find)).all<{ id: string; key: string }>();
  const found = new Map<string, string>();
  const work = async () => {
    for (let row = results.shift(); row; row = results.shift()) {
      try {
        const object = contentKeyBelongs(row.key, userId, row.id) ? await env.CONTENT.get(row.key) : null;
        const snippet = object && snippetOf(await object.text(), find, max);
        if (snippet) found.set(row.id, snippet);
      } catch (error) {
        // A snippet is a help to choose: without it the link is still an answer.
        console.warn(JSON.stringify({ event: "link_snippet_failed", link_id: row.id, detail: errorDetail(error) }));
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return found;
}
