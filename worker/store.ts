import type {
  LibraryPatch,
  Link,
  Tag,
  Evaluation,
  Batch,
  Lens,
  LensResult,
  BatchUsage,
  MediaItem,
} from "../src/types";
import { AI_UNKNOWN_COST_CALLS, AI_USD, OCR_USAGE_COLUMNS } from "./usage";
import { fixtureJevAllowed } from "./config";
import { badRequest, ownerOf, type AppContext } from "./http/context";
import { browserRunAvailable } from "./adapters/browser-run";
export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** What a validator names: the quoted hash `"abc"`, with or without the `W/` a proxy adds when it recompresses. */
const matches = (header: string | undefined, etag: string) =>
  !!header && (header.trim() === "*" || header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag));

/**
 * A read the page repeats (the library, the counts, a batch's jobs, the active batches), answered with an ETag: a hash
 * of the body. The browser keeps the body, asks again with the ETag, and gets a 304 with no body while nothing changed.
 * `no-cache` makes it ask every time and `private` keeps it out of shared caches, so it never serves stale data and
 * is never shared across accounts. The Worker still reads the data to hash it; what the 304 saves is the download.
 */
export async function revalidated(c: AppContext, body: unknown) {
  const text = JSON.stringify(body);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const etag = `"${Array.from(digest.subarray(0, 12), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
  const headers = { ETag: etag, "Cache-Control": "private, no-cache" };
  if (matches(c.req.header("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  return new Response(text, { headers: { ...headers, "Content-Type": "application/json" } });
}
export function capabilities(env: Env) {
  const provider = env.JEV_PROVIDER || "cloudflare";
  return {
    provider,
    markdown: browserRunAvailable(env),
    jev:
      provider === "typesafe"
        ? !!env.TYPESAFE_API_KEY
        : provider === "fixture"
          ? fixtureJevAllowed(env)
          : !!env.AI,
  };
}
/**
 * The batches with a job on these links that is still active or settled since `since`: the ones whose counters a
 * write on those links moved (a cancel settles jobs and starts the ones waiting behind them, in other batches too).
 */
export async function batchesTouching(db: D1Database, linkIds: string[], since: string) {
  if (!linkIds.length) return [];
  const rows = await db
    .prepare("SELECT DISTINCT batch_id FROM jobs WHERE link_id IN (SELECT value FROM json_each(?)) AND (status IN ('queued','running','waiting') OR completed_at>=?)")
    .bind(JSON.stringify(linkIds), since)
    .all<{ batch_id: string }>();
  return rows.results.map((r) => r.batch_id);
}

/** The most batches a poll names, and the most links a reload asks for, in one request. */
export const NAMED_BATCHES = 30;
export const RELOADED_LINKS = 100;

/**
 * The owner's batches with a queued, running or waiting job, plus the ones the page names in `named` whatever their
 * state, so a batch that just finished reports its final counters. The rows are the library's (`read`).
 */
export async function activeBatches(env: Env, userId: string, named: string[]) {
  const active = await env.DB
    .prepare("SELECT b.id FROM batches b WHERE b.user_id=? AND EXISTS (SELECT 1 FROM jobs j WHERE j.batch_id=b.id AND j.status IN ('queued','running','waiting'))")
    .bind(userId)
    .all<{ id: string }>();
  const ids = [...new Set([...active.results.map((r) => r.id), ...named.slice(0, NAMED_BATCHES)])];
  return (await read(env, userId, { links: [], batches: ids, tags: false, lenses: false })).batches;
}

/** What a write touched: the links it changed or removed, and whether it changed the tag or lens lists or these batches. */
export type Touched = { links?: string[]; tags?: boolean; lenses?: boolean; batches?: string[] };
export const PATCH_HEADER = "x-linklog-patch";

/**
 * The library, whole (`only` unset) or limited to some of its rows (`only`): the links with these ids, the batches
 * with these ids, and the tag and lens lists when asked for. Every query is scoped to the owner directly or through
 * an owned link/batch; ids are one JSON parameter, because D1 allows at most 100 bound parameters.
 */
async function read(env: Env, userId: string, only?: { links: string[]; batches: string[]; tags: boolean; lenses: boolean }) {
  const empty = { results: [] as never[] };
  const bind = (statement: D1PreparedStatement, ids: string[] | undefined) =>
    ids && only ? statement.bind(userId, JSON.stringify(ids)) : statement.bind(userId);
  const linkIds = only?.links;
  const ownedLinks = `SELECT id FROM links WHERE user_id=?1${linkIds ? " AND id IN (SELECT value FROM json_each(?2))" : ""}`;
  const batchFilter = only ? " AND b.id IN (SELECT value FROM json_each(?2))" : "";
  const usageFilter = only ? " AND batch_id IN (SELECT value FROM json_each(?2))" : "";
  const noLinks = only && !only.links.length;
  const noBatches = only && !only.batches.length;
  const [links, tags, joins, evaluations, batches, lensRows, lensResults, usageRows, mediaRows, hiddenRows] =
    await Promise.all([
    noLinks ? empty : bind(env.DB.prepare(`SELECT l.*,EXISTS (SELECT 1 FROM jobs pj WHERE pj.link_id=l.id AND pj.status='done' AND pj.content_source='preview' AND (pj.batch_id IN (SELECT batch_id FROM tag_evaluations WHERE link_id=l.id) OR pj.batch_id IN (SELECT batch_id FROM lens_results WHERE link_id=l.id))) metadata_evaluated,(SELECT b.kind FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.link_id=l.id AND j.status IN ('queued','running','waiting') ORDER BY j.status='waiting',j.created_at LIMIT 1) active_kind FROM links l WHERE user_id=?1${linkIds ? " AND id IN (SELECT value FROM json_each(?2))" : ""} ORDER BY coalesce(last_saved_at,created_at) DESC,created_at DESC,id DESC`), linkIds).all<
      Link & { metadata_started_at: string | null; user_id?: string; active_kind: string | null }
    >(),
    !only || only.tags || !noLinks ? env.DB.prepare(
      "SELECT id,name,description,threshold,version FROM tags WHERE user_id=?1 ORDER BY name COLLATE NOCASE",
    ).bind(userId).all<Tag>() : empty,
    noLinks ? empty : bind(env.DB.prepare(`SELECT * FROM link_tags WHERE link_id IN (${ownedLinks})`), linkIds).all<{
      link_id: string;
      tag_id: string;
      origin: "manual" | "auto";
    }>(),
    noLinks ? empty : bind(env.DB.prepare(`SELECT * FROM tag_evaluations WHERE link_id IN (${ownedLinks})`), linkIds).all<
      Evaluation & { link_id: string }
    >(),
    noBatches ? empty : bind(env.DB.prepare(
      // The library lists only the 30 newest batches (see Library in GLOSSARY.md).
      `SELECT b.id,b.kind,b.config,b.created_at,count(j.id) total,coalesce(sum(j.status='done'),0) done,coalesce(sum(j.status='failed' AND j.step IS NOT 'Cancelled'),0) failed,coalesce(sum(j.status='failed' AND j.step IS NOT 'Cancelled' AND j.link_id IS NOT NULL),0) retryable_failed,coalesce(sum(j.status='failed' AND j.step IS 'Cancelled'),0) cancelled,coalesce(sum(j.status IN ('queued','running','waiting')),0) active,coalesce(sum(j.status='waiting'),0) waiting FROM batches b LEFT JOIN jobs j ON j.batch_id=b.id WHERE b.user_id=?1${batchFilter} GROUP BY b.id HAVING count(j.id)>0 ORDER BY b.created_at DESC${only ? "" : " LIMIT 30"}`,
    ), only?.batches).all<Batch>(),
    !only || only.lenses ? env.DB.prepare("SELECT id,name,type,question,options,threshold,version,created_at,scope FROM lenses WHERE user_id=?1 ORDER BY name COLLATE NOCASE").bind(userId).all<
      Omit<Lens, "options" | "levels"> & { options: string }
    >() : empty,
    noLinks ? empty : bind(env.DB.prepare(`SELECT * FROM lens_results WHERE link_id IN (${ownedLinks})`), linkIds).all<
      Omit<LensResult, "answer"> & { link_id: string; answer: string }
    >(),
    noBatches ? empty : bind(env.DB.prepare(
      `SELECT batch_id,sum(input_tokens) input_tokens,sum(output_tokens) output_tokens,sum(browser_ms) browser_ms,max(model) model,${AI_USD} usd,${AI_UNKNOWN_COST_CALLS} unknown_cost_calls,${OCR_USAGE_COLUMNS} FROM usage_events WHERE user_id=?1 AND status IN ('done','failed')${usageFilter} GROUP BY batch_id`,
    ), only?.batches).all<{
      batch_id: string;
      input_tokens: number | null;
      output_tokens: number | null;
      browser_ms: number | null;
      model: string | null;
      usd: number | null;
      unknown_cost_calls: number;
      ocr_images: number;
      ocr_input_tokens: number | null;
      ocr_output_tokens: number | null;
      ocr_model: string | null;
    }>(),
    noLinks ? empty : bind(env.DB.prepare(`SELECT link_id,media_key,position,kind,url,preview_url,ocr_state,ocr_text,ocr_error,ocr_model FROM media_items WHERE link_id IN (${ownedLinks}) ORDER BY position`), linkIds).all<MediaItem & {link_id: string}>(),
    noLinks ? empty : bind(env.DB.prepare(`SELECT link_id,url FROM hidden_related_links WHERE link_id IN (${ownedLinks}) ORDER BY hidden_at`), linkIds).all<{link_id: string; url: string}>(),
  ]);
  const hiddenByLink = new Map<string, string[]>();
  for (const row of hiddenRows.results)
    hiddenByLink.set(row.link_id, [...(hiddenByLink.get(row.link_id) || []), row.url]);
  const mediaByLink = new Map<string, MediaItem[]>();
  for (const { link_id, ...media } of mediaRows.results)
    mediaByLink.set(link_id, [...(mediaByLink.get(link_id) || []), media]);
  const usageByBatch = new Map<string, BatchUsage>();
  for (const row of usageRows.results) {
    let u = usageByBatch.get(row.batch_id);
    if (!u)
      usageByBatch.set(
        row.batch_id,
        (u = {
          input_tokens: 0,
          output_tokens: 0,
          browser_ms: 0,
          model: null,
          usd: null,
          unknown_cost_calls: 0,
          ocr: null,
        }),
      );
    u.input_tokens += row.input_tokens ?? 0;
    u.output_tokens += row.output_tokens ?? 0;
    u.browser_ms += row.browser_ms ?? 0;
    u.model ??= row.model;
    if (row.usd !== null) u.usd = (u.usd ?? 0) + row.usd;
    u.unknown_cost_calls += row.unknown_cost_calls;
    if (row.ocr_images) u.ocr = {
      images: row.ocr_images,
      input_tokens: row.ocr_input_tokens ?? 0,
      output_tokens: row.ocr_output_tokens ?? 0,
      model: row.ocr_model,
    };
  }
  const tagsById = new Map(tags.results.map((t) => [t.id, t]));
  const membership = new Map<string, Tag[]>();
  for (const j of joins.results) {
    const tag = tagsById.get(j.tag_id);
    if (tag)
      membership.set(j.link_id, [
        ...(membership.get(j.link_id) || []),
        { ...tag, origin: j.origin },
      ]);
  }
  const scores = new Map<string, Evaluation[]>();
  for (const e of evaluations.results)
    scores.set(e.link_id, [...(scores.get(e.link_id) || []), e]);
  const lenses: Lens[] = lensRows.results.map((row) => ({
    ...row,
    ...parseLensDefinition(row.type, row.options),
  }));
  const lensByLink = new Map<string, LensResult[]>();
  for (const r of lensResults.results) {
    let answer: LensResult["answer"] | null = null;
    try {
      answer = JSON.parse(r.answer);
    } catch {}
    if (!answer) continue;
    const { link_id, answer: _raw, ...rest } = r;
    lensByLink.set(link_id, [
      ...(lensByLink.get(link_id) || []),
      { ...rest, answer },
    ]);
  }
  const rows = links.results.map(({ user_id: _owner, active_kind, ...l }) => ({
    ...l,
    processing: !!active_kind,
    previewing: active_kind === "preview" || (l.status === "pending" && active_kind === "extract"),
    tags: membership.get(l.id) || [],
    evaluations: scores.get(l.id) || [],
    lens_results: lensByLink.get(l.id) || [],
    media: mediaByLink.get(l.id) || [],
    hidden_related_urls: hiddenByLink.get(l.id) || [],
  }));
  return {
    links: rows,
    tags: tags.results,
    lenses,
    batches: batches.results.map((b) => ({
      ...b,
      usage: usageByBatch.get(b.id) ?? null,
    })),
  };
}

/** The whole library: what `GET /api/library` answers, and what a client that does not ask for a patch gets. */
export async function library(env: Env, userId: string) {
  return { ...(await read(env, userId)), capabilities: capabilities(env) };
}

/**
 * The rows a write touched, as the client merges them (`mergePatch`): every touched link that still exists as a full
 * row, the ids that no longer exist as `removed`, and the tag list, lens list and touched batches only when the write
 * changed them. The queries are the library's, narrowed to those ids.
 */
export async function libraryPatch(env: Env, userId: string, touched: Touched): Promise<LibraryPatch> {
  const ids = [...new Set(touched.links ?? [])];
  const batches = [...new Set(touched.batches ?? [])];
  const rows = await read(env, userId, { links: ids, batches, tags: !!touched.tags, lenses: !!touched.lenses });
  const found = new Set(rows.links.map((l) => l.id));
  return {
    links: rows.links,
    removed: ids.filter((id) => !found.has(id)),
    ...(touched.tags && { tags: rows.tags }),
    ...(touched.lenses && { lenses: rows.lenses }),
    ...(batches.length && { batches: rows.batches }),
  };
}

/**
 * A write's answer. A request that sends `x-linklog-patch` (the current bundle) gets the rows the write touched;
 * one without it (a tab still running the previous bundle, which replaces its cache with whatever a write returns)
 * gets the whole library as before. `extra` holds the fields a caller reads besides the rows.
 */
export async function libraryReply(c: AppContext, touched: Touched, extra: Record<string, unknown> = {}, status = 200) {
  const env = c.env, userId = ownerOf(c);
  const body = c.req.header(PATCH_HEADER) ? await libraryPatch(env, userId, touched) : await library(env, userId);
  return json({ ...body, ...extra }, status);
}
export type OwnedLink = Link & { user_id: string; content_details?: string | null };
/** The only way handlers load a link by ID: a foreign or legacy (unassigned) ID reads as missing. */
export function getOwnedLink(db: D1Database, userId: string, id: string) {
  return db.prepare("SELECT * FROM links WHERE id=? AND user_id=?").bind(id, userId).first<OwnedLink>();
}
/** R2 prefix for new content. Legacy objects keep `links/<id>/`; reads always go through the owned row. */
export const contentPrefix = (userId: string, linkId: string) => `users/${userId}/links/${linkId}/`;
export function contentKeyBelongs(key: string, userId: string, linkId: string) {
  return key.startsWith(contentPrefix(userId, linkId)) || key.startsWith(`links/${linkId}/`);
}
export function parseLensDefinition(
  _type: Lens["type"],
  raw: string,
): Pick<Lens, "options" | "levels" | "criteria"> {
  const out: Pick<Lens, "options" | "levels" | "criteria"> = {
    options: [],
    levels: [],
    criteria: { yes: "", no: "" },
  };
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(raw);
  } catch {}
  if (Array.isArray(parsed)) {
    // legacy score shape: ordered string[]
    out.levels = parsed.map((l) => ({ label: String(l), description: "" }));
    return out;
  }
  if (!parsed || typeof parsed !== "object") return out;
  const o = parsed as Record<string, unknown>;
  if (Array.isArray(o.options)) {
    out.options = (o.options as Record<string, unknown>[]).map((p) => ({
      key: String(p.key),
      label: String(p.label ?? p.key),
      description: typeof p.description === "string" ? p.description : "",
    }));
  } else {
    // legacy choice shape: flat Record<key, label>
    const entries = Object.entries(o).filter(
      ([k, v]) =>
        typeof v === "string" &&
        !["options", "levels", "criteria"].includes(k),
    );
    if (entries.length)
      out.options = entries.map(([key, label]) => ({
        key,
        label: key === "other" ? "Other" : String(label),
        description: "",
      }));
  }
  if (Array.isArray(o.levels))
    out.levels = (o.levels as Record<string, unknown>[]).map((l) => ({
      label: String(l.label ?? ""),
      description: typeof l.description === "string" ? l.description : "",
    }));
  if (o.criteria && typeof o.criteria === "object") {
    const c = o.criteria as Record<string, unknown>;
    out.criteria = {
      yes: typeof c.yes === "string" ? c.yes : "",
      no: typeof c.no === "string" ? c.no : "",
    };
  }
  return out;
}
export function text(value: unknown, max = 1000) {
  if (typeof value !== "string" || value.trim().length > max)
    throw badRequest("Invalid or too-long text.");
  return value.trim();
}
export function threshold(value: unknown) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  )
    throw badRequest("The threshold must be between 0 and 100%.");
  return value;
}
