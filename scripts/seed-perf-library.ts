// Fills a DISPOSABLE local instance with a production-sized library, so a perf run (FAC-598) and its
// "after" (FAC-605) measure the same data. Never touches a real account: it refuses anything that is not a
// `@linklog.test` fixture user in a verify-linklog run (or an explicit LINKLOG_PERSIST_TO state dir), and
// the default `.wrangler/state`.
//
//   bun scripts/seed-perf-library.ts [--run <verify run dir>] [--persist-to <state dir>]
//     [--account demo-a@linklog.test] [--links 1500] [--content 60] [--seed 1] [--reset]
//
// Defaults: the newest verify run (`.cache/verify-linklog/current`), Demo A, 1500 links, 60 links with real content.
// What it writes (deterministic for a given --seed; ids start with `perf-`):
//   links          N links over ~400 days on ~130 domains (Zipf), with title, description, image, favicon;
//                  ~3% failed previews / content (Needs attention), ~15% without content
//   tags           26 tags; 0-4 per link (12% untagged), manual and auto; auto ones carry evaluations
//   lenses         7 library lenses (noul, choice, multi, score) with results on ~55-70% of links, plus 1 Browser lens
//   groups         12 pinned Browser groups (`browser_groups`), which the extension shows in the Browser view
//   batches/jobs   one done batch per lens, auto-tag and extract, with a done job per result
//   content        `--content` links get a real markdown document in R2 through `PUT /links/:id/content`
//                  (needs the Worker up; ~1 write per 0.6 s to stay under the 120 writes/min quota)
// Writes `seed-manifest.json` in the run dir: the ids a perf run opens (links with content, lens and tag names).
// Rerun with `--reset` to delete everything `perf-*` first. Without it a library that already has seed rows is refused.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const flag = (name: string) => process.argv.includes(name);

const ROOT = resolve(import.meta.dir, "..");
const COUNT = Number(arg("--links") ?? 1500);
const CONTENT = Number(arg("--content") ?? 60);
const EMAIL = arg("--account") ?? "demo-a@linklog.test";
const SEED = Number(arg("--seed") ?? 1);

/** mulberry32: small, seedable, good enough for fixture data. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(SEED);
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const chance = (p: number) => rand() < p;
const iso = (ms: number) => new Date(ms).toISOString();
const pad = (n: number, w = 4) => String(n).padStart(w, "0");

const WORDS = "async cache latency router parser kernel schema stream vector render budget queue shard index lambda compiler runtime sandbox gateway pipeline observability migration rollout feature flag consensus replica partition throughput backpressure idempotent monorepo bundler hydration suspense reducer closure iterator generator allocator scheduler mutex semaphore telemetry tracing profiling flamegraph heap garbage collector typed inference generic variance protocol handshake certificate token session cookie origin policy sandboxing accessibility contrast keyboard focus gesture animation easing spring layout reflow paint raster compositor worker thread mobile network offline service manifest install update release rollback canary metric alert incident postmortem review testing mutation snapshot fixture benchmark regression".split(" ");
const SUBJECTS = ["A practical guide to", "Why we stopped using", "Notes on", "Understanding", "The hidden cost of", "How to debug", "Lessons from scaling", "A field report on", "Rethinking", "Show: building", "Ask: how do you handle", "The case against", "Deep dive:", "What changed in", "Inside"];
const TAGS = ["reading list", "performance", "frontend", "backend", "databases", "typescript", "react", "css", "design", "ai", "security", "devops", "career", "tools", "research", "tutorial", "opinion", "case study", "reference", "podcast", "video", "paper", "news", "open source", "mobile", "accessibility"];
const TOPIC_DOMAINS = ["blog", "docs", "news", "dev", "wiki", "labs", "press", "notes", "journal", "daily", "weekly", "forum", "papers", "talks", "video", "radio", "guides", "tools", "cloud", "data"];

const domains = Array.from({ length: 130 }, (_, i) => `${TOPIC_DOMAINS[i % TOPIC_DOMAINS.length]}-${WORDS[(i * 7) % WORDS.length]}.example`);
/** Zipf-like weights: a few domains hold many links, most hold few, like a real library. */
const domainWeights = domains.map((_, i) => 1 / (i + 1) ** 0.9);
const weightTotal = domainWeights.reduce((a, b) => a + b, 0);
function pickDomain() {
  let r = rand() * weightTotal;
  for (let i = 0; i < domains.length; i++) {
    r -= domainWeights[i]!;
    if (r <= 0) return i;
  }
  return domains.length - 1;
}

