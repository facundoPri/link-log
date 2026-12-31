import type { DomainCount, LensVerdict, LinkIds, LinkPage, SavedUrl } from "../src/types";
import { badRequest, notFound } from "./http/context";
import { matchSql, type Match } from "./search-index";
import { compactRows } from "./store";

/**
 * The library list, filtered and sorted on the server a page at a time (FAC-599 infinite scroll). It answers the same
 * links in the same order as the client's `filterLinks` (src/linkFilter.ts), which tests/paged-links.test.ts checks on
 * the perf seed, with one known difference: search folds case only for ASCII letters (SQLite's lower()).
 *
 * Order: newest first is `coalesce(last_saved_at,created_at) DESC, created_at DESC, id DESC`, the library's order and the
 * `links_user_last_saved` index. Oldest first flips only the first column, because the client sorts by that key with a
 * stable sort over the library's order, so links with the same key stay newest-created first.
 *
 * Every list a request sends (tags, domains, search words) is one JSON parameter read through json_each: D1 allows at
 * most 100 bound parameters. Search uses instr(), not LIKE, which remote D1 refuses past a 50-byte pattern.
 */

export const PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
/** The most ids "select all" gets in one answer. */
export const MAX_IDS = 10_000;
export const MAX_LOOKUP_URLS = 1000;
/** The most search words, tags and domains a list request may send, each: every word scans six columns and the tags of every link. */
export const MAX_LIST_ITEMS = 32;
const IDS_PER_LIST = 40_000;
/** URLs per lookup statement. */
const LOOKUP_GROUP = 200;

export type ListQuery = {
  words: string[];
  tags: string[];
  domains: string[];
  context: "any" | "with" | "without";
  view: { kind: "all" | "untagged" | "attention" } | { kind: "lens"; id: string };
  asc: boolean;
  /** Words its title or content has to have (worker/search-index.ts). */
  match?: Match;
  /** Only these links. */
  ids?: string[];
};
/** Where a page starts: the sort key, created_at and id of the last link of the page before. */
type Cursor = [key: string, createdAt: string, id: string];

function capped(items: string[], what: string) {
  if (items.length > MAX_LIST_ITEMS) throw badRequest(`Send at most ${MAX_LIST_ITEMS} ${what}.`);
  return items;
}
const list = (value: string | undefined, what: string) => capped((value ?? "").split(",").filter(Boolean), what);

const FILTER_PARAMS = ["q", "tags", "domain", "context", "view", "asc"];

/**
 * The filters of `GET /api/links` and `GET /api/links/ids`, from the request's query parameters; anything it does not
 * know is a 400, a parameter name included (`extra` names the endpoint's own, such as `limit` and `cursor`).
 */
export function listQuery(params: Record<string, string>, extra: readonly string[] = []): ListQuery {
  const unknown = Object.keys(params).find((name) => !FILTER_PARAMS.includes(name) && !extra.includes(name));
  if (unknown !== undefined) throw badRequest(`Unknown parameter: ${unknown}.`);
  const query = (name: string): string | undefined => params[name];
  const view = query("view") || "all";
  const context = query("context") || "any";
  const asc = query("asc") ?? "0";
  if (!["any", "with", "without"].includes(context)) throw badRequest("Unknown content filter.");
  if (asc !== "0" && asc !== "1") throw badRequest("asc is 0 or 1.");
  let parsedView: ListQuery["view"];
  if (view === "all" || view === "untagged" || view === "attention") parsedView = { kind: view };
  else if (view.startsWith("lens:") && view.length > 5) parsedView = { kind: "lens", id: view.slice(5) };
  else throw badRequest("Unknown view.");
  return {
    // As the client splits its search box: trimmed, on any whitespace.
    words: capped((query("q") ?? "").trim().split(/\s+/).filter(Boolean), "search words"),
    tags: list(query("tags"), "tags"),
    domains: list(query("domain"), "domains"),
    context: context as ListQuery["context"],
    view: parsedView,
    asc: asc === "1",
  };
}

export function pageSize(value: string | undefined) {
  if (value === undefined) return PAGE_SIZE;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(n >= 1 && n <= MAX_PAGE_SIZE)) throw badRequest(`limit is between 1 and ${MAX_PAGE_SIZE}.`);
  return n;
}

const encodeCursor = (cursor: Cursor) => btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function decodeCursor(value: string | undefined): Cursor | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
    if (Array.isArray(parsed) && parsed.length === 3 && parsed.every((v) => typeof v === "string")) return parsed as Cursor;
  } catch {}
  throw badRequest("Invalid cursor.");
}

