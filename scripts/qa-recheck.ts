#!/usr/bin/env bun
// qa-recheck (FAC-594): rerun a QA first pass with no agent, after Eng fixed what it found.
//
//   bun scripts/qa-recheck.ts <PR> --lease <id> [--dry-run] [--repo owner/name] [-- <verify.ts up flags>]
//
// The first pass left its journey(s) and criteria.json under the PR number (qa-publish records them in ~/.linklog/qa/<PR>/,
// scripts/lib/qa-record.ts). qa-recheck, in this worktree:
//   1. `slots.ts attach <id>`: binds the lease you were given (docs/agents/heavy-runs.md). Without --lease it exits 75 and
//      starts nothing; with no first pass recorded it exits 1 before anything starts, whether or not it has a lease.
//   2. `qa-up <PR>`: checks out the PR's current head, installs, runs `verify.ts up`.
//   3. `verify.ts run <journey>` for each recorded journey. A failed journey does not stop the others.
//   4. `qa-publish` on a new evidence dir (.cache/qa-recheck/recheck-<PR>-<time>/): each journey's images and videos, and a
//      criteria.json rebuilt from the first pass's. A covered criterion passes when the journey(s) it names (`journey`, else
//      every journey) all pass, and fails otherwise; "not covered" stays as it was. The verdict is "passes" when every journey
//      passed and no criterion failed, else "does not pass". It heads the comment (report.json `verdict`).
//   5. `verify.ts down`, then `slots.ts release <id>`: always, even when a step failed.
//      A criterion QA failed while its journey(s) passed (or have no recorded status) was failed by judgment: nothing a script
//      checks. It goes out "not covered", needing an agent, and the verdict is then "needs a QA pass" (never "passes").
// --dry-run runs everything but posts nothing: qa-publish --dry-run prints the comment a real run would post.
// A recheck does not replace the first pass (qa-publish --no-record). Use it only when the fix didn't change the UI the
// journeys cover; otherwise run a normal QA pass (the guide in .agents/skills/verify-linklog/SKILL.md).
// Exit: 0 verdict "passes" (posted, or printed with --dry-run), 1 "does not pass", "needs a QA pass" or something failed,
// 2 usage, 75 no lease (or qa-up's own 75). Prints `VERDICT: passes|does not pass|needs a QA pass` last.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type JourneyStatus, loadFirstPass } from "./lib/qa-record";
import { type Criterion, loadCriteria } from "./qa-publish";
import { parsePr } from "./qa-up";

const VERIFY = ".agents/skills/verify-linklog/scripts/verify.ts";
const BUSY = 75;
const MEDIA = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".webm", ".mp4"]);
const SCRIPTS = import.meta.dir; // this checkout's copies: the PR head may predate qa-up, qa-publish or slots

class Stop extends Error {
  constructor(message: string, readonly code = 1) {
    super(message);
  }
}

type Report = { status?: string; commit?: string; checks?: { name?: string; ok: boolean; error?: string }[]; error?: string };
type Ran = { name: string; ok: boolean; dir: string | null; report: Report | null };

/** Runs a command on this process's terminal; resolves to its exit code. */
async function run(cwd: string, cmd: string[]) {
  return Bun.spawn(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"] }).exited;
}

/** Runs a command, echoing its output as it arrives, and resolves to its exit code and stdout. */
async function runCaptured(cwd: string, cmd: string[]) {
  const child = Bun.spawn(cmd, { cwd, stdin: "inherit", stdout: "pipe", stderr: "inherit" });
  let out = "";
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    const text = decoder.decode(chunk, { stream: true });
    out += text;
    process.stdout.write(text);
  }
  return { code: await child.exited, out };
}

const journeyName = (path: string) => basename(path, extname(path));

export const JUDGMENT = "failed by QA's judgment, not by a journey check; needs an agent recheck";

/**
 * The first pass's criteria, rebuilt from the journeys that just ran. `before(name)` is a journey's status in the first pass.
 * A criterion that was `fail` while none of its journeys had failed was QA's call, which rerunning a passing journey cannot
 * settle: it becomes "not covered" and `judged` is set.
 */