const sentence = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const title = () => `${pick(SUBJECTS)} ${sentence(int(2, 9))}${chance(0.2) ? `: ${sentence(int(2, 6))}` : ""}`;
const description = () => (chance(0.1) ? "" : `${cap(sentence(int(10, 24)))}. ${cap(sentence(int(8, 30)))}.`);

function markdown(sizeKb: number) {
  const parts = [`# ${cap(sentence(int(3, 8)))}\n`];
  let bytes = 0;
  while (bytes < sizeKb * 1024) {
    const kind = rand();
    const block =
      kind < 0.12 ? `\n## ${cap(sentence(int(2, 6)))}\n`
      : kind < 0.2 ? `\n${Array.from({ length: int(3, 7) }, () => `- ${sentence(int(4, 12))}`).join("\n")}\n`
      : kind < 0.25 ? `\n\`\`\`ts\nconst ${pick(WORDS)} = await ${pick(WORDS)}(${pick(WORDS)});\nfor (const x of ${pick(WORDS)}) ${pick(WORDS)}(x);\n\`\`\`\n`
      : kind < 0.3 ? `\n> ${cap(sentence(int(8, 20)))}.\n`
      : `\n${cap(sentence(int(30, 90)))}. [${sentence(2)}](https://${pick(domains)}/ref/${int(1, 999)}) ${sentence(int(10, 30))}.\n`;
    parts.push(block);
    bytes += block.length;
  }
  return parts.join("");
}

function locate() {
  const explicit = arg("--persist-to");
  let runDir = arg("--run");
  if (!explicit && !runDir) {
    const pointer = join(ROOT, ".cache/verify-linklog/current");
    if (!existsSync(pointer)) throw new Error("No verify run. Start one (`bun .agents/skills/verify-linklog/scripts/verify.ts up`) or pass --run / --persist-to.");
    runDir = resolve(ROOT, readFileSync(pointer, "utf8").trim());
  }
  const stateDir = resolve(explicit ?? join(runDir!, "state"));
  if (stateDir === resolve(ROOT, ".wrangler/state")) throw new Error("Refusing the default state dir (.wrangler/state may hold real data). Use a verify-linklog run or LINKLOG_PERSIST_TO.");
  const [file] = [...new Bun.Glob("**/d1/miniflare-D1DatabaseObject/*.sqlite").scanSync({ cwd: stateDir, absolute: true })].filter((f) => !f.endsWith("/metadata.sqlite"));
  if (!file) throw new Error(`No local D1 database under ${stateDir}. Is the instance up?`);
  return { runDir: runDir ? resolve(runDir) : undefined, stateDir, file };
}

const { runDir, stateDir, file } = locate();
if (!EMAIL.endsWith("@linklog.test")) throw new Error(`Refusing ${EMAIL}: only @linklog.test fixture accounts are seeded.`);

const db = new Database(file);
db.run("PRAGMA busy_timeout=15000");
db.run("PRAGMA foreign_keys=ON");
const user = db.query<{ id: string }, [string]>("SELECT id FROM user WHERE email=?").get(EMAIL);
if (!user) throw new Error(`No user ${EMAIL} in ${file}.`);
const uid = user.id;

const existing = db.query<{ n: number }, [string]>("SELECT count(*) n FROM links WHERE user_id=? AND id LIKE 'perf-%'").get(uid)!.n;
if (existing && !flag("--reset")) throw new Error(`${EMAIL} already has ${existing} seeded links. Pass --reset to replace them.`);
if (flag("--reset")) {
  db.transaction(() => {
    for (const sql of [
      "DELETE FROM jobs WHERE batch_id LIKE 'perf-%'",
      "DELETE FROM batches WHERE id LIKE 'perf-%' AND user_id=?1",
      "DELETE FROM links WHERE id LIKE 'perf-%' AND user_id=?1",
      "DELETE FROM tags WHERE id LIKE 'perf-%' AND user_id=?1",
      "DELETE FROM lenses WHERE id LIKE 'perf-%' AND user_id=?1",
      "DELETE FROM browser_groups WHERE id LIKE 'perf-%' AND user_id=?1",
    ])
      db.run(sql, sql.includes("?1") ? [uid] : []);
  })();
}