const KEY = "coalesce(l.last_saved_at,l.created_at)";
// A word matches a link when it is in its title, description, domain, URL, original URL or one of its tags' names.
const found = (column: string) => `instr(lower(${column}),lower(w.value))>0`;
const WORD_MATCHES = `(${["l.title", "l.description", "l.domain", "l.url", "l.original_url"].map(found).join(" OR ")} OR EXISTS (SELECT 1 FROM link_tags t JOIN tags g ON g.id=t.tag_id WHERE t.link_id=l.id AND g.user_id=l.user_id AND ${found("g.name")}))`;

/** The WHERE clause of a list query and its parameters, owner first. */
function filters(userId: string, q: ListQuery) {
  const where = ["l.user_id=?"];
  const params: unknown[] = [userId];
  if (q.domains.length) where.push("l.domain IN (SELECT value FROM json_each(?))"), params.push(JSON.stringify(q.domains));
  if (q.context !== "any") where.push(`coalesce(l.content_key,'')${q.context === "with" ? "<>" : "="}''`);
  if (q.view.kind === "untagged") where.push("NOT EXISTS (SELECT 1 FROM link_tags t JOIN tags g ON g.id=t.tag_id WHERE t.link_id=l.id AND g.user_id=l.user_id)");
  if (q.view.kind === "attention") where.push("l.attention_kind IS NOT NULL");
  // A result the client cannot read (an answer that is not JSON) is not shown, so it does not count.
  if (q.view.kind === "lens") where.push("EXISTS (SELECT 1 FROM lens_results r WHERE r.link_id=l.id AND r.lens_id=? AND json_valid(r.answer))"), params.push(q.view.id);
  if (q.tags.length)
    where.push("NOT EXISTS (SELECT 1 FROM json_each(?) w WHERE NOT EXISTS (SELECT 1 FROM link_tags t JOIN tags g ON g.id=t.tag_id WHERE t.link_id=l.id AND t.tag_id=w.value AND g.user_id=l.user_id))"), params.push(JSON.stringify(q.tags));
  if (q.match) {
    const { sql, param } = matchSql(q.match);
    where.push(sql), params.push(param);
  }
  if (q.ids) {
    // Several lists, because D1 takes 2 MB in a parameter.
    const lists = Array.from({ length: Math.max(1, Math.ceil(q.ids.length / IDS_PER_LIST)) }, (_, i) => JSON.stringify(q.ids!.slice(i * IDS_PER_LIST, (i + 1) * IDS_PER_LIST)));
    where.push(`(${lists.map(() => "l.id IN (SELECT value FROM json_each(?))").join(" OR ")})`), params.push(...lists);
  }
  if (q.words.length) where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) w WHERE NOT ${WORD_MATCHES})`), params.push(JSON.stringify(q.words));
  return { where, params };
}

const orderBy = (asc: boolean) => `${KEY} ${asc ? "ASC" : "DESC"},l.created_at DESC,l.id DESC`;

/** A lens view names one of the owner's lenses; anything else is not found. */
async function assertOwnLens(db: D1Database, userId: string, q: ListQuery) {
  if (q.view.kind !== "lens") return;
  if (!(await db.prepare("SELECT 1 FROM lenses WHERE id=? AND user_id=?").bind(q.view.id, userId).first())) throw notFound();
}

/**
 * The ids of the matching links from `cursor` on, at most `limit`, and the count of every match on a first page (no
 * cursor; null after one, since it does not change between pages of the same query). A link inserted or moved
 * above the cursor (a new or re-saved link, newest first) is not in later pages; one that moves below it (oldest first)
 * comes again at its new place. A link that stays where it was is never repeated or skipped.
 */
async function matching(db: D1Database, userId: string, q: ListQuery, limit: number, cursor: Cursor | null) {
  await assertOwnLens(db, userId, q);
  const { where, params } = filters(userId, q);
  const after = cursor ? [`(${KEY} ${q.asc ? ">" : "<"} ? OR (${KEY}=? AND (l.created_at,l.id)<(?,?)))`] : [];
  const afterParams = cursor ? [cursor[0], cursor[0], cursor[1], cursor[2]] : [];
  // Looking for words reads all of the owner's, so the page and the count come from one pass.
  if (q.match && !cursor) {
    const { results } = await db.prepare(`WITH m AS MATERIALIZED (SELECT l.id,${KEY} k,l.created_at FROM links l WHERE ${where.join(" AND ")})
      SELECT id,k,created_at,(SELECT count(*) FROM m) n FROM m ORDER BY k ${q.asc ? "ASC" : "DESC"},created_at DESC,id DESC LIMIT ?`)
      .bind(...params, limit).all<{ id: string; k: string; created_at: string; n: number }>();
    return { rows: results, total: Number(results[0]?.n ?? 0) };
  }
  const [page, count] = await db.batch<{ id: string; k: string; created_at: string } | { n: number }>([
    db.prepare(`SELECT l.id,${KEY} k,l.created_at FROM links l WHERE ${[...where, ...after].join(" AND ")} ORDER BY ${orderBy(q.asc)} LIMIT ?`)
      .bind(...params, ...afterParams, limit),
    ...(cursor ? [] : [db.prepare(`SELECT count(*) n FROM links l WHERE ${where.join(" AND ")}`).bind(...params)]),
  ]);
  return { rows: page!.results as { id: string; k: string; created_at: string }[], total: count ? Number((count.results[0] as { n: number }).n) : null };
}

/** `GET /api/links`: one page of compact rows, the next page's cursor and the count of every match. */
export async function linkPage(env: Env, userId: string, q: ListQuery, limit: number, cursor: Cursor | null): Promise<LinkPage> {
  const { rows, total } = await matching(env.DB, userId, q, limit + 1, cursor);
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    links: await compactRows(env, userId, shown.map((r) => r.id)),
    next: rows.length > limit && last ? encodeCursor([last.k, last.created_at, last.id]) : null,
    total,
  };
}

/** `GET /api/links/ids`: what "select all" picks, in the list's order. */
export async function linkIds(env: Env, userId: string, q: ListQuery): Promise<LinkIds> {
  const { rows, total } = await matching(env.DB, userId, q, MAX_IDS, null);
  return { ids: rows.map((r) => r.id), total: total! };
}

/** `GET /api/lenses/:id/verdicts`: the owner's results for one of their lenses that the client can read. */
export async function lensVerdicts(env: Env, userId: string, lensId: string): Promise<LensVerdict[]> {
  if (!(await env.DB.prepare("SELECT 1 FROM lenses WHERE id=? AND user_id=?").bind(lensId, userId).first())) throw notFound();
  const rows = await env.DB
    .prepare("SELECT r.link_id,r.answer FROM lens_results r JOIN links l ON l.id=r.link_id WHERE r.lens_id=?1 AND l.user_id=?2 AND json_valid(r.answer) ORDER BY r.link_id")
    .bind(lensId, userId)
    .all<{ link_id: string; answer: string }>();
  return rows.results.map((r) => ({ link_id: r.link_id, answer: JSON.parse(r.answer) }));
}

/**
 * `GET /api/domains`: each domain of the library with its link count, most links first, then in the order the library
 * first shows it; its favicon is the first non-empty one in that order, or the first link's when none is.
 */
export async function domainCounts(env: Env, userId: string): Promise<DomainCount[]> {
  const rows = await env.DB.prepare(
    `WITH o AS (SELECT l.domain,l.favicon,row_number() OVER (ORDER BY ${orderBy(false)}) rn FROM links l WHERE l.user_id=?1),
      d AS (SELECT domain,favicon,rn,count(*) OVER w n,min(rn) OVER w first,
        first_value(favicon) OVER (PARTITION BY domain ORDER BY coalesce(favicon,'')='',rn) shown FROM o WINDOW w AS (PARTITION BY domain))
    SELECT domain name,n count,shown favicon FROM d WHERE rn=first ORDER BY n DESC,first`,
  ).bind(userId).all<DomainCount>();
  return rows.results.map((r) => ({ name: r.name, count: Number(r.count), favicon: r.favicon }));
}

/** `POST /api/links/lookup`: the owner's links saved under any of these URLs (as url or original_url). */
export async function savedUrls(env: Env, userId: string, body: Record<string, unknown>): Promise<SavedUrl[]> {
  const urls = body.urls;
  if (!Array.isArray(urls) || !urls.length || urls.length > MAX_LOOKUP_URLS || urls.some((u) => typeof u !== "string"))
    throw badRequest(`Look up between 1 and ${MAX_LOOKUP_URLS} URLs.`);
  const unique = [...new Set(urls as string[])];
  const groups = Array.from({ length: Math.ceil(unique.length / LOOKUP_GROUP) }, (_, i) => unique.slice(i * LOOKUP_GROUP, (i + 1) * LOOKUP_GROUP));
  const results = await env.DB.batch<SavedUrl>(groups.map((group) =>
    env.DB.prepare("SELECT id,url,original_url FROM links WHERE user_id=?1 AND (url IN (SELECT value FROM json_each(?2)) OR original_url IN (SELECT value FROM json_each(?2)))")
      .bind(userId, JSON.stringify(group))));
  const byId = new Map<string, SavedUrl>();
  for (const r of results.flatMap((r) => r.results)) byId.set(r.id, { id: r.id, url: r.url, original_url: r.original_url });
  return [...byId.values()];
}
