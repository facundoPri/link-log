// Summarizes a Chrome trace saved by baseline.ts (`*.json.gz`): where the renderer's main thread spent its time,
// and the hottest functions of the app mapped back to src/ through the bundle's source map.
//
//   bun scripts/perf/analyze-trace.ts <trace.json.gz> --map <app.js.map> [--top 25] [--from <ms> --to <ms>]
//
// Output is Markdown: main-thread time by activity, long tasks, and a table of functions ranked by self time
// (own time) and total time (own + callees), each with its src/ file:line. Samples come from V8's CPU profiler
// (`disabled-by-default-v8.cpu_profiler`), recorded at ~1 kHz (a call shorter than that can be missed).
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { SourceMap } from "node:module";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const file = process.argv[2];
if (!file) throw new Error("Usage: bun scripts/perf/analyze-trace.ts <trace.json.gz> --map <app.js.map>");
const TOP = Number(arg("--top") ?? 25);
const raw = file.endsWith(".gz") ? gunzipSync(readFileSync(file)) : readFileSync(file);
const parsed = JSON.parse(raw.toString("utf8"));
const events: any[] = Array.isArray(parsed) ? parsed : parsed.traceEvents;
const map = arg("--map") ? new SourceMap(JSON.parse(readFileSync(arg("--map")!, "utf8"))) : null;

// The renderer main thread: the thread that ran the most RunTask time.
const busyByThread = new Map<string, number>();
for (const e of events) if (e.name === "RunTask" && e.ph === "X") busyByThread.set(`${e.pid}:${e.tid}`, (busyByThread.get(`${e.pid}:${e.tid}`) ?? 0) + e.dur);
const mainKey = [...busyByThread.entries()].sort((a, b) => b[1] - a[1])[0]![0];
const [mainPid, mainTid] = mainKey.split(":").map(Number);
const onMain = (e: any) => e.pid === mainPid && e.tid === mainTid;
const t0 = Math.min(...events.filter((e) => e.ts && onMain(e)).map((e) => e.ts));
const from = arg("--from") ? t0 + Number(arg("--from")) * 1000 : -Infinity;
const to = arg("--to") ? t0 + Number(arg("--to")) * 1000 : Infinity;
const inWindow = (e: any) => e.ts >= from && e.ts <= to;

const sum = (names: string[]) => {
  const xs = events.filter((e) => onMain(e) && e.ph === "X" && names.includes(e.name) && inWindow(e));
  return { ms: xs.reduce((a, e) => a + e.dur, 0) / 1000, n: xs.length, max: Math.max(0, ...xs.map((e) => e.dur)) / 1000 };
};
const groups: [string, string[]][] = [
  ["Main-thread tasks (RunTask)", ["RunTask"]],
  ["Scripting: function calls", ["FunctionCall"]],
  ["Scripting: script evaluation", ["EvaluateScript", "v8.compile", "v8.run"]],
  ["Scripting: event handlers", ["EventDispatch"]],
  ["Scripting: timers and frames", ["TimerFire", "FireAnimationFrame", "RunMicrotasks"]],
  ["Rendering: style recalculation", ["UpdateLayoutTree"]],
  ["Rendering: layout", ["Layout"]],
  ["Rendering: pre-paint and layerize", ["PrePaint", "Layerize", "UpdateLayer"]],
  ["Painting", ["Paint"]],
  ["Compositing commit", ["Commit"]],
  ["Garbage collection", ["MajorGC", "MinorGC", "V8.GC_MC_BACKGROUND_MARKING"]],
  ["Parse HTML", ["ParseHTML"]],
  ["Image decode", ["Decode Image", "ImageDecodeTask"]],
];
const out: string[] = [`## ${file.split("/").pop()}`, "", "| Main-thread activity | Time (ms) | Events | Longest (ms) |", "|---|---:|---:|---:|"];
for (const [label, names] of groups) {
  const s = sum(names);
  if (s.n) out.push(`| ${label} | ${s.ms.toFixed(0)} | ${s.n} | ${s.max.toFixed(0)} |`);
}
const tasks = events.filter((e) => onMain(e) && e.name === "RunTask" && e.ph === "X" && e.dur >= 50_000 && inWindow(e)).sort((a, b) => b.dur - a.dur);
out.push("", `Long tasks (≥ 50 ms): ${tasks.length}, total blocking ${(tasks.reduce((a, e) => a + e.dur - 50_000, 0) / 1000).toFixed(0)} ms. Longest: ${tasks.slice(0, 5).map((e) => `${(e.dur / 1000).toFixed(0)} ms at ${((e.ts - t0) / 1000).toFixed(0)} ms`).join(", ") || "none"}.`);