const now = Date.now();
const DAY = 86_400_000;

type Row = Record<string, string | number | null>;
const insert = (table: string, rows: Row[]) => {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]!);
  const stmt = db.prepare(`INSERT INTO ${table}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`);
  for (const r of rows) stmt.run(...cols.map((c) => r[c] ?? null));
};

const batch = (id: string, kind: string, config: unknown, at: number): Row => ({ id, user_id: uid, kind, config: JSON.stringify(config), created_at: iso(at) });

const tags = TAGS.map((name, i) => ({ id: `perf-tag-${pad(i, 2)}`, user_id: uid, name, description: `Links about ${name}: ${sentence(6)}.`, threshold: 0.8, version: 1 }));
const tagWeights = tags.map((_, i) => 1 / (i + 1) ** 0.7);
const tagTotal = tagWeights.reduce((a, b) => a + b, 0);
function pickTag(): number {
  let r = rand() * tagTotal;
  for (let i = 0; i < tags.length; i++) {
    r -= tagWeights[i]!;
    if (r <= 0) return i;
  }
  return tags.length - 1;
}

type LensSeed = { id: string; name: string; type: "noul" | "choice" | "multi" | "score"; scope: "library" | "browser"; question: string; options: unknown; coverage: number };
const opt = (...labels: string[]) => labels.map((label) => ({ key: label.toLowerCase().replace(/\W+/g, "-"), label, description: `${label}: ${sentence(5)}.` }));
const lensSeeds: LensSeed[] = [
  { id: "perf-lens-00", name: "Worth reading again", type: "noul", scope: "library", question: "Would this still be worth reading in a year?", options: { criteria: { yes: "Timeless, deep or reference material.", no: "News, announcements or shallow." } }, coverage: 0.7 },
  { id: "perf-lens-01", name: "Content type", type: "choice", scope: "library", question: "What kind of page is it?", options: { options: [...opt("Article", "Documentation", "Video", "Repository", "Discussion"), { key: "other", label: "Other", description: "" }] }, coverage: 0.65 },
  { id: "perf-lens-02", name: "Topics", type: "multi", scope: "library", question: "Which topics does it cover?", options: { options: opt("Frontend", "Backend", "Infrastructure", "Data", "Security", "Design") }, coverage: 0.6 },
  { id: "perf-lens-03", name: "Depth", type: "score", scope: "library", question: "How deep is the treatment?", options: { levels: ["Shallow", "Overview", "Practical", "Detailed", "Expert"].map((label) => ({ label, description: `${label} coverage.` })) }, coverage: 0.6 },
  { id: "perf-lens-04", name: "Actionable", type: "noul", scope: "library", question: "Can I act on this today?", options: { criteria: { yes: "Has steps or code to apply.", no: "Only describes ideas." } }, coverage: 0.55 },
  { id: "perf-lens-05", name: "Audience", type: "choice", scope: "library", question: "Who is it written for?", options: { options: [...opt("Beginner", "Practitioner", "Researcher"), { key: "other", label: "Other", description: "" }] }, coverage: 0.55 },
  { id: "perf-lens-06", name: "Freshness", type: "score", scope: "library", question: "How current is it?", options: { levels: ["Outdated", "Aging", "Current"].map((label) => ({ label, description: `${label}.` })) }, coverage: 0.55 },
  { id: "perf-lens-07", name: "Tab triage", type: "noul", scope: "browser", question: "Keep this tab?", options: { criteria: { yes: "Keep", no: "Close" } }, coverage: 0 },
];
const lensRows = lensSeeds.map((l) => ({ id: l.id, user_id: uid, name: l.name, type: l.type, question: l.question, options: JSON.stringify(l.options), threshold: 0.8, version: 1, created_at: iso(now - 120 * DAY), scope: l.scope }));

