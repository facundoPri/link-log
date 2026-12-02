// paged-links-qa: QA of the paged list endpoints (FAC-599 PR A, PR #111): GET /api/links (cursor), /links/ids,
// /lenses/:id/verdicts, /domains, POST /links/lookup. API only; the app does not use them yet.
//
// Rerun on a fresh instance: `V up`, then `V run .agents/skills/verify-linklog/journeys/paged-links-qa.ts`.
// It seeds the perf library (scripts/seed-perf-library.ts, 1,500 links, --content 0) when Demo A has none, adds Spanish
// rows to Demo A and a small library with its own lens and tag to Demo B, and runs five groups of checks. It never stops at
// the first failure: every check is recorded in `results.json` (request, response, numbers) and the journey ends with one
// check that fails when any recorded check failed. The 429 test waits for the start of a minute (the limiter's window).
//
// 1 paging + equivalence with the client's filter (App.tsx's own `filterLinks` over GET /library)
// 2 /links/ids, /lenses/:id/verdicts, /domains
// 3 POST /links/lookup: results, write quota untouched, 429 after 60 a minute
// 4 isolation: Demo B with Demo A's ids, and unauthenticated calls
// 5 perf: bytes and median time of the pages against /library
// A QA journey for a seeded instance, run by hand: imported by path so CI's Browser journeys job (which selects journeys by the package name) skips it.
import { lensBucket, lensSelectedKeys } from "../../../../packages/browser-protocol/src/lens";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hydrateLibrary } from "../../../../src/library";
import { filterLinks, type LinkFilters } from "../../../../src/linkFilter";
import type { Lens, Library, LensVerdict, WireLibrary } from "../../../../src/types";
import type { Journey } from "../scripts/journey";

const ROOT = resolve(import.meta.dir, "../../../..");
type Check = { group: string; check: string; ok: boolean; evidence: unknown };
type Case = {
  name: string;
  q?: string;
  tags?: string[]; // tag names
  domains?: string[];
  context?: "with" | "without";
  view?: "untagged" | "attention";
  lens?: { name: string; filter?: string[]; min?: number; scoreSort?: boolean };
  asc?: boolean;
  limit?: number;
  accents?: boolean; // compare also with a client that folds only ASCII capitals (the accepted difference)
};

const asciiFold = (s: string) => s.replace(/\p{Lu}/gu, (c) => (c.charCodeAt(0) < 128 ? c : "\u0001"));

const results: Check[] = [];
const rec = (group: string, name: string, ok: boolean, evidence: unknown) => {
  results.push({ group, check: name, ok, evidence });
  console.log(`${ok ? "PASS" : "FAIL"}  [${group}] ${name}`);
};
const summary: Record<string, unknown>[] = [];
const perfRows: Record<string, unknown>[] = [];

export default (async (ctx) => {
  try {
    await body(ctx);
  } catch (e) {
    rec("journey", `the journey crashed: ${String((e as Error).message).slice(0, 200)}`, false, { stack: String((e as Error).stack).slice(0, 800) });
  }
  await render(ctx);
  await ctx.note("summary", summary);
  await ctx.note("perf", perfRows);
  await ctx.note("results", results);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`FAIL [${f.group}] ${f.check}\n  ${JSON.stringify(f.evidence).slice(0, 500)}`);
  await ctx.check(`all ${results.length} recorded checks passed`, () => failed.length === 0, { timeout: 500 });
}) satisfies Journey;

/** The recorded checks as pictures (one per group), so the evidence of an API-only change is something qa-publish can show. */
const HEAD = Bun.spawnSync(["git", "rev-parse", "--short=7", "HEAD"], { cwd: ROOT }).stdout.toString().trim();
const esc = (x: unknown) => String(x).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
async function render({ page, shot }: Parameters<Journey>[0]) {
  const sheets: [string, (g: string) => boolean][] = [
    ["evidence-1-paging", (g) => g === "1 paging" || g === "1 control" || g === "1 ties"],
    ["evidence-1-filters", (g) => g === "1 filters"],
    ["evidence-1-lens-accents", (g) => g === "1 lens view" || g === "1 accents"],
    ["evidence-1-validation", (g) => g === "1 validation" || g === "setup"],
    ["evidence-2-ids-verdicts-domains", (g) => g.startsWith("2 ")],
    ["evidence-3-lookup-quota-429", (g) => g.startsWith("3 ")],
    ["evidence-4-isolation", (g) => g.startsWith("4 ")],
  ];
  const style = "body{font:12px/1.35 ui-monospace,Menlo,monospace;margin:16px;background:#fff;color:#111}td,th{border:1px solid #bbb;padding:3px 6px;vertical-align:top;text-align:left}table{border-collapse:collapse;width:100%;table-layout:fixed}td:nth-child(1){width:48px}td:nth-child(2){width:30%}.pass{color:#0a6b2d;font-weight:700}.fail{color:#b00020;font-weight:700}code{white-space:pre-wrap;word-break:break-all}h1{font:700 15px system-ui}";
  for (const [name, pick] of sheets) {
    const rows = results.filter((r) => pick(r.group));
    if (!rows.length) continue;
    const html = `<style>${style}</style><h1>${esc(name)}: ${rows.filter((r) => r.ok).length}/${rows.length} pass (head ${HEAD})</h1><table><tr><th>result</th><th>check</th><th>evidence</th></tr>${rows.map((r) => `<tr><td class="${r.ok ? "pass" : "fail"}">${r.ok ? "PASS" : "FAIL"}</td><td>${esc(r.check)}</td><td><code>${esc(JSON.stringify(r.evidence).slice(0, 420))}</code></td></tr>`).join("")}</table>`;
    await page.setViewportSize({ width: 1280, height: 200 });
    await page.setContent(html);
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width: 1280, height: Math.min(height + 20, 7000) });
    await shot(name);
  }
  const perf = `<style>${style}</style><h1>evidence-5-perf: medians of 9 calls (after one warm-up), through the UI proxy, local D1</h1><table><tr><th>request</th><th>median ms</th><th>min</th><th>max</th><th>KB</th><th>gzip KB</th></tr>${perfRows.map((r: any) => `<tr><td>${esc(r.request)}</td><td>${r.medianMs}</td><td>${r.minMs}</td><td>${r.maxMs}</td><td>${r.kb}</td><td>${r.gzipKb}</td></tr>`).join("")}</table>`;
  await page.setViewportSize({ width: 1280, height: 200 });
  await page.setContent(perf);
  await page.setViewportSize({ width: 1280, height: (await page.evaluate(() => document.documentElement.scrollHeight)) + 20 });
  await shot("evidence-5-perf");
}

