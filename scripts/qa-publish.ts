#!/usr/bin/env bun
// qa-publish (FAC-576): turns an evidence directory into one PR comment that maps each acceptance criterion to its proof.
//
//   bun scripts/qa-publish.ts <evidence-dir> <PR> [--dry-run] [--repo owner/name] [--journey <file>]... [--no-record]
//
// <evidence-dir> is what a journey run wrote (.cache/verify-linklog/<run>/evidence/<journey>-<time>/) or any folder you
// collected evidence in. It must hold `criteria.json`, written by the QA worker:
//
//   [
//     { "criterion": "Saving a link from the dialog adds it to the library", "result": "pass",
//       "evidence": ["01-saved.png", "video.webm"], "note": "Confirmed again after a reload." },
//     { "criterion": "Nothing overflows at 320px", "result": "fail", "evidence": ["selection-bar-320.png"] },
//     { "criterion": "Works in the extension", "result": "not covered", "note": "Needs bun run test:browser." }
//   ]
//
// `result` is pass, fail or "not covered" (the only one that may have no evidence). `evidence` lists files relative to the
// evidence dir: PNG, JPEG, GIF or WebP are uploaded as they are; a WebM or MP4 video becomes `.publish/<name>.mp4` and
// `.publish/<name>.gif` with ffmpeg, and the GIF is uploaded (`gh pr-image` takes images, not video; the MP4 stays local).
// Text evidence (ARIA snapshots, JSON) goes in `note`. If `report.json` is there, the comment starts with the journey's result.
//
// Only files that resolve inside the evidence dir are taken: no absolute paths, no `..`, and a symlink or a symlinked folder
// that leads out is refused. That is what keeps a whole-screen capture (screencapture) or any other file from being posted.
// --dry-run validates, prints the plan and the comment with placeholder URLs, and runs nothing and writes nothing.
//
// First pass record (FAC-594): after it posts, qa-publish saves what `qa-recheck <PR>` needs to rerun this pass with no
// agent: the journey(s) that ran (from report.json, or each --journey, a path in this repo) and a copy of criteria.json, in
// ~/.linklog/qa/<PR>/ (LINKLOG_QA_DIR; see scripts/lib/qa-record.ts). A criterion may name the journey that proves it:
// { "criterion": "...", "journey": "add-link", ... } (file name without .ts); without one it depends on every journey.
// A first pass that ran several journeys passes each with --journey. It also records each journey's status (report.json's;
// "unknown" for the others): qa-recheck cannot recheck by script a criterion QA failed while its journey passed.
// qa-recheck publishes with --no-record, so its own comment does not replace the first pass. A `verdict` (and `recheck: { of: <sha> }`) in report.json heads the comment.
// Exit: 0 done, 1 refused or failed, 2 usage.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { type JourneyStatus, recordFirstPass } from "./lib/qa-record";
import { parsePr } from "./qa-up";

const IMAGES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const VIDEOS = new Set([".webm", ".mp4"]);
const RESULTS = { pass: "✅ pass", fail: "❌ fail", "not covered": "⚠️ not covered" } as const;
type Result = keyof typeof RESULTS;
export type Criterion = { criterion: string; result: Result; evidence: string[]; note?: string; journey?: string };
/** One file the comment shows: uploaded as is, or the GIF made from a video. */
type Item = { file: string; convertFrom?: string };

class Refused extends Error {}