export function recheckCriteria(first: Criterion[], ran: Ran[], files: (name: string) => string[], before: (name: string) => JourneyStatus): { criteria: Criterion[]; failed: boolean; judged: boolean } {
  let failed = false;
  let judged = false;
  const criteria = first.map((c): Criterion => {
    if (c.result === "not covered") return c;
    const tied = c.journey ? ran.filter((r) => r.name === journeyName(c.journey!)) : ran;
    if (c.result === "fail" && !tied.some((r) => before(r.name) === "failed")) {
      judged = true;
      return { criterion: c.criterion, result: "not covered", evidence: [], note: [JUDGMENT, c.note].filter(Boolean).join("\n\n") };
    }
    const bad = tied.filter((r) => !r.ok);
    const evidence: string[] = [];
    for (const r of tied) {
      const have = files(r.name);
      const same = c.evidence.map((e) => `${r.name}-${e}`).filter((e) => have.includes(e));
      const extra = !r.ok ? [`${r.name}-failed.png`].filter((e) => have.includes(e)) : [];
      const fallback = same.length || extra.length ? [] : [`${r.name}-video.webm`, ...have].filter((e) => have.includes(e)).slice(0, 1);
      for (const e of [...same, ...extra, ...fallback]) if (!evidence.includes(e)) evidence.push(e);
    }
    if (!evidence.length) throw new Stop(`Criterion "${c.criterion}": the journey(s) left no image or video to show.`);
    if (bad.length) failed = true;
    const why = bad.map((r) => {
      const check = r.report?.checks?.find((k) => !k.ok);
      return `Journey \`${r.name}\` failed on the recheck${check ? `: ${check.name ?? "a check"}${check.error ? `, ${check.error}` : ""}` : r.report?.error ? `: ${r.report.error}` : ""}.`;
    });
    return { criterion: c.criterion, result: bad.length ? "fail" : "pass", evidence, note: [c.note, ...why].filter(Boolean).join("\n\n") || undefined };
  });
  return { criteria, failed, judged };
}

function parseRun(out: string, root: string) {
  const line = /^evidence: (.+)$/m.exec(out)?.[1];
  return line ? resolve(root, line.trim()) : null;
}

/** Copies the journey's images and videos into the recheck dir as `<journey>-<file>`. Returns the names it wrote. */
function collect(from: string, into: string, name: string) {
  const names: string[] = [];
  for (const file of readdirSync(from)) {
    const path = join(from, file);
    if (!MEDIA.has(extname(file).toLowerCase()) || !lstatSync(path).isFile()) continue;
    copyFileSync(path, join(into, `${name}-${file}`));
    names.push(`${name}-${file}`);
  }
  return names;
}