async function body({ api, apiAs, ui, step, note, d1, fixture }: Parameters<Journey>[0]) {

  // ---- raw requests (status, headers, body), by account index or anonymous ----
  const runDir = resolve(ROOT, ".cache/verify-linklog", readFileSync(resolve(ROOT, ".cache/verify-linklog/current"), "utf8").trim().split("/").pop()!);
  const session = JSON.parse(readFileSync(resolve(runDir, "session.json"), "utf8"));
  if (session.ui !== ui) throw new Error(`current run is ${session.ui}, not ${ui}`);
  const cookieOf = (who: number | null) => (who === null ? "" : session.accounts[who].cookie);
  async function raw(who: number | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const started = performance.now();
    const res = await fetch(`${ui}/api${path}`, {
      method,
      headers: { ...(who === null ? {} : { Cookie: cookieOf(who) }), "x-linklog-rows": "compact", ...(method === "GET" ? {} : { Origin: ui, "Content-Type": "application/json" }), ...headers },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    const ms = performance.now() - started;
    let json: any = null;
    try { json = JSON.parse(new TextDecoder().decode(buf)); } catch {}
    return { status: res.status, headers: res.headers, json, bytes: buf.length, gzip: Bun.gzipSync(buf).length, ms };
  }
  const req = (method: string, path: string, body?: unknown) => `${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body).slice(0, 300)}`}`;

  // ---- setup: Demo A has the perf seed ----
  await step("Setup: perf seed for Demo A, Spanish rows, Demo B's own links and lens");
  let wire = (await raw(0, "GET", "/library")).json as WireLibrary;
  if (!wire.links.some((l: any) => l.id === "perf-link-0000")) {
    const seed = Bun.spawn(["bun", "scripts/seed-perf-library.ts", "--run", runDir, "--content", "0"], { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
    if ((await seed.exited) !== 0) throw new Error("seed failed");
    wire = (await raw(0, "GET", "/library")).json as WireLibrary;
  }
  // The perf vocabulary is ~100 words, all in titles too. Plant two words in the descriptions of the three oldest links
  // (positions 1,498-1,500, newest first), so a search for them can only match deep in the list.
  d1("UPDATE links SET description=substr(description,1,instr(description,' zumbidoqa')-1) WHERE description LIKE '% zumbidoqa%' RETURNING id");
  for (const [i, r] of d1("SELECT id FROM links WHERE user_id=(SELECT id FROM user WHERE email=?) AND id LIKE 'perf-link-%' ORDER BY coalesce(last_saved_at,created_at) ASC, created_at DESC, id DESC LIMIT 3", session.accounts[0].email).entries())
    d1("UPDATE links SET description=description || ' zumbidoqa quincalleria' || ? WHERE id=? RETURNING id", String(i), String(r.id));
  wire = (await raw(0, "GET", "/library")).json as WireLibrary;
  const userId = (email: string) => String(d1("SELECT id FROM user WHERE email=?", email)[0]!.id);
  const A = userId(session.accounts[0].email), B = userId(session.accounts[1].email);
  const lib0 = hydrateLibrary(wire);
  const perf = lib0.links.filter((l) => l.id.startsWith("perf-link-"));
  rec("setup", "Demo A starts with the 1,500 perf links", perf.length === 1500, { libraryLinks: lib0.links.length, perfLinks: perf.length });

  // ---- 1a. Page through everything, no filter ----
  const getLib = async () => hydrateLibrary((await raw(0, "GET", "/library")).json as WireLibrary);
  const wireById = new Map<string, any>(wire.links.map((l: any) => [l.id, l]));
  const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

  async function pagesOf(who: number, params: URLSearchParams, limit = 50) {
    const rows: any[] = [];
    const log: { cursor: string | null; status: number; n: number; next: string | null; total: number | null }[] = [];
    let cursor: string | null = null;
    let first: any = null;
    do {
      const p = new URLSearchParams(params);
      p.set("limit", String(limit));
      if (cursor) p.set("cursor", cursor);
      const r = await raw(who, "GET", `/links?${p}`);
      if (r.status !== 200) return { error: `${req("GET", `/links?${p}`)} → ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`, rows, log, total: null as number | null };
      if (!first) first = r.json;
      log.push({ cursor, status: r.status, n: r.json.links.length, next: r.json.next, total: r.json.total });
      rows.push(...r.json.links);
      cursor = r.json.next;
      if (log.length > 3000) return { error: "cursor never ended", rows, log, total: first.total as number | null };
    } while (cursor);
    return { error: null as string | null, rows, log, total: first.total as number | null };
  }

  const dupes = (ids: string[]) => ids.filter((id, i) => ids.indexOf(id) !== i);
  function compare(expected: string[], got: string[]) {
    const gotSet = new Set(got), expSet = new Set(expected);
    const missing = expected.filter((id) => !gotSet.has(id));
    const extra = got.filter((id) => !expSet.has(id));
    const repeats = [...new Set(dupes(got))];
    const sameSet = !missing.length && !extra.length;
    let firstDiff = -1;
    for (let i = 0; i < Math.max(expected.length, got.length); i++) if (expected[i] !== got[i]) { firstDiff = i; break; }
    return { sameSet, sameOrder: firstDiff < 0, missing: missing.slice(0, 5), extra: extra.slice(0, 5), missingCount: missing.length, extraCount: extra.length, repeats: repeats.slice(0, 5), repeatCount: repeats.length, firstDiff, expectedAt: firstDiff < 0 ? null : expected[firstDiff] ?? null, gotAt: firstDiff < 0 ? null : got[firstDiff] ?? null };
  }

  const lensOf = (lib: Library, name: string) => lib.lenses.find((l) => l.name === name)!;
  const tagId = (lib: Library, name: string) => lib.tags.find((t) => t.name === name)!.id;
  const paramsOf = (lib: Library, c: Case) => {
    const p = new URLSearchParams();
    if (c.q !== undefined) p.set("q", c.q);
    if (c.tags?.length) p.set("tags", c.tags.map((n) => tagId(lib, n)).join(","));
    if (c.domains?.length) p.set("domain", c.domains.join(","));
    if (c.context) p.set("context", c.context);
    if (c.view) p.set("view", c.view);
    if (c.lens) p.set("view", `lens:${lensOf(lib, c.lens.name).id}`);
    if (c.asc) p.set("asc", "1");
    return p;
  };
  const filtersOf = (lib: Library, c: Case): LinkFilters => {
    const activeLens = c.lens ? lensOf(lib, c.lens.name) : null;
    return {
      query: c.q ?? "",
      domainFilter: c.domains ?? [],
      context: c.context ?? "any",
      view: activeLens ? { kind: "lens", id: activeLens.id } : (c.view ?? "all"),
      tagIds: (c.tags ?? []).map((n) => tagId(lib, n)),
      ascending: !!c.asc,
      activeLens,
      lensFilter: new Set(c.lens?.filter ?? []),
      lensMinLevel: c.lens?.min ?? null,
      lensScoreSort: !!c.lens?.scoreSort,
    };
  };
  // A lens view as PR B builds it: the server's list for `view=lens:<id>`, then the verdicts narrow and sort it on the client.
  function lensView(ids: string[], verdicts: LensVerdict[], lens: Lens, c: NonNullable<Case["lens"]>) {
    const answers = new Map(verdicts.map((v) => [v.link_id, v.answer]));
    const filter = new Set(c.filter ?? []);
    const kept = ids.filter((id) => {
      const answer = answers.get(id);
      if (!answer) return false;
      const r = { answer } as any;
      if (lens.type === "noul") return !filter.size || filter.has(lensBucket(lens, r));
      if (lens.type === "choice") return !filter.size || (answer.type === "choice" && filter.has(answer.choice));
      if (lens.type === "multi") {
        if (!filter.size) return true;
        const keys = lensSelectedKeys(lens, r);
        return (filter.has("none") && !keys.length) || keys.some((k: string) => filter.has(k));
      }
      if (lens.type === "score" && c.min !== undefined) return answer.type === "score" && answer.score >= c.min;
      return true;
    });
    if (lens.type === "score" && c.scoreSort) {
      const score = (id: string) => { const a = answers.get(id); return a?.type === "score" ? a.score : -1; };
      kept.sort((a, b) => score(b) - score(a));
    }
    return kept;
  }
  // The same library with every non-ASCII capital turned into one placeholder: what a search that folds only ASCII letters sees.
  const asciiLib = (lib: Library): Library => ({ ...lib, links: lib.links.map((l) => ({ ...l, title: asciiFold(l.title), description: asciiFold(l.description), domain: asciiFold(l.domain), url: asciiFold(l.url), original_url: asciiFold(l.original_url), tags: l.tags.map((t) => ({ ...t, name: asciiFold(t.name) })) })) });

  async function runCase(lib: Library, group: string, c: Case) {
    const params = paramsOf(lib, c);
    const limit = c.limit ?? 50;
    const expected = filterLinks(lib.links, filtersOf(lib, c)).map((l) => l.id);
    const got = await pagesOf(0, params, limit);
    const url = `/links?${params}&limit=${limit}`;
    if (got.error) {
      rec(group, c.name, false, { request: url, error: got.error });
      summary.push({ name: c.name, request: url, expected: expected.length, error: got.error });
      return;
    }
    let ids = got.rows.map((r) => r.id);
    let verdictNote: unknown = null;
    if (c.lens) {
      const lens = lensOf(lib, c.lens.name);
      const v = await raw(0, "GET", `/lenses/${lens.id}/verdicts`);
      ids = lensView(ids, v.json as LensVerdict[], lens, c.lens);
      verdictNote = { verdicts: Array.isArray(v.json) ? v.json.length : v.status };
    }
    const cmp = compare(expected, ids);
    const gaps = cmp.missingCount, repeats = cmp.repeatCount;
    const totalOk = c.lens ? true : got.total === expected.length;
    const laterNull = got.log.slice(1).every((p) => p.total === null);
    const fullBeforeNext = got.log.every((p) => !p.next || p.n === limit);
    const rowsEqual = got.rows.every((r) => !wireById.has(r.id) || canon(r) === canon(wireById.get(r.id)));
    const strict = cmp.sameSet && cmp.sameOrder && !repeats && totalOk && laterNull && fullBeforeNext;
    const row: Record<string, unknown> = { name: c.name, request: url, expected: expected.length, got: ids.length, total: got.total, pages: got.log.length, sameSet: cmp.sameSet, sameOrder: cmp.sameOrder, repeats, gaps, totalOk, laterTotalsNull: laterNull, rowsEqualToLibrary: rowsEqual, ...verdictNote as object };
    let ok = strict && rowsEqual;
    if (!strict && c.accents) {
      // The accepted difference: accented capitals. The server must then equal a client that folds only ASCII capitals.
      const sim = filterLinks(asciiLib(lib).links, { ...filtersOf(lib, c), query: asciiFold(c.q ?? "") }).map((l) => l.id);
      const simCmp = compare(sim, ids);
      row.acceptedDifference = { clientCount: expected.length, serverCount: ids.length, serverEqualsAsciiFoldingClient: simCmp.sameSet && simCmp.sameOrder, onlyInClient: cmp.missing, onlyInServer: cmp.extra };
      ok = simCmp.sameSet && simCmp.sameOrder && !repeats && rowsEqual;
      row.verdict = ok ? "accepted difference (accented capitals)" : "BUG";
    }
    if (c.accents && strict) row.verdict = "identical to the client";
    summary.push(row);
    rec(group, c.name, ok, row);
    if (!rowsEqual) {
      const bad = got.rows.find((r) => wireById.has(r.id) && canon(r) !== canon(wireById.get(r.id)));
      rec(group, `${c.name}: a row differs from /library`, false, { id: bad?.id, page: canon(bad), library: canon(wireById.get(bad?.id)) });
    }
  }

  await step("Check 1: the whole library, both orders, page sizes 50 and 200");
  const lib = lib0;
  for (const c of [
    { name: "all links, newest first, pages of 50" },
    { name: "all links, oldest first, pages of 50", asc: true },
    { name: "all links, newest first, pages of 200", limit: 200 },
    { name: "all links, oldest first, pages of 7", asc: true, limit: 7 },
  ] as Case[]) await runCase(lib, "1 paging", c);

  // ---- picks from the data ----
  const wordsOf = (l: Library["links"][number]) => [l.title, l.description, l.domain, l.url, l.original_url, ...l.tags.map((t) => t.name)].join(" ").toLowerCase();
  const order = filterLinks(lib.links, filtersOf(lib, { name: "" })).map((l) => l.id);
  const rank = new Map(order.map((id, i) => [id, i]));
  const hits = lib.links.filter((l) => wordsOf(l).includes("zumbidoqa"));
  const deep = { w: "zumbidoqa", n: hits.length, shallowest: Math.min(...hits.map((l) => rank.get(l.id)!)) };
  rec("setup", "A search word found only in descriptions, deep in the list (every match past position 1,000)", deep.n >= 1 && deep.shallowest >= 1000 && hits.every((l) => l.description.includes(deep.w) && !l.title.includes(deep.w)), { word: deep.w, matches: deep.n, firstMatchPosition: deep.shallowest, ofLinks: order.length });
  const topTags = [...lib.tags].sort((a, b) => lib.links.filter((l) => l.tags.some((t) => t.id === b.id)).length - lib.links.filter((l) => l.tags.some((t) => t.id === a.id)).length);
  const domainCount = new Map<string, number>();
  for (const l of lib.links) domainCount.set(l.domain, (domainCount.get(l.domain) ?? 0) + 1);
  const topDomains = [...domainCount.entries()].sort((a, b) => b[1] - a[1]).map(([d]) => d);

  await step("Check 1: filters, search, sort");
  const base: Case[] = [
    { name: `search: a word only deep in a description ("${deep?.w}")`, q: deep?.w },
    { name: `search: that word, oldest first, one per page`, q: deep?.w, asc: true, limit: 1 },
    { name: `search: that word's second word (quincalleria), two words with the first`, q: "zumbidoqa quincalleria" },
    { name: "search: two words (cache latency)", q: "cache latency" },
    { name: "search: two words, other order, upper case (LATENCY  Cache)", q: "LATENCY  Cache" },
    { name: "search: two words, one only in a tag name (reading list)", q: "reading list" },
    { name: "search: a letter that matches almost everything (e), oldest first", q: "e", asc: true },
    { name: "search: no match (zzqx)", q: "zzqx" },
    { name: "search: spaces only", q: "   " },
    { name: "search: a URL fragment (https://docs)", q: "https://docs" },
    { name: `tags: one (${topTags[0]!.name})`, tags: [topTags[0]!.name] },
    { name: `tags: two (${topTags[0]!.name} + ${topTags[1]!.name})`, tags: [topTags[0]!.name, topTags[1]!.name] },
    { name: `tags: three, oldest first`, tags: topTags.slice(0, 3).map((t) => t.name), asc: true },
    { name: `tags + search`, tags: [topTags[2]!.name], q: "a", asc: true },
    { name: `domain: one (${topDomains[0]})`, domains: [topDomains[0]!] },
    { name: `domain: two`, domains: [topDomains[0]!, topDomains[3]!], asc: true },
    { name: `domain + untagged`, domains: [topDomains[0]!], view: "untagged" },
    { name: "untagged, newest first", view: "untagged" },
    { name: "untagged, oldest first", view: "untagged", asc: true },
    { name: "attention, newest first", view: "attention" },
    { name: "attention, oldest first", view: "attention", asc: true },
    { name: "with content", context: "with" },
    { name: "without content, oldest first", context: "without", asc: true },
    { name: "everything at once", q: "e", tags: [topTags[0]!.name], domains: topDomains.slice(0, 8), context: "with", asc: true },
  ];
  for (const c of base) await runCase(lib, "1 filters", c);
  const lenses = lib.lenses.filter((l) => l.scope === "library");
  for (const l of lenses) await runCase(lib, "1 lens view", { name: `lens view: ${l.name} (${l.type}), all verdicts`, lens: { name: l.name } });
  for (const c of [
    { name: "lens view: Worth reading again, verdict yes", lens: { name: "Worth reading again", filter: ["yes"] } },
    { name: "lens view: Actionable, unsure + no, oldest first", lens: { name: "Actionable", filter: ["unsure", "no"] }, asc: true },
    { name: "lens view: Content type, article + other", lens: { name: "Content type", filter: ["article", "other"] } },
    { name: "lens view: Topics, frontend or none", lens: { name: "Topics", filter: ["frontend", "none"] } },
    { name: "lens view: Depth, score sort", lens: { name: "Depth", scoreSort: true } },
    { name: "lens view: Depth, min 3 + score sort, oldest first", lens: { name: "Depth", min: 3, scoreSort: true }, asc: true },
    { name: "lens view + search + tag", lens: { name: "Freshness" }, q: "a", tags: [topTags[1]!.name] },
  ] as Case[]) await runCase(lib, "1 lens view", c);

  // ---- Spanish rows on Demo A (d1 setup: a link's title and description come from a page; this is the product's own shape) ----
  await step("Check 1: accented Spanish words");
  const es = [
    ["Canción de cuna para niños", "Música tradicional del año nuevo"],
    ["CANCIÓN DEL VERANO", "ÁRBOL de la VIDA y SEÑAL de humo"],
    ["Un árbol en el jardín", "pingüino, ñandú y corazón"],
    ["PINGÜINO EN EL HIELO", "El CORAZÓN de la MÚSICA"],
    ["Ñandú corriendo", "señal débil en la montaña"],
    ["Café con leche", "cafetería de la esquina"],
    ["CAFÉ FUERTE", "Año 2026: la canción más escuchada"],
    ["Cafe sin tilde", "arbol, nino, cancion (sin tildes)"],
    ["Señal de tránsito", "música clásica y café"],
  ];
  const t0 = Date.now();
  es.forEach(([title, description], i) => {
    const id = `qa-es-${i}`;
    const url = `https://acentos-qa.example/${i}`;
    const at = new Date(t0 - (i + 1) * 3_600_000).toISOString();
    d1("INSERT OR IGNORE INTO links(id,user_id,original_url,url,domain,title,description,status,created_at) VALUES(?,?,?,?,?,?,?,'ready',?) RETURNING id", id, A, url, url, "acentos-qa.example", title, description, at);
  });
  // Ties in the sort key (last_saved_at or created_at): equal keys must keep the library's order, in both directions, at every page size.
  const TIE = new Date(t0 - 200 * 86_400_000).toISOString();
  for (const [id, created, saved] of [["qa-tie-b", TIE, null], ["qa-tie-d", TIE, null], ["qa-tie-a", TIE, null], ["qa-tie-c", TIE, null], ["qa-tie-e", new Date(t0 - 300 * 86_400_000).toISOString(), TIE], ["qa-tie-f", new Date(t0 - 250 * 86_400_000).toISOString(), TIE]] as const)
    d1("INSERT OR IGNORE INTO links(id,user_id,original_url,url,domain,title,description,status,created_at,last_saved_at) VALUES(?,?,?,?,'ties-qa.example',?,'','ready',?,?) RETURNING id", id, A, `https://ties-qa.example/${id}`, `https://ties-qa.example/${id}`, `Tie ${id}`, created, saved);
  const lib1 = await getLib();
  wire = (await raw(0, "GET", "/library")).json as WireLibrary;
  for (const l of wire.links as any[]) wireById.set(l.id, l);
  rec("setup", "Spanish and tie rows added to Demo A", lib1.links.length === lib.links.length + es.length + 6 || lib1.links.length === lib.links.length, { before: lib.links.length, after: lib1.links.length });
  for (const [q, name] of [
    ["canción", "canción"], ["CANCIÓN", "CANCIÓN (capitals)"], ["árbol", "árbol"], ["ÁRBOL", "ÁRBOL (capitals)"], ["año", "año"], ["ñandú", "ñandú"], ["ÑANDÚ", "ÑANDÚ"],
    ["pingüino", "pingüino"], ["PINGÜINO", "PINGÜINO"], ["señal", "señal"], ["SEÑAL", "SEÑAL"], ["corazón", "corazón"], ["música", "música"], ["MÚSICA", "MÚSICA"],
    ["café", "café"], ["CAFÉ", "CAFÉ"], ["Café", "Café"], ["cafe", "cafe (no accent)"],
    ["canción música", "two words: canción música"], ["señal débil", "two words: señal débil"], ["café señal", "two words: café señal"], ["CANCIÓN música", "two words: CANCIÓN música"],
  ] as [string, string][]) await runCase(lib1, "1 accents", { name: `search: ${name}`, q, accents: true, limit: 4 });
  await runCase(lib1, "1 accents", { name: "search: ñandú, oldest first", q: "ñandú", asc: true, accents: true, limit: 2 });
  await runCase(lib1, "1 accents", { name: "all links after the Spanish rows, newest first", limit: 50 });
  for (const asc of [false, true]) for (const limit of [1, 2, 4]) await runCase(lib1, "1 ties", { name: `ties in the sort key (6 links), ${asc ? "oldest" : "newest"} first, ${limit} per page`, domains: ["ties-qa.example"], asc, limit });
  for (const limit of [1, 3]) await runCase(lib1, "1 ties", { name: `ties inside the whole library, oldest first, pages of ${limit === 1 ? 7 : 50}`, asc: true, limit: limit === 1 ? 7 : 50 });
  {
    // control: the comparison must turn red when the server is asked for something else than the client's filter
    const clientIds = filterLinks(lib1.links, filtersOf(lib1, { name: "", q: "cache" })).map((l) => l.id);
    const other = await pagesOf(0, new URLSearchParams({ q: "latency" }), 50);
    const c = compare(clientIds, other.rows.map((r) => r.id));
    rec("1 control", "negative control: client filter \"cache\" vs server query \"latency\" is reported as different", !c.sameSet, { clientCount: clientIds.length, serverCount: other.rows.length, extra: c.extraCount });
    const wrongOrder = compare(clientIds, [...clientIds].reverse());
    rec("1 control", "negative control: the same ids in reverse order are reported as a different order", wrongOrder.sameSet && !wrongOrder.sameOrder, { firstDiff: wrongOrder.firstDiff });
  }

  // ---- 1b. Request validation ----
  await step("Check 1: bad requests");
  const bad: [string, string, number][] = [
    ["cursor=nope", "/links?cursor=nope", 400], ["limit=0", "/links?limit=0", 400], ["limit=201", "/links?limit=201", 400], ["unknown param", "/links?foo=1", 400],
    ["view=lens:nope", "/links?view=lens:nope", 404], ["view=nope", "/links?view=nope", 400], ["context=nope", "/links?context=nope", 400], ["asc=2", "/links?asc=2", 400],
    ["33 words", `/links?q=${Array.from({ length: 33 }, (_, i) => `w${i}`).join("+")}`, 400], ["32 words", `/links?q=${Array.from({ length: 32 }, (_, i) => `w${i}`).join("+")}`, 200],
    ["33 tags", `/links?tags=${Array.from({ length: 33 }, (_, i) => `t${i}`).join(",")}`, 400], ["33 domains", `/links?domain=${Array.from({ length: 33 }, (_, i) => `d${i}.example`).join(",")}`, 400],
  ];
  for (const [name, path, want] of bad) {
    const r = await raw(0, "GET", path);
    rec("1 validation", name, r.status === want, { request: `GET ${path.slice(0, 120)}`, expected: want, status: r.status, body: JSON.stringify(r.json).slice(0, 160) });
  }
  // a cursor from a different filter or order still answers (it is only a position), never a 500
  const p1 = (await raw(0, "GET", "/links?limit=5")).json;
  const crossed = await raw(0, "GET", `/links?limit=5&asc=1&cursor=${p1.next}`);
  rec("1 validation", "a cursor reused with the other order answers without error", crossed.status === 200, { request: `GET /links?limit=5&asc=1&cursor=${p1.next}`, status: crossed.status, ids: crossed.json?.links?.map((l: any) => l.id) });

  // ---- 2. ids, verdicts, domains ----
  await step("Check 2: /links/ids, /lenses/:id/verdicts, /domains");
  const idCases: Case[] = [{ name: "ids: all, newest" }, { name: "ids: all, oldest", asc: true }, { name: "ids: search cache", q: "cache" }, { name: "ids: tag", tags: [topTags[0]!.name], asc: true }, { name: "ids: domain", domains: [topDomains[0]!] }, { name: "ids: untagged", view: "untagged" }, { name: "ids: attention", view: "attention" }, { name: "ids: lens Worth reading again", lens: { name: "Worth reading again" } }, { name: "ids: café (accents)", q: "café" }, { name: "ids: with content + search, oldest", context: "with", q: "a", asc: true }];
  for (const c of idCases) {
    const params = paramsOf(lib1, c);
    const r = await raw(0, "GET", `/links/ids?${params}`);
    const pages = await pagesOf(0, params, 50);
    const expected = filterLinks(lib1.links, filtersOf(lib1, c)).map((l) => l.id);
    const accentCase = c.q === "café";
    const cmpPages = compare(pages.rows.map((x) => x.id), r.json?.ids ?? []);
    const cmpClient = compare(expected, r.json?.ids ?? []);
    const ok = r.status === 200 && cmpPages.sameSet && cmpPages.sameOrder && r.json.total === (pages.total ?? -1) && (accentCase || (cmpClient.sameSet && cmpClient.sameOrder));
    rec("2 ids", c.name, ok, { request: `GET /links/ids?${params}`, status: r.status, ids: r.json?.ids?.length, total: r.json?.total, pagesCount: pages.rows.length, pagesTotal: pages.total, clientCount: expected.length, equalToPages: cmpPages.sameSet && cmpPages.sameOrder, equalToClient: cmpClient.sameSet && cmpClient.sameOrder });
  }
  for (const l of lens0(lib1)) {
    const r = await raw(0, "GET", `/lenses/${l.id}/verdicts`);
    const exp = new Map<string, string>();
    for (const x of lib1.links) for (const lr of x.lens_results) if (lr.lens_id === l.id) exp.set(x.id, canon(lr.answer));
    const got = new Map<string, string>((Array.isArray(r.json) ? r.json : []).map((v: any) => [v.link_id, canon(v.answer)]));
    const same = exp.size === got.size && [...exp].every(([k, v]) => got.get(k) === v);
    const view = await pagesOf(0, new URLSearchParams({ view: `lens:${l.id}` }), 200);
    const viewIds = view.rows.map((x) => x.id);
    const inView = viewIds.length === got.size && viewIds.every((id) => got.has(id));
    rec("2 verdicts", `verdicts of "${l.name}" (${l.type}) = each link's results; same links as view=lens:id`, r.status === 200 && same && inView, { request: `GET /lenses/${l.id}/verdicts`, status: r.status, verdicts: got.size, expected: exp.size, equal: same, viewLinks: viewIds.length, viewEqualsVerdictLinks: inView });
  }
  {
    const r = await raw(0, "GET", "/domains");
    const map = new Map<string, { count: number; favicon: string | null }>();
    for (const l of lib1.links) { const d = map.get(l.domain); if (d) { d.count++; if (!d.favicon && l.favicon) d.favicon = l.favicon; } else map.set(l.domain, { count: 1, favicon: l.favicon }); }
    const exp = [...map.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.count - a.count);
    const same = canon(exp) === canon(r.json);
    const sumOk = (r.json as any[]).reduce((n, d) => n + d.count, 0) === lib1.links.length;
    rec("2 domains", "/domains = the client's domains (counts, favicons, order); counts add up to the library", r.status === 200 && same && sumOk, { request: "GET /domains", status: r.status, domains: r.json?.length, expectedDomains: exp.length, equal: same, sum: (r.json as any[]).reduce((n, d) => n + d.count, 0), links: lib1.links.length, first: r.json?.[0] });
    const spanish = (r.json as any[]).find((d) => d.name === "acentos-qa.example");
    rec("2 domains", "/domains counts the Spanish domain", spanish?.count === es.length, { spanish });
  }
  function lens0(l: Library) { return l.lenses.filter((x) => x.scope === "library"); }
  {
    const browserLens = lib1.lenses.find((l) => l.scope === "browser");
    if (browserLens) {
      const r = await raw(0, "GET", `/lenses/${browserLens.id}/verdicts`);
      rec("2 verdicts", "verdicts of a Browser lens answer 200 with a list (information)", r.status === 200 && Array.isArray(r.json), { request: `GET /lenses/${browserLens.id}/verdicts`, status: r.status, verdicts: r.json?.length });
    }
  }

  // ---- Demo B's own data ----
  await step("Setup: Demo B's own links, tag and lens (same names as Demo A's, its own ids)");
  const aTop = lib1.links.slice(0, 3);
  const bLens = (await apiB().ensure("/lenses", { name: "Worth reading again", type: "noul", question: "B's own question?", threshold: 0.8 }), (await apiB().library()).lenses.find((l: any) => l.name === "Worth reading again"));
  function apiB() { return apiAs(1); }
  await apiB().send("POST", "/tags", { name: topTags[0]!.name });
  const bLinks: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await apiB().send("POST", "/links", { url: fixture("article", `b-${i}`), tags: [topTags[0]!.name] });
    bLinks.push(r.id ?? r.link?.id);
  }
  // B also saved A's first three URLs and a link on A's top domain with A's search words, by d1 (the product has no path to fix a title)
  const sample = d1("SELECT answer FROM lens_results WHERE lens_id='perf-lens-00' LIMIT 1")[0]!.answer as string;
  aTop.forEach((l, i) => {
    d1("INSERT OR IGNORE INTO batches(id,user_id,kind,config,created_at) VALUES('qa-b-batch',?,'lens','{}',?) RETURNING id", B, new Date().toISOString());
    d1("INSERT OR IGNORE INTO links(id,user_id,original_url,url,domain,title,description,status,created_at) VALUES(?,?,?,?,?,?,?,'ready',?)", `qa-b-same-${i}`, B, l.original_url, l.url, l.domain, `B copy ${i}: cache latency`, "cache latency café", new Date(Date.now() - i * 1000).toISOString());
    bLinks.push(`qa-b-same-${i}`);
    if (bLens) d1("INSERT OR IGNORE INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES(?,?,?,1,1,'qa',?,'qa-b-batch') RETURNING link_id", `qa-b-same-${i}`, bLens.id, sample, new Date().toISOString());
  });
  const bLib = (await raw(1, "GET", "/library")).json as WireLibrary;
  const bIds = new Set(bLib.links.map((l: any) => l.id));
  const aIds = new Set(lib1.links.map((l) => l.id));
  rec("setup", "Demo B has its own library: 5 links + 3 copies of Demo A's URLs, a lens and a tag with A's names", bLib.links.length >= 8 && !!bLens && [...bIds].every((id) => !aIds.has(id)), { bLinks: bLib.links.length, bLens: bLens?.id, aLens: lensOf(lib1, "Worth reading again").id, overlappingIds: [...bIds].filter((id) => aIds.has(id)) });

  // ---- 3. lookup ----
  await step("Check 3: lookup results and quotas");
  const nextWindow = async () => { await Bun.sleep(60_000 - (Date.now() % 60_000) + 300); }; // the limiter's window is the epoch minute
  const minuteSafe = async (need = 20_000) => { while (60_000 - (Date.now() % 60_000) < need) await Bun.sleep(500); };
  await minuteSafe(25_000);
  const quota = (uid: string, kind: string) => Number((d1("SELECT count FROM app_rate_limits WHERE key=? AND window_start=?", `${kind}:${uid}`, Math.floor(Date.now() / 60_000) * 60)[0] as any)?.count ?? 0);
  // a write first, so the writes counter exists and moves
  const probe = await raw(0, "POST", "/tags", { name: "qa-quota-probe" });
  const w0 = quota(A, "writes"), l0 = quota(A, "lookups");
  const some = lib1.links.slice(100, 105);
  const urls = [some[0]!.url, some[1]!.original_url, some[2]!.url, "https://nowhere-saved.example/x", "https://acentos-qa.example/3", ...[3, 4].map((i) => `https://not-saved.example/${i}`)];
  const lk = await raw(0, "POST", "/links/lookup", { urls });
  const got = new Map<string, any>((lk.json?.links ?? []).map((x: any) => [x.url + "|" + x.original_url, x]));
  const expectedHits = lib1.links.filter((l) => urls.includes(l.url) || urls.includes(l.original_url));
  const sameHits = (lk.json?.links ?? []).length === expectedHits.length && expectedHits.every((l) => (lk.json.links as any[]).some((x) => x.id === l.id && x.url === l.url && x.original_url === l.original_url));
  rec("3 lookup", "lookup answers the saved URLs (url and original_url), none of the unsaved ones", lk.status === 200 && sameHits && expectedHits.length >= 4, { request: req("POST", "/links/lookup", { urls }), status: lk.status, response: JSON.stringify(lk.json).slice(0, 700), expectedIds: expectedHits.map((l) => l.id) });
  const empty = await raw(0, "POST", "/links/lookup", { urls: ["https://not-saved.example/z"] });
  rec("3 lookup", "lookup with no saved URL answers an empty list", empty.status === 200 && empty.json?.links?.length === 0, { status: empty.status, body: empty.json });
  const tooMany = await raw(0, "POST", "/links/lookup", { urls: Array.from({ length: 1001 }, (_, i) => `https://x.example/${i}`) });
  const thousand = await raw(0, "POST", "/links/lookup", { urls: [...lib1.links.slice(0, 700).map((l) => l.url), ...Array.from({ length: 300 }, (_, i) => `https://x.example/${i}`)] });
  rec("3 lookup", "1,001 URLs answers 400; 1,000 URLs (700 saved) answers all 700", tooMany.status === 400 && thousand.status === 200 && thousand.json.links.length === 700, { tooMany: tooMany.status, thousandStatus: thousand.status, saved: thousand.json?.links?.length });
  const empties = await Promise.all([raw(0, "POST", "/links/lookup", { urls: [] }), raw(0, "POST", "/links/lookup", {}), raw(0, "POST", "/links/lookup", { urls: [1] })]);
  rec("3 lookup", "empty list, missing urls and a non-string URL answer 400", empties.every((r) => r.status === 400), { statuses: empties.map((r) => r.status), bodies: empties.map((r) => JSON.stringify(r.json).slice(0, 100)) });
  const noOrigin = await raw(0, "POST", "/links/lookup", { urls: ["https://x.example/"] }, { Origin: "https://evil.example" });
  rec("3 lookup", "lookup from a foreign Origin is refused (same-origin check)", noOrigin.status === 403, { status: noOrigin.status, body: noOrigin.json });
  const w1 = quota(A, "writes"), l1 = quota(A, "lookups");
  const calls = 1 + 1 + 1 + 3 + 1; // lookup, empty, tooMany, thousand => see below
  rec("3 quota", "lookups do not consume the write quota (writes counter before = after; lookups counter moved)", probe.status === 200 && w0 >= 1 && w1 === w0 && l1 > l0, { writeProbe: probe.status, writesBefore: w0, writesAfter: w1, lookupsBefore: l0, lookupsAfter: l1, lookupCallsMade: l1 - l0, note: `${calls} requests reached the lookup route; bodies refused before it are not counted` });

  // the 429: start at the beginning of a minute window, fire 61
  await step("Check 3: 429 after 60 lookups in a minute");
  await nextWindow(); // none of this test's counts may come from the checks above
  const fired: { n: number; status: number; ms: number }[] = [];
  let first429: any = null;
  for (let n = 1; n <= 62; n++) {
    const r = await raw(0, "POST", "/links/lookup", { urls: [lib1.links[n]!.url] });
    fired.push({ n, status: r.status, ms: Math.round(r.ms) });
    if (r.status === 429 && !first429) first429 = { n, status: r.status, retryAfter: r.headers.get("retry-after"), body: r.json };
  }
  const ok200 = fired.filter((f) => f.status === 200).length, st429 = fired.filter((f) => f.status === 429).map((f) => f.n);
  const sameWindow = fired.length === 62;
  rec("3 quota", "lookup answers 200 for calls 1-60 of a minute and 429 from the 61st, with code lookups and Retry-After", ok200 === 60 && st429[0] === 61 && st429.length === 2 && first429?.body?.code === "lookups" && !!first429.retryAfter, { windowStartedAtSecond: new Date(Date.now()).getSeconds(), statuses: `1-60: ${fired.slice(0, 60).map((f) => f.status).join("").length ? [...new Set(fired.slice(0, 60).map((f) => f.status))] : "-"}, 61: ${fired[60]?.status}, 62: ${fired[61]?.status}`, firstRefused: first429, ok200, refused: st429, spanSeconds: sameWindow ? Math.round(fired.reduce((n, f) => n + f.ms, 0)) / 1000 : null });
  const writeStill = await raw(0, "POST", "/tags", { name: "qa-quota-probe-2" });
  rec("3 quota", "with lookups exhausted, a write still works (separate quota)", writeStill.status === 200, { status: writeStill.status });
  const otherUser = await raw(1, "POST", "/links/lookup", { urls: ["https://x.example/"] });
  rec("3 quota", "the lookup limit is per user: Demo B still answers 200 while Demo A is limited", otherUser.status === 200, { status: otherUser.status });
  for (const name of ["qa-quota-probe", "qa-quota-probe-2"]) {
    const t = lib1.tags.find((x) => x.name === name) ?? (await getLib()).tags.find((x) => x.name === name);
    if (t) await raw(0, "DELETE", `/tags/${t.id}`);
  }

  // ---- 4. isolation ----
  await step("Check 4: isolation (Demo B with Demo A's ids) and unauthenticated calls");
  await nextWindow(); // a new window: Demo A's lookup quota was used up by the 429 test
  const aLens = lensOf(lib1, "Worth reading again");
  const aDomain = aTop[0]!.domain, aTag = tagId(lib1, topTags[0]!.name);
  const aSomeIds = lib1.links.slice(0, 40).map((l) => l.id);
  const aCursor = (await raw(0, "GET", "/links?limit=3")).json.next as string;
  const leak = (json: unknown) => [...aIds].filter((id) => JSON.stringify(json).includes(`"${id}"`)).slice(0, 5);
  const iso: [string, string, number | null, "list" | "none"][] = [
    ["GET /links (B's list)", "/links?limit=200", 200, "list"],
    ["GET /links?ids=<A's ids>", `/links?ids=${aSomeIds.join(",")}`, null, "none"],
    ["GET /links?view=lens:<A's lens>", `/links?view=lens:${aLens.id}`, 404, "none"],
    ["GET /links/ids?view=lens:<A's lens>", `/links/ids?view=lens:${aLens.id}`, 404, "none"],
    ["GET /lenses/<A's lens>/verdicts", `/lenses/${aLens.id}/verdicts`, 404, "none"],
    ["GET /links?tags=<A's tag id>", `/links?tags=${aTag}`, 200, "none"],
    ["GET /links/ids?tags=<A's tag id>", `/links/ids?tags=${aTag}`, 200, "none"],
    ["GET /links?domain=<A's top domain> (B has 2 rows there)", `/links?domain=${aDomain}`, 200, "list"],
    ["GET /links/ids?domain=<A's top domain>", `/links/ids?domain=${aDomain}`, 200, "list"],
    ["GET /links?q=<A's deep word>", `/links?q=${deep?.w}`, 200, "none"],
    ["GET /links?cursor=<A's cursor>", `/links?limit=50&cursor=${aCursor}`, 200, "list"],
    ["GET /links?cursor=<A's cursor>&asc=1", `/links?limit=50&asc=1&cursor=${aCursor}`, 200, "list"],
    ["GET /links/ids (all)", "/links/ids", 200, "list"],
    ["GET /domains", "/domains", 200, "list"],
    ["GET /links/<A's id>/details", `/links/${aSomeIds[0]}/details`, 404, "none"],
    ["GET /links/<A's id>/content", `/links/${aSomeIds[0]}/content`, 404, "none"],
    ["GET /library (B's library)", "/library", 200, "list"],
  ];
  for (const [name, path, want, mode] of iso) {
    const r = await raw(1, "GET", path);
    const leaked = leak(r.json);
    const statusOk = want === null ? r.status === 200 || r.status === 404 : r.status === want;
    // "list": B's own rows may appear; none of them is A's. "none": nothing at all.
    const noRows = !r.json || (Array.isArray(r.json) ? r.json.length === 0 : (r.json.links ?? r.json.ids ?? []).length === 0);
    // `?ids=` answers {links: [], removed: [<the ids asked for>]}: it only echoes the request, like an id that does not exist.
    const echoOnly = path.startsWith("/links?ids=") && Array.isArray(r.json?.links) && r.json.links.length === 0;
    const ok = statusOk && (echoOnly || !leaked.length) && (mode === "list" || noRows || r.status === 404);
    rec("4 isolation", `B: ${name}`, ok, { request: `GET ${path.slice(0, 140)}`, status: r.status, body: JSON.stringify(r.json).slice(0, 200), leakedOfAIds: leaked });
  }
  {
    const ghost = await raw(1, "GET", `/links?ids=${aSomeIds[0]},nonexistent-link-id`);
    const same = ghost.json?.links?.length === 0 && canon(ghost.json?.removed) === canon([aSomeIds[0], "nonexistent-link-id"]);
    rec("4 isolation", "B asking for A's id answers like a nonexistent id (no existence oracle)", same, { response: JSON.stringify(ghost.json) });
  }
  // B's views contain only B's own rows
  {
    const r = await raw(1, "GET", `/links?domain=${aDomain}`);
    rec("4 isolation", "B on A's newest link's domain: exactly B's own rows there, with B's ids", r.json?.total === bLib.links.filter((l: any) => l.domain === aDomain).length && r.json.links.every((l: any) => bIds.has(l.id)) && r.json.total >= 1, { domain: aDomain, total: r.json?.total, ids: r.json?.links?.map((l: any) => l.id), aHasOnThatDomain: lib1.links.filter((l) => l.domain === aDomain).length });
    const own = await raw(1, "GET", `/links?q=cache%20latency`);
    rec("4 isolation", "B searching A's words finds only B's rows", own.json?.links?.every((l: any) => bIds.has(l.id)) && own.json.total >= 3, { total: own.json?.total, ids: own.json?.links?.map((l: any) => l.id) });
    const bCount = await raw(1, "GET", "/links?limit=200");
    rec("4 isolation", "B's list total equals B's library", bCount.json?.total === bLib.links.length, { total: bCount.json?.total, library: bLib.links.length });
  }
  {
    const lookupA = (await raw(1, "POST", "/links/lookup", { urls: lib1.links.slice(0, 3).map((l) => l.url).concat(lib1.links.slice(300, 330).map((l) => l.url)) })).json;
    const aSet = new Set(aSomeIds), copiesOk = (lookupA.links as any[]).every((x) => String(x.id).startsWith("qa-b-same-"));
    rec("4 isolation", "B's lookup of A's URLs answers only B's own rows (3 copies), never A's ids", lookupA.links.length === 3 && copiesOk && !(lookupA.links as any[]).some((x) => aSet.has(x.id) || aIds.has(x.id)), { response: JSON.stringify(lookupA).slice(0, 300) });
    const lookupBack = (await raw(0, "POST", "/links/lookup", { urls: lib1.links.slice(0, 3).map((l) => l.url) })).json;
    rec("4 isolation", "A's lookup of the same URLs answers A's own ids", lookupBack.links.length === 3 && lookupBack.links.every((x: any) => aIds.has(x.id)), { response: JSON.stringify(lookupBack).slice(0, 300) });
    const bVerdicts = await raw(1, "GET", `/lenses/${bLens?.id}/verdicts`);
    rec("4 isolation", "B's own lens verdicts answer B's rows only (3)", bVerdicts.status === 200 && bVerdicts.json.length === 3 && bVerdicts.json.every((v: any) => bIds.has(v.link_id)), { status: bVerdicts.status, body: JSON.stringify(bVerdicts.json).slice(0, 250) });
    const bView = await raw(1, "GET", `/links?view=lens:${bLens?.id}`);
    rec("4 isolation", "B's own lens view answers its 3 links", bView.status === 200 && bView.json.total === 3, { status: bView.status, ids: bView.json?.links?.map((l: any) => l.id), total: bView.json?.total });
  }
  // A is unchanged by all of it
  const aAfter = await getLib();
  rec("4 isolation", "Demo A's library is unchanged after B's calls", aAfter.links.length === lib1.links.length, { before: lib1.links.length, after: aAfter.links.length });
  // anonymous
  const anon: [string, string, string, unknown?][] = [
    ["GET", "/links?limit=5", "list"], ["GET", "/links/ids", "ids"], ["GET", `/lenses/${aLens.id}/verdicts`, "verdicts"], ["GET", "/domains", "domains"], ["POST", "/links/lookup", "lookup", { urls: ["https://x.example/"] }], ["GET", "/links?ids=perf-link-0000", "ids param"], ["GET", "/library", "library"],
  ];
  for (const [m, path, name, body] of anon as any) {
    const r = await raw(null, m, path, body);
    rec("4 anonymous", `no session: ${m} ${path.slice(0, 40)}`, r.status === 401 && !JSON.stringify(r.json).includes("perf-"), { request: req(m, path, body), status: r.status, body: JSON.stringify(r.json).slice(0, 120) });
  }
  const badCookie = await raw(null, "GET", "/links?limit=1", undefined, { Cookie: "better-auth.session_token=forged.value" });
  rec("4 anonymous", "a forged session cookie is refused", badCookie.status === 401, { status: badCookie.status });

  // ---- 5. perf ----
  await step("Check 5: page size and response time");
  const aLibLens = lensOf(lib1, "Worth reading again");
  const cursors: string[] = [];
  {
    let cur: string | null = null;
    for (let i = 0; i < 20; i++) {
      const r: any = await raw(0, "GET", `/links?limit=50${cur ? `&cursor=${cur}` : ""}`);
      if (i === 19) cursors.push(cur ?? "");
      cur = r.json.next;
    }
  }
  const perfCases: [string, string, "GET" | "POST", unknown?][] = [
    ["GET /library (today: every link)", "/library", "GET"],
    ["GET /links first page (50)", "/links?limit=50", "GET"],
    ["GET /links 20th page (50)", `/links?limit=50&cursor=${cursors[0]}`, "GET"],
    ["GET /links first page, oldest first", "/links?limit=50&asc=1", "GET"],
    ["GET /links search \"cache latency\"", "/links?limit=50&q=cache%20latency", "GET"],
    ["GET /links search (deep description word)", `/links?limit=50&q=${deep?.w}`, "GET"],
    ["GET /links lens view (Worth reading again)", `/links?limit=50&view=lens:${aLibLens.id}`, "GET"],
    ["GET /links tag (the top tag)", `/links?limit=50&tags=${tagId(lib1, topTags[0]!.name)}`, "GET"],
    ["GET /links limit=200", "/links?limit=200", "GET"],
    ["GET /links/ids whole library", "/links/ids", "GET"],
    ["GET /lenses/:id/verdicts (Worth reading again)", `/lenses/${aLibLens.id}/verdicts`, "GET"],
    ["GET /domains", "/domains", "GET"],
    ["POST /links/lookup 200 URLs", "/links/lookup", "POST", { urls: lib1.links.slice(0, 200).map((l) => l.url) }],
  ];
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  await minuteSafe(20_000); // 7 lookups stay far below 60 anyway, this only keeps them in one window
  for (const [name, path, method, body] of perfCases) {
    await raw(0, method, path, body); // warm-up
    const runs: Awaited<ReturnType<typeof raw>>[] = [];
    for (let i = 0; i < 9; i++) runs.push(await raw(0, method, path, body));
    const times = runs.map((r) => r.ms);
    perfRows.push({ request: name, status: runs[0]!.status, medianMs: Math.round(median(times) * 10) / 10, minMs: Math.round(Math.min(...times) * 10) / 10, maxMs: Math.round(Math.max(...times) * 10) / 10, kb: Math.round(runs[0]!.bytes / 102.4) / 10, gzipKb: Math.round(runs[0]!.gzip / 102.4) / 10, contentEncoding: runs[0]!.headers.get("content-encoding"), runs: 9 });
  }
  const libRow = perfRows[0] as any, pageRow = perfRows[1] as any;
  rec("5 perf", "a page of 50 is much smaller and faster than /library (information)", pageRow.kb < libRow.kb / 10 && pageRow.medianMs < libRow.medianMs, { library: libRow, firstPage: pageRow });
  const deepRow = perfRows[2] as any;
  rec("5 perf", "the 20th page costs about the same as the first (keyset, no offset): within 2x", deepRow.medianMs <= Math.max(pageRow.medianMs * 2, pageRow.medianMs + 15), { first: pageRow.medianMs, twentieth: deepRow.medianMs });
}