function answerFor(lens: LensSeed) {
  const o = lens.options as { options?: { key: string }[]; levels?: unknown[] };
  if (lens.type === "noul") return { type: "noul", noul: Math.round(rand() * 100) / 100 };
  if (lens.type === "choice") {
    const keys = o.options!.map((x) => x.key);
    const choice = pick(keys);
    return { type: "choice", choice, probabilities: Object.fromEntries(keys.map((k) => [k, k === choice ? 0.8 : Math.round((0.2 / (keys.length - 1)) * 100) / 100])), confidence: 0.8 };
  }
  if (lens.type === "multi") return { type: "multi", probabilities: Object.fromEntries(o.options!.map((x) => [x.key, Math.round(rand() * 100) / 100])) };
  const levels = o.levels!.length;
  const score = int(0, levels - 1);
  return { type: "score", score, confidence: 0.7, probabilities: Object.fromEntries(Array.from({ length: levels }, (_, i) => [String(i), i === score ? 0.6 : 0.4 / (levels - 1)])), legend: Object.fromEntries(Array.from({ length: levels }, (_, i) => [String(i), (o.levels![i] as { label: string }).label])) };
}

const links: Row[] = [];
const linkTags: Row[] = [];
const evaluations: Row[] = [];
const results: Row[] = [];
const jobs: Row[] = [];
const linkIds: string[] = [];
const batches: Row[] = [batch("perf-batch-extract", "extract", {}, now - 200 * DAY), batch("perf-batch-autotag", "autotag", { tags: tags.map((t) => ({ id: t.id, name: t.name })) }, now - 90 * DAY)];
for (const l of lensSeeds.filter((x) => x.scope === "library")) batches.push(batch(`perf-batch-${l.id.slice(5)}`, "lens", { lens: { id: l.id, name: l.name, type: l.type } }, now - 60 * DAY));

let jobSeq = 0;
const job = (batchId: string, linkId: string, at: number): Row => ({ id: `perf-job-${pad(++jobSeq, 6)}`, batch_id: batchId, link_id: linkId, status: "done", step: "Done", created_at: iso(at), completed_at: iso(at + 4000), started_at: at });

for (let i = 0; i < COUNT; i++) {
  const id = `perf-link-${pad(i)}`;
  const d = pickDomain();
  const domain = domains[d]!;
  const path = `/${pick(WORDS)}/${pick(WORDS)}-${i}`;
  const created = now - Math.floor(((i + rand()) / COUNT) * 400 * DAY);
  const failedPreview = chance(0.015);
  const failedContent = !failedPreview && chance(0.03);
  const hasContent = !failedPreview && !failedContent && chance(0.85);
  const resaved = chance(0.05);
  const status = failedPreview ? "failed" : "ready";
  links.push({
    id,
    user_id: uid,
    original_url: `https://${domain}${path}`,
    url: `https://${domain}${path}`,
    domain,
    title: failedPreview ? domain : title(),
    description: failedPreview ? "" : description(),
    image: failedPreview || chance(0.25) ? null : `https://img.perf.example/${pad(i)}.jpg`,
    favicon: chance(0.1) ? null : `https://img.perf.example/f/${pad(d, 3)}.png`,
    status,
    created_at: iso(created),
    last_saved_at: resaved ? iso(created + int(1, 200) * DAY / 4) : null,
    content_key: hasContent ? `users/${uid}/links/${id}/seed.md` : null,
    content_version: hasContent ? 1 : 0,
    content_source: hasContent ? "extraction" : null,
    content_state: hasContent ? "ready" : failedContent ? "failed" : "missing",
    content_reason: failedContent ? "blocked" : null,
    content_updated_at: hasContent ? iso(created + 60_000) : null,
    attention_kind: failedPreview ? "preview" : failedContent ? "content" : null,
    attention_reason: failedPreview ? "unreachable" : failedContent ? "blocked" : null,
    attention_at: failedPreview || failedContent ? iso(created + 90_000) : null,
    preview_reason: failedPreview ? "unreachable" : null,
    title_source: failedPreview ? "placeholder" : "extraction",
  });
  linkIds.push(id);
  if (!chance(0.12)) {
    const n = Math.min(int(1, 4), tags.length);
    const chosen = new Set<number>();
    while (chosen.size < n) chosen.add(pickTag());
    for (const t of chosen) {
      const auto = chance(0.45);
      linkTags.push({ link_id: id, tag_id: tags[t]!.id, origin: auto ? "auto" : "manual" });
      if (auto)
        evaluations.push({ link_id: id, tag_id: tags[t]!.id, probability: 0.82 + Math.round(rand() * 17) / 100, threshold: 0.8, tag_version: 1, description: tags[t]!.description as string, content_version: 1, model: "perf-fixture", evaluated_at: iso(created + 120_000), batch_id: "perf-batch-autotag", chunks: 1 });
    }
  }
  if (hasContent) {
    for (const l of lensSeeds)
      if (l.scope === "library" && chance(l.coverage)) {
        results.push({ link_id: id, lens_id: l.id, answer: JSON.stringify(answerFor(l)), lens_version: 1, content_version: 1, model: "perf-fixture", evaluated_at: iso(created + 180_000), batch_id: `perf-batch-${l.id.slice(5)}` });
        jobs.push(job(`perf-batch-${l.id.slice(5)}`, id, created + 180_000));
      }
    jobs.push(job("perf-batch-extract", id, created));
  }
}
for (const e of evaluations) jobs.push(job("perf-batch-autotag", e.link_id as string, now - 90 * DAY));