async function main() {
  const argv = process.argv.slice(2);
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const upFlags = split < 0 ? [] : argv.slice(split + 1);
  let values: { lease?: string; "dry-run"?: boolean; repo?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: own, allowPositionals: true, options: { lease: { type: "string" }, "dry-run": { type: "boolean" }, repo: { type: "string" } } }));
  } catch {
    values = {};
    positionals = [];
  }
  const pr = parsePr(positionals[0]);
  if (!pr || positionals.length !== 1 || values.repo === "") {
    console.error("Usage: bun scripts/qa-recheck.ts <PR number | #n | PR URL> --lease <id> [--dry-run] [--repo owner/name] [-- <verify.ts up flags>]");
    process.exit(2);
  }

  const first = loadFirstPass(pr);
  if (!first) {
    console.error("no first pass recorded; run a normal QA pass");
    process.exit(1);
  }
  let firstCriteria: Criterion[];
  try {
    firstCriteria = loadCriteria(first.dir);
  } catch (e) {
    console.error(`The recorded first pass of PR #${pr} is unusable (${(e as Error).message}); run a normal QA pass`);
    process.exit(1);
  }
  const names = first.journeys.map(journeyName);
  const unknown = firstCriteria.find((c) => c.journey && !names.includes(journeyName(c.journey)));
  if (unknown) {
    console.error(`Criterion "${unknown.criterion}" names journey "${unknown.journey}", which the first pass did not record (${names.join(", ")}). Run a normal QA pass.`);
    process.exit(1);
  }
  if (new Set(names).size !== names.length) {
    console.error(`The recorded journeys share a file name (${names.join(", ")}); run a normal QA pass.`);
    process.exit(1);
  }

  const lease = values.lease;
  if (!lease) {
    console.error("qa-recheck needs a heavy-run lease: pass --lease <id> (your coordinator requests it; docs/agents/heavy-runs.md). No lease, nothing started. Do not wait or retry; report `needs heavy run` to your coordinator.");
    process.exit(BUSY);
  }
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) {
    console.error("Run qa-recheck inside the worktree that should test the PR.");
    process.exit(1);
  }
  const root = top.stdout.toString().trim();
  const bun = process.execPath;

  // Attach first. A lease that cannot be attached (not active, bound to another worktree) is not ours to release.
  const attached = await run(root, [bun, join(SCRIPTS, "slots.ts"), "attach", lease]);
  if (attached !== 0) {
    console.error(`Could not attach lease ${lease} (exit ${attached}). Nothing was started; report to your coordinator.`);
    process.exit(1);
  }

  let code = 1;
  let verdict: string | null = null;
  let shown: string | null = null; // the verdict, once its comment is posted (or printed by --dry-run)
  try {
    const up = await run(root, [bun, join(SCRIPTS, "qa-up.ts"), String(pr), ...(upFlags.length ? ["--", ...upFlags] : [])]);
    if (up !== 0) throw new Stop(`qa-up failed (exit ${up}); nothing was published.`, up);

    const missing = first.journeys.filter((j) => !existsSync(join(root, j)));
    if (missing.length) throw new Stop(`Recorded journey(s) missing at the PR head: ${missing.join(", ")}. Run a normal QA pass.`);

    const ran: Ran[] = [];
    for (const j of first.journeys) {
      const r = await runCaptured(root, [bun, join(root, VERIFY), "run", join(root, j)]);
      const dir = parseRun(r.out, root);
      let report: Report | null = null;
      try {
        report = dir ? (JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as Report) : null;
      } catch {}
      ran.push({ name: journeyName(j), ok: r.code === 0 && report?.status === "passed", dir: dir && report ? dir : null, report });
    }
    const lost = ran.filter((r) => !r.dir);
    if (lost.length) throw new Stop(`Journey ${lost.map((r) => r.name).join(", ")} left no evidence (the run did not start or crashed); nothing was published.`);

    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
    const dir = join(root, ".cache", "qa-recheck", `recheck-${pr}-${stamp}`);
    mkdirSync(dir, { recursive: true });
    const written = new Map(ran.map((r) => [r.name, collect(r.dir!, dir, r.name)]));
    const statusOf = (name: string): JourneyStatus => first.statuses[first.journeys.find((j) => journeyName(j) === name) ?? ""] ?? "unknown";
    const { criteria, failed, judged } = recheckCriteria(firstCriteria, ran, (name) => written.get(name) ?? [], statusOf);
    const allOk = ran.every((r) => r.ok) && !failed;
    verdict = !allOk ? "does not pass" : judged ? "needs a QA pass" : "passes";
    writeFileSync(join(dir, "criteria.json"), JSON.stringify(criteria, null, 2) + "\n");
    writeFileSync(
      join(dir, "report.json"),
      JSON.stringify({ journey: ran.map((r) => r.name).join(" + "), status: ran.every((r) => r.ok) ? "passed" : "failed", commit: ran[0]!.report?.commit, checks: ran.flatMap((r) => r.report?.checks ?? []), verdict, recheck: { of: first.commit ?? undefined } }, null, 2) + "\n",
    );

    const published = await run(root, [bun, join(SCRIPTS, "qa-publish.ts"), dir, String(pr), "--no-record", ...(values["dry-run"] ? ["--dry-run"] : []), ...(values.repo ? ["--repo", values.repo] : [])]);
    if (published !== 0) throw new Stop(`qa-publish failed (exit ${published}); the evidence is in ${dir}.`);
    shown = verdict;
    code = verdict === "passes" ? 0 : 1;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    console.error(`✗ ${e.message}`);
    code = e.code;
  } finally {
    // Always: stop the stack, then free the lease.
    const verify = join(root, VERIFY);
    if (existsSync(verify)) await run(root, [bun, verify, "down"]);
    await run(root, [bun, join(SCRIPTS, "slots.ts"), "release", lease]);
  }
  if (shown) console.log(`VERDICT: ${shown}`);
  process.exit(code);
}

if (import.meta.main) await main();
