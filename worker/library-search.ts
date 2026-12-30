import { filterActive, lensBucket, lensSelectedKeys, matchesLensFilter, type LensFilter } from "@linklog/browser-protocol";
import type { Answer, Lens } from "../src/types";
import { domainOf } from "../src/url";
import { badRequest } from "./http/context";
import { libraryCounts } from "./counts";
import { decodeCursor, domainCounts, lensVerdicts, linkPage } from "./link-list";
import { indexOwner, matchOf, snippets, type SearchIn } from "./search-index";
import { parseLensDefinition } from "./store";

// Reading a library for an assistant: a full-text search with filters by name, and the filters there are. It only
// reads: a name that does not exist is an error, never a new tag or lens, and only results a lens already has count.

export const MAX_RESULTS = 50;
const TITLE_CHARS = 300, SUMMARY_CHARS = 300, SNIPPET_CHARS = 400, QUESTION_CHARS = 300;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).toWellFormed()}…` : text);
const WHERE_NAMES = "list_filters has the ones there are.";
const VERDICTS = [["yes", "Yes"], ["unsure", "Unsure"], ["no", "No"]] as const;

type LibraryLens = Pick<Lens, "id" | "name" | "type" | "question" | "threshold" | "options" | "levels">;

/** The lenses that evaluate saved links. */
async function libraryLenses(db: D1Database, userId: string): Promise<LibraryLens[]> {
  const { results } = await db.prepare("SELECT id,name,type,question,threshold,options FROM lenses WHERE user_id=? AND scope='library' ORDER BY name COLLATE NOCASE")
    .bind(userId).all<Omit<LibraryLens, "options" | "levels"> & { options: string }>();
  return results.map((r) => ({ ...r, ...parseLensDefinition(r.type, r.options) }));
}
const libraryTags = async (db: D1Database, userId: string) =>
  (await db.prepare("SELECT id,name FROM tags WHERE user_id=? ORDER BY name COLLATE NOCASE").bind(userId).all<{ id: string; name: string }>()).results;

/** What a lens can answer, as `values` in a filter; a score lens is filtered by its minimum instead. */
function valuesOf(lens: LibraryLens): { value: string; label: string }[] {
  if (lens.type === "noul") return VERDICTS.map(([value, label]) => ({ value, label }));
  const options = lens.options.map((o) => ({ value: o.key, label: o.label }));
  return lens.type === "multi" ? [...options, { value: "none", label: "None of them" }] : lens.type === "choice" ? options : [];
}

/** A name as list_filters gives it, or else without case. */
function byName<T extends { name: string }>(items: T[], name: string, what: string): T {
  const exact = name.trim(), wanted = exact.toLowerCase();
  // Exact first: the database only ignores the case of A to Z, so "Árbol" and "árbol" can both exist.
  const found = items.find((i) => i.name === exact) ?? items.find((i) => i.name.toLowerCase() === wanted);
  if (!found) throw badRequest(`No ${what} called "${clip(name, 100)}". ${WHERE_NAMES}`);
  return found;
}

function domainInput(value: string) {
  const text = value.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (url.hostname.includes(".") && !/\s/.test(text)) return domainOf(url.href);
  } catch {}
  throw badRequest(`"${clip(value, 100)}" is not a domain. Send one like example.com.`);
}

export type LensQuery = { lens: string; values?: string[]; minScore?: number };
type ActiveLens = { lens: LibraryLens; filter: LensFilter };

function lensFilter(lenses: LibraryLens[], q: LensQuery): ActiveLens {
  const lens = byName(lenses, q.lens, "lens");
  if (lens.type === "score") {
    if (q.values) throw badRequest(`"${lens.name}" gives a score: filter it with minScore, not values.`);
  } else {
    if (q.minScore !== undefined) throw badRequest(`"${lens.name}" gives no score: filter it with values, not minScore.`);
    const known = valuesOf(lens).map((v) => v.value);
    const wrong = q.values?.find((v) => !known.includes(v));
    if (wrong !== undefined) throw badRequest(`"${lens.name}" has no value "${clip(wrong, 100)}". It has: ${known.join(", ")}.`);
  }
  return { lens, filter: { lensId: lens.id, keys: q.values ?? [], minLevel: q.minScore ?? null } };
}

function verdictOf(lens: LibraryLens, answer: Answer) {
  if (answer.type === "score") return { lens: lens.name, score: answer.score };
  if (answer.type !== "multi") return { lens: lens.name, values: [lensBucket(lens, { answer })] };
  const keys = lensSelectedKeys(lens, { answer });
  return { lens: lens.name, values: keys.length ? keys : ["none"] };
}

export type LibraryQuery = { query?: string; in?: SearchIn; domains?: string[]; tags?: string[]; lenses?: LensQuery[]; limit?: number; cursor?: string };

/**
 * A page of the owner's links that match everything asked for, newest first, in the order and with the cursor of the
 * library's own list. Every link has short fields only. `total` comes with the first page.
 */
export async function searchLibrary(env: Env, userId: string, q: LibraryQuery) {
  const where = q.in ?? "both";
  const match = matchOf(q.query ?? "", where);
  const cursor = decodeCursor(q.cursor);
  const domains = (q.domains ?? []).map(domainInput);
  const [tags, lenses] = await Promise.all([libraryTags(env.DB, userId), q.lenses?.length ? libraryLenses(env.DB, userId) : []]);
  const tagIds = (q.tags ?? []).map((name) => byName(tags, name, "tag").id);
  const active = (q.lenses ?? []).map((l) => lensFilter(lenses, l));
  if (new Set(active.map((a) => a.lens.id)).size !== active.length) throw badRequest("Send each lens once.");

  // The verdicts are read whole and filtered with the code the web app filters with, then given back as ids.
  // ponytail: D1 takes about 50,000 ids in one parameter; past that, filter in SQL as worker/counts.ts counts.
  let ids: string[] | undefined;
  for (const { lens, filter } of active) {
    const kept = (await lensVerdicts(env, userId, lens.id)).filter((v) => !filterActive(filter) || matchesLensFilter(lens, v.answer, filter)).map((v) => v.link_id);
    const both = ids && new Set(ids);
    ids = both ? kept.filter((id) => both.has(id)) : kept;
  }

  const searchesContent = !!match && where !== "title";
  const pending = searchesContent && !cursor ? await indexOwner(env, userId) : 0;
  const page = await linkPage(env, userId, { words: [], tags: tagIds, domains, context: "any", view: { kind: "all" }, asc: false, ...(match && { match }), ...(ids && { ids }) }, q.limit ?? 20, cursor);
  const texts = searchesContent && page.links.length ? await snippets(env.DB, userId, match, page.links.map((l) => l.id)) : null;
  const tagName = new Map(tags.map((t) => [t.id, t.name]));
  return {
    links: page.links.map((l) => {
      const snippet = texts?.get(l.id)?.replace(/\s+/g, " ").trim();
      const verdicts = active.flatMap(({ lens }) => {
        const result = l.lens_results.find((r) => r.lens_id === lens.id);
        return result ? [verdictOf(lens, result.answer)] : [];
      });
      return {
        id: l.id,
        title: clip(l.title, TITLE_CHARS),
        url: l.url,
        domain: l.domain,
        savedAt: l.last_saved_at ?? l.created_at,
        tags: l.tags.flatMap(([id]) => tagName.get(id) ?? []),
        content: l.content_state,
        ...(l.description && { description: clip(l.description, SUMMARY_CHARS) }),
        ...(snippet && { snippet: clip(snippet, SNIPPET_CHARS) }),
        ...(verdicts.length && { lenses: verdicts }),
      };
    }),
    ...(page.total !== null && { total: page.total }),
    ...(page.next && { nextCursor: page.next }),
    // Content saved moments ago, or before the index existed: a word only there is not found yet.
    ...(pending && { notIndexedYet: pending }),
  };
}

/** Alphabetical, and the same everywhere; equal only for the same name. */
const byText = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

export const FILTER_KINDS = ["domains", "tags", "lenses"] as const;
export type FilterKind = (typeof FILTER_KINDS)[number];

async function filtersOf(env: Env, userId: string, kind: FilterKind): Promise<({ name: string; links: number } & Record<string, unknown>)[]> {
  if (kind === "domains") return (await domainCounts(env, userId)).map((d) => ({ name: d.name, links: d.count }));
  const counts = await libraryCounts(env, userId);
  if (kind === "tags") return (await libraryTags(env.DB, userId)).map((t) => ({ name: t.name, links: counts.tags[t.id] ?? 0 }));
  return (await libraryLenses(env.DB, userId)).map((lens) => {
    const count = counts.lenses[lens.id];
    return {
      name: lens.name,
      type: lens.type === "noul" ? "yes-no" : lens.type,
      question: clip(lens.question, QUESTION_CHARS),
      links: count?.total ?? 0,
      ...(lens.type === "score"
        ? { scores: lens.levels.map((level, score) => ({ score, label: level.label })) }
        : { values: valuesOf(lens).map((v) => ({ ...v, links: count?.buckets[v.value] ?? 0 })) }),
    };
  });
}

/** A page of the values one kind of filter takes, with how many links each has. By name, so what is saved between two pages moves none. */
export async function listFilters(env: Env, userId: string, q: { kind: FilterKind; query?: string; limit?: number; cursor?: string }) {
  const wanted = q.query?.trim().toLowerCase() ?? "";
  const all = (await filtersOf(env, userId, q.kind)).filter((i) => i.name.toLowerCase().includes(wanted)).sort((a, b) => byText(a.name, b.name));
  const rest = q.cursor === undefined ? all : all.filter((i) => byText(i.name, q.cursor!) > 0);
  const items = rest.slice(0, q.limit ?? MAX_RESULTS);
  return { kind: q.kind, items, total: all.length, ...(rest.length > items.length && { nextCursor: items.at(-1)!.name }) };
}