const groups = Array.from({ length: 12 }, (_, i) => ({ id: `perf-group-${pad(i, 2)}`, user_id: uid, name: `${cap(pick(WORDS))} ${pick(WORDS)}`, description: sentence(6), color: ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"][i % 9]!, version: 1, created_at: iso(now - 30 * DAY), updated_at: iso(now - 30 * DAY) }));

db.transaction(() => {
  insert("batches", batches);
  insert("tags", tags);
  insert("lenses", lensRows);
  insert("browser_groups", groups);
  insert("links", links);
  insert("link_tags", linkTags);
  insert("tag_evaluations", evaluations);
  insert("lens_results", results);
  insert("jobs", jobs);
})();
db.close();

// Real content in R2 for a spread of links (every k-th one with content), through the product's own endpoint.
const withContent = links.filter((l) => l.content_key).map((l) => l.id as string);
const stride = Math.max(1, Math.floor(withContent.length / Math.max(1, CONTENT)));
const contentLinkIds = withContent.filter((_, i) => i % stride === 0).slice(0, CONTENT);
let stored = 0;
if (contentLinkIds.length && runDir) {
  const session = JSON.parse(readFileSync(join(runDir, "session.json"), "utf8")) as { ui: string; accounts: { email: string; cookie: string }[] };
  const account = session.accounts.find((a) => a.email === EMAIL);
  if (!account) throw new Error(`${EMAIL} has no session in ${runDir}/session.json.`);
  for (const id of contentLinkIds) {
    const size = Math.min(180, Math.max(3, Math.round(Math.exp(2.3 + rand() * 2.2))));
    const response = await fetch(`${session.ui}/api/links/${id}/content`, { method: "PUT", headers: { Cookie: account.cookie, Origin: session.ui, "Content-Type": "application/json" }, body: JSON.stringify({ markdown: markdown(size) }) });
    if (!response.ok) throw new Error(`PUT content ${id} → ${response.status}: ${(await response.text()).slice(0, 200)}`);
    stored++;
    await Bun.sleep(600);
  }
} else if (contentLinkIds.length) console.log("No --run: skipped real content (those links have a content row but an empty document).");

const manifestPath = join(runDir ?? stateDir, "seed-manifest.json");
const manifest = {
  account: EMAIL,
  seed: SEED,
  links: links.length,
  tags: tags.length,
  lenses: lensRows.length,
  groups: groups.length,
  linkTags: linkTags.length,
  lensResults: results.length,
  jobs: jobs.length,
  contentLinkIds: stored ? contentLinkIds : [],
  libraryLenses: lensSeeds.filter((l) => l.scope === "library").map((l) => ({ id: l.id, name: l.name, type: l.type })),
  tagNames: tags.map((t) => t.name),
  topTag: tags[0]!.name,
  topDomain: domains[0],
};
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
console.log(`Seeded ${EMAIL}: ${links.length} links, ${tags.length} tags (${linkTags.length} on links), ${lensRows.length} lenses (${results.length} results), ${groups.length} groups, ${jobs.length} jobs, ${stored} documents in R2.`);
console.log(`Manifest: ${manifestPath}`);