/** The criteria in `<root>/criteria.json`, checked: every criterion has a result, and anything but a gap has evidence. */
export function loadCriteria(root: string): Criterion[] {
  const path = join(root, "criteria.json");
  if (!existsSync(path)) {
    throw new Refused(`${path} is missing. Write one: a list of { "criterion", "result": "pass" | "fail" | "not covered", "evidence": [files in this dir], "note" }. See the header of scripts/qa-publish.ts.`);
  }
  let rows: unknown;
  try {
    rows = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Refused(`criteria.json is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(rows) || !rows.length) throw new Refused("criteria.json must be a non-empty list: one entry per acceptance criterion.");
  return rows.map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const name = typeof r.criterion === "string" ? r.criterion.replace(/\s+/g, " ").trim() : "";
    if (!name) throw new Refused(`criteria.json entry ${i + 1} has no "criterion" text.`);
    if (!(typeof r.result === "string" && r.result in RESULTS)) throw new Refused(`Criterion "${name}": "result" must be pass, fail or "not covered" (got ${JSON.stringify(r.result)}).`);
    const evidence = r.evidence === undefined ? [] : r.evidence;
    if (!Array.isArray(evidence) || evidence.some((e) => typeof e !== "string")) throw new Refused(`Criterion "${name}": "evidence" must be a list of file names.`);
    if (r.result !== "not covered" && !evidence.length) throw new Refused(`Criterion "${name}" is ${r.result} but has no evidence. Every criterion needs a file, or the result "not covered" with a note saying why.`);
    return { criterion: name, result: r.result as Result, evidence: evidence as string[], note: typeof r.note === "string" ? r.note : undefined, journey: typeof r.journey === "string" && r.journey ? r.journey : undefined };
  });
}

/**
 * The absolute path of an evidence file, or a Refused error. A file is taken only when its real path is inside the real
 * evidence dir, so a symlink or a symlinked folder cannot lead out of it.
 */
export function evidenceFile(root: string, name: string): string {
  const outside = `"${name}" is not inside the evidence dir. qa-publish takes only files written there (never a screencapture of the screen).`;
  if (isAbsolute(name) || name.split(/[\\/]/).includes("..")) throw new Refused(outside);
  const path = join(root, name);
  if (!existsSync(path)) throw new Refused(`"${name}" does not exist in the evidence dir.`);
  const real = realpathSync(path);
  if (real !== root && !real.startsWith(root + sep)) throw new Refused(outside);
  if (!statSync(real).isFile() || lstatSync(path).isDirectory()) throw new Refused(`"${name}" is not a file in the evidence dir.`);
  const ext = extname(name).toLowerCase();
  if (!IMAGES.has(ext) && !VIDEOS.has(ext)) throw new Refused(`"${name}" is not an image or a video. Put text evidence (ARIA snapshots, JSON) in the criterion's note.`);
  return real;
}

/** Everything the comment shows, once each, in the order criteria list them. */
function itemsOf(root: string, criteria: Criterion[]): Map<string, Item> {
  const items = new Map<string, Item>();
  for (const c of criteria) {
    for (const name of c.evidence) {
      const real = evidenceFile(root, name);
      if (items.has(name)) continue;
      items.set(name, VIDEOS.has(extname(name).toLowerCase()) ? { file: join(root, ".publish", `${basename(name, extname(name))}.gif`), convertFrom: real } : { file: real });
    }
  }
  return items;
}

function header(root: string) {
  const path = join(root, "report.json");
  if (!existsSync(path)) return "";
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as { journey?: string; status?: string; commit?: string; checks?: { ok: boolean }[]; verdict?: string; recheck?: { of?: string } };
    const checks = r.checks ?? [];
    const verdict = typeof r.verdict === "string" ? `Verdict: **${r.verdict}**\n\n` : "";
    const recheck = r.recheck ? `Recheck by script of the first pass${r.recheck.of ? ` recorded on \`${r.recheck.of}\`` : ""}, no agent.\n\n` : "";
    return `${verdict}${recheck}**Journey** \`${basename(r.journey ?? "unknown", ".ts")}\`: ${String(r.status ?? "unknown").toUpperCase()}, ${checks.filter((c) => c.ok).length}/${checks.length} checks, on \`${r.commit ?? "unknown"}\`\n\n`;
  } catch {
    return "";
  }
}

/** The comment. `markdown(file)` is the image Markdown for an uploaded file. */
export function renderComment(root: string, criteria: Criterion[], items: Map<string, Item>, markdown: (file: string) => string) {
  const sections = criteria.map((c, i) => {
    const shown = c.evidence.map((name) => {
      const item = items.get(name)!;
      const video = item.convertFrom ? `\n_Full-quality video, kept locally: \`${relative(root, join(root, ".publish", `${basename(item.file, ".gif")}.mp4`))}\` in ${basename(root)}_` : "";
      return markdown(item.file) + (video ? `\n${video}` : "");
    });
    return [`### ${i + 1}. ${c.criterion}: ${RESULTS[c.result]}`, c.note ?? "", ...shown].filter(Boolean).join("\n\n");
  });
  return `## QA evidence\n\n${header(root)}Evidence dir: \`${basename(root)}\`\n\n${sections.join("\n\n")}\n`;
}

function plan(root: string, items: Map<string, Item>) {
  const rel = (p: string) => relative(root, p);
  const lines: string[] = [];
  for (const item of items.values()) {
    if (item.convertFrom) lines.push(`convert ${rel(item.convertFrom)} → ${rel(item.file).replace(/\.gif$/, ".mp4")} and ${rel(item.file)}`);
  }
  for (const item of items.values()) lines.push(`upload ${rel(item.file)}`);
  return lines;
}

function tool(cmd: string[], what: string) {
  const p = Bun.spawnSync(cmd);
  if (p.exitCode !== 0) throw new Refused(`${what} failed (exit ${p.exitCode}):\n${p.stderr.toString().trim() || p.stdout.toString().trim()}`);
  return p.stdout.toString().trim();
}

function convert(from: string, gif: string) {
  mkdirSync(join(gif, ".."), { recursive: true });
  const mp4 = gif.replace(/\.gif$/, ".mp4");
  const base = ["ffmpeg", "-y", "-loglevel", "error", "-i", from];
  // Even dimensions for yuv420p; the GIF is small (640 px, 8 fps) so GitHub accepts it.
  tool([...base, "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", mp4], `ffmpeg (${basename(mp4)})`);
  tool([...base, "-vf", "fps=8,scale=640:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse", "-loop", "0", gif], `ffmpeg (${basename(gif)})`);
}

