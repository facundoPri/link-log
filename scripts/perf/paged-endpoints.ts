// FAC-599 infinite scroll: the size and server time of the paged list's endpoints on the perf seed, next to the whole
// library they replace. Read-only; it runs against a seeded verify-linklog instance, never a real account.
//
//   bun .agents/skills/verify-linklog/scripts/verify.ts up
//   bun scripts/seed-perf-library.ts --content 0
//   bun scripts/perf/paged-endpoints.ts [--run <verify run dir>] [--runs 3]
//
// Each request goes to the local Worker with Demo A's session, `--runs` times; the table shows the median time (the
// localhost round trip, so mostly server time) and the body's size raw and gzipped (what the edge sends compressed).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const ROOT = resolve(import.meta.dir, "../..");
const RUNS = Number(arg("--runs", "3"));
const runDir = resolve(ROOT, arg("--run") ?? readFileSync(join(ROOT, ".cache/verify-linklog/current"), "utf8").trim());
const session = JSON.parse(readFileSync(join(runDir, "session.json"), "utf8")) as { ui: string; accounts: { email: string; cookie: string }[] };
const manifest = JSON.parse(readFileSync(join(runDir, "seed-manifest.json"), "utf8")) as { account: string; links: number; libraryLenses: { id: string; name: string }[]; topTag: string; topDomain: string };
const account = session.accounts.find((a) => a.email === manifest.account)!;
const headers = { Cookie: account.cookie, Origin: session.ui, "x-linklog-rows": "compact", "Content-Type": "application/json" };

async function measure(path: string, init: RequestInit = {}) {
  const times: number[] = [];
  let body = "";
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    const res = await fetch(`${session.ui}/api${path}`, { ...init, headers });
    body = await res.text();
    times.push(performance.now() - start);
    if (!res.ok) throw new Error(`${path} → ${res.status}: ${body.slice(0, 200)}`);
  }
  times.sort((a, b) => a - b);
  return { ms: times[Math.floor(times.length / 2)]!, raw: body.length, gzip: gzipSync(body).length, body };
}

const library = JSON.parse((await measure("/library")).body) as { tags: { id: string; name: string }[]; links: { url: string }[] };
const topTag = library.tags.find((t) => t.name === manifest.topTag)!.id;
const lens = manifest.libraryLenses[0]!;

// The 20th page of the whole list: follow the cursor there once, then measure that request.
let cursor: string | null = null;
for (let i = 0; i < 19; i++) cursor = (JSON.parse((await measure(`/links?limit=50${cursor ? `&cursor=${cursor}` : ""}`)).body) as { next: string }).next;

const rows: [string, string, RequestInit?][] = [
  ["GET /library (today: every link)", "/library"],
  ["GET /links, first page of 50", "/links"],
  ["GET /links, 20th page of 50", `/links?cursor=${cursor}`],
  ["GET /links, oldest first", "/links?asc=1"],
  ["GET /links, search \"cache latency\"", "/links?q=cache%20latency"],
  ["GET /links, search \"zzqx\" (no match)", "/links?q=zzqx"],
  ["GET /links, top tag + search \"a\"", `/links?tags=${topTag}&q=a`],
  ["GET /links, top domain, untagged", `/links?domain=${manifest.topDomain}&view=untagged`],
  [`GET /links, lens view (${lens.name})`, `/links?view=lens:${lens.id}`],
  ["GET /links/ids, whole library", "/links/ids"],
  ["GET /links/ids, search \"cache\"", "/links/ids?q=cache"],
  [`GET /lenses/:id/verdicts (${lens.name})`, `/lenses/${lens.id}/verdicts`],
  ["GET /domains", "/domains"],
  ["POST /links/lookup, 200 URLs", "/links/lookup", { method: "POST", body: JSON.stringify({ urls: library.links.slice(0, 200).map((l) => l.url) }) }],
];

console.log(`Perf seed: ${manifest.links} links, ${manifest.account}. Median of ${RUNS}.\n`);
console.log("| Request | Server time (ms) | Body | Gzipped |");
console.log("|---|---:|---:|---:|");
const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
for (const [name, path, init] of rows) {
  const m = await measure(path, init);
  console.log(`| ${name} | ${m.ms.toFixed(0)} | ${kb(m.raw)} | ${kb(m.gzip)} |`);
}