// CPU profile: rebuild the call tree from every chunk of the main thread's profile.
type Node = { id: number; parent?: number; fn: string; url: string; line: number; col: number; self: number };
const nodes = new Map<number, Node>();
const sampleTime = new Map<number, number>();
let profiles = 0;
for (const e of events) {
  if (e.name === "Profile") profiles++;
  if (e.name !== "ProfileChunk" || e.pid !== mainPid) continue;
  const chunk = e.args?.data?.cpuProfile;
  if (!chunk) continue;
  for (const n of chunk.nodes ?? []) nodes.set(n.id, { id: n.id, parent: n.parent, fn: n.callFrame.functionName || "(anonymous)", url: n.callFrame.url, line: n.callFrame.lineNumber, col: n.callFrame.columnNumber, self: 0 });
  const deltas: number[] = e.args.data.timeDeltas ?? [];
  const samples: number[] = chunk.samples ?? [];
  // Children list the parent only in the node that introduces them; later chunks may add parents by `children`.
  for (const n of chunk.nodes ?? []) for (const c of n.children ?? []) if (nodes.has(c)) nodes.get(c)!.parent = n.id;
  samples.forEach((id, i) => sampleTime.set(id, (sampleTime.get(id) ?? 0) + (deltas[i] ?? 0)));
}
function source(n: Node) {
  if (!n.url) return n.fn === "(program)" || n.fn === "(idle)" || n.fn === "(garbage collector)" ? n.fn : `${n.fn}`;
  if (!n.url.includes("chunk-")) return `${n.fn} ${n.url.replace(/^https?:\/\/[^/]+/, "")}:${n.line + 1}`;
  const entry = map?.findEntry(n.line, n.col) as { name?: string; originalSource?: string; originalLine?: number } | undefined;
  if (entry?.originalSource) {
    const where = String(entry.originalSource).replace(/^.*?(src\/|node_modules\/)/, "$1");
    return `${entry.name || n.fn} ${where}:${(entry.originalLine ?? 0) + 1}`;
  }
  return `${n.fn} bundle:${n.line + 1}:${n.col}`;
}
if (nodes.size) {
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  let all = 0;
  for (const [id, us] of sampleTime) {
    const n = nodes.get(id);
    if (!n) continue;
    all += us;
    const key = source(n);
    if (!["(idle)", "(program)", "(root)"].includes(n.fn)) self.set(key, (self.get(key) ?? 0) + us);
    // Total time counts a function once per sample, however deep its recursion.
    const seen = new Set<string>();
    for (let cur: Node | undefined = n; cur; cur = cur.parent !== undefined ? nodes.get(cur.parent) : undefined) {
      const k = source(cur);
      if (seen.has(k)) continue;
      seen.add(k);
      if (!["(idle)", "(program)", "(root)"].includes(cur.fn)) total.set(k, (total.get(k) ?? 0) + us);
    }
  }
  const pkg = (k: string) => { const w = k.split(" ").at(-1) ?? ""; const m = w.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/); return m ? m[1]! : w.startsWith("src/") ? "src/ (app code)" : w.startsWith("bundle:") ? "bundle (unmapped)" : "(browser, GC, native)"; };
  const byPackage = new Map<string, number>();
  for (const [k, us] of self) byPackage.set(pkg(k), (byPackage.get(pkg(k)) ?? 0) + us);
  const rank = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP);
  const busy = [...sampleTime.entries()].filter(([id]) => !["(idle)", "(root)"].includes(nodes.get(id)?.fn ?? "")).reduce((a, [, us]) => a + us, 0);
  out.push("", `CPU profile: ${profiles} profile(s), ${(busy / 1000).toFixed(0)} ms sampled outside idle.`, "", "| Self (ms) | Function (src file:line) |", "|---:|---|", ...rank(self).map(([k, us]) => `| ${(us / 1000).toFixed(0)} | ${k} |`));
  out.push("", "| Self time by package | ms |", "|---|---:|", ...[...byPackage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, us]) => `| ${k} | ${(us / 1000).toFixed(0)} |`));
  const srcTotal = new Map([...total].filter(([k]) => k.split(" ").at(-1)!.startsWith("src/")));
  out.push("", "| Total in app code (ms, own + callees) | Function (src file:line) |", "|---:|---|", ...rank(srcTotal).map(([k, us]) => `| ${(us / 1000).toFixed(0)} | ${k} |`));
} else out.push("", "No CPU profile in this trace.");
console.log(out.join("\n"));