/**
 * The journeys this first pass ran, as paths in the repo (each --journey, else the one report.json names), each with the
 * status report.json gives it ("unknown" for a journey whose report is not in this evidence dir). A string is why not.
 */
function journeysOf(root: string, flags: string[]): { journeys: string[]; statuses: Record<string, JourneyStatus> } | string {
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) return "run qa-publish inside the repo checkout, so the journeys can be recorded as paths in it";
  const repo = realpathSync(top.stdout.toString().trim());
  let named = flags;
  let reported: { rel: string; status: JourneyStatus } | null = null;
  try {
    const r = JSON.parse(readFileSync(join(root, "report.json"), "utf8")) as { journey?: unknown; status?: unknown };
    if (typeof r.journey === "string" && r.journey) {
      const rel = relative(repo, resolve(repo, r.journey));
      reported = { rel, status: r.status === "passed" || r.status === "failed" ? r.status : "unknown" };
      if (!named.length) named = [r.journey];
    }
  } catch {}
  if (!named.length) return "no journey is known (no report.json, no --journey)";
  const rels: string[] = [];
  for (const j of named) {
    const abs = resolve(repo, j);
    const rel = relative(repo, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return `journey ${j} is outside the repo`;
    if (!rels.includes(rel)) rels.push(rel);
  }
  return { journeys: rels, statuses: Object.fromEntries(rels.map((r) => [r, reported?.rel === r ? reported.status : "unknown"])) as Record<string, JourneyStatus> };
}

async function main() {
  let values: { "dry-run"?: boolean; repo?: string; journey?: string[]; "no-record"?: boolean };
  let positional: string[];
  try {
    ({ values, positionals: positional } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { "dry-run": { type: "boolean" }, repo: { type: "string" }, journey: { type: "string", multiple: true }, "no-record": { type: "boolean" } } }));
  } catch {
    positional = [];
    values = {};
  }
  const dryRun = !!values["dry-run"];
  const repo = values.repo;
  const pr = parsePr(positional[1]);
  if (positional.length !== 2 || !pr || repo === "") {
    console.error("Usage: bun scripts/qa-publish.ts <evidence-dir> <PR number> [--dry-run] [--repo owner/name] [--journey <file>]... [--no-record]");
    process.exit(2);
  }
  try {
    const dir = resolve(positional[0]!);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Refused(`${dir} is not a directory.`);
    const root = realpathSync(dir);
    const criteria = loadCriteria(root);
    const items = itemsOf(root, criteria);
    const target = repo ? ["--repo", repo] : [];

    if (dryRun) {
      console.log(`dry run: PR #${pr}${repo ? ` in ${repo}` : ""}, ${criteria.length} criteria, ${items.size} files\n${plan(root, items).join("\n")}\n\n---\n`);
      console.log(renderComment(root, criteria, items, (file) => `![${basename(file)}](<url of ${basename(file)} after upload>)`));
      return;
    }

    const needsVideo = [...items.values()].some((i) => i.convertFrom);
    if (needsVideo && !Bun.which("ffmpeg")) throw new Refused("ffmpeg is not installed, and a video needs converting. Install it (brew install ffmpeg) and run again; nothing was uploaded.");
    for (const item of items.values()) if (item.convertFrom) convert(item.convertFrom, item.file);

    const uploaded = new Map<string, string>();
    for (const item of items.values()) {
      if (uploaded.has(item.file)) continue;
      const out = tool(["gh", "pr-image", "upload", item.file, "--pr", String(pr), ...target], `gh pr-image upload ${basename(item.file)}`);
      const md = out.split("\n").find((l) => l.startsWith("!["));
      if (!md) throw new Refused(`gh pr-image upload ${basename(item.file)} printed no image Markdown:\n${out}`);
      uploaded.set(item.file, md);
    }
    const body = renderComment(root, criteria, items, (file) => uploaded.get(file)!);
    mkdirSync(join(root, ".publish"), { recursive: true });
    const bodyFile = join(root, ".publish", "comment.md");
    writeFileSync(bodyFile, body);
    console.log(tool(["gh", "pr", "comment", String(pr), "--body-file", bodyFile, ...target], "gh pr comment"));

    if (!values["no-record"]) {
      const known = journeysOf(root, values.journey ?? []);
      if (typeof known === "string") console.error(`first pass not recorded: ${known}. qa-recheck ${pr} will say there is no first pass.`);
      else {
        let commit: string | null = null;
        try {
          commit = (JSON.parse(readFileSync(join(root, "report.json"), "utf8")) as { commit?: string }).commit ?? null;
        } catch {}
        console.log(`first pass recorded: ${recordFirstPass(pr, { ...known, commit, criteriaFile: join(root, "criteria.json") })}`);
      }
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
