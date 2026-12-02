// FAC-594: `qa-recheck <PR> --lease <id>` reruns the first pass's journey(s) with no agent: attach, qa-up, each journey,
// qa-publish with a verdict, down, release. Nothing heavy starts here. The "remote" is a local bare repo with a fake
// refs/pull/7/head, the worktree's verify.ts is a stub that records its calls and writes journey evidence, gh and ffmpeg
// are stubs on PATH, and the slot ledger is a real one in a temp dir (slots.ts attach/release run for real).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(90_000);

const QA_RECHECK = resolve(import.meta.dir, "../scripts/qa-recheck.ts");
const SLOTS = resolve(import.meta.dir, "../scripts/slots.ts");
const VERIFY = ".agents/skills/verify-linklog/scripts/verify.ts";
const JOURNEYS = ".agents/skills/verify-linklog/journeys";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let dir: string, remote: string, work: string, calls: string, ghLog: string, bin: string, ledger: string, qaStore: string;

const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};
function commit(cwd: string, files: Record<string, string>, message: string) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), body);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * A verify.ts stand-in. `up` fails when the checkout has up-fails.txt; `run <journey>` fails when the journey file says FAIL,
 * and writes evidence the way the real one does (report.json, 01-saved.png, video.webm, failed.png on failure).
 */
const stubVerify = (log: string) => `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
const [cmd, file] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cmd, file: file ?? null, slotMarker: process.env.LINKLOG_SLOT ?? null, slotFile: existsSync(".cache/slot"), cwd: process.cwd() }) + "\\n");
if (cmd === "up") process.exit(existsSync("up-fails.txt") ? 1 : 0);
if (cmd === "run") {
  const fail = readFileSync(file, "utf8").includes("FAIL");
  const dir = ".cache/verify-linklog/run/evidence/" + basename(file, ".ts") + "-20261201-1430";
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/report.json", JSON.stringify({ journey: resolve(file), commit: "abc1234", status: fail ? "failed" : "passed", checks: [{ name: "it works", ok: !fail }] }));
  writeFileSync(dir + "/01-saved.png", Buffer.from(${JSON.stringify(PNG.toString("base64"))}, "base64"));
  writeFileSync(dir + "/video.webm", "webm");
  if (fail) writeFileSync(dir + "/failed.png", Buffer.from(${JSON.stringify(PNG.toString("base64"))}, "base64"));
  console.log((fail ? "FAILED" : "PASSED") + ": 1 checks\\nevidence: " + dir);
  process.exit(fail ? 1 : 0);
}
process.exit(0);
`;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "qa-recheck-")));
  remote = join(dir, "remote.git");
  work = join(dir, "work");
  calls = join(dir, "calls.jsonl");
  ghLog = join(dir, "gh.jsonl");
  bin = join(dir, "bin");
  ledger = join(dir, "ledger");
  qaStore = join(dir, "qa-store");
  mkdirSync(bin);
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", remote);
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "fake-linklog", private: true }));
  writeFileSync(join(work, ".gitignore"), "node_modules\n.cache\n");
  commit(work, { [VERIFY]: stubVerify(calls) }, "main");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "pr-7");
  const sha = commit(work, { [`${JOURNEYS}/alpha.ts`]: "export default async () => {};\n", [`${JOURNEYS}/beta.ts`]: "export default async () => {};\n" }, "the PR");
  git(work, "push", "-q", "origin", `${sha}:refs/pull/7/head`);
  git(work, "checkout", "-q", "main");
  git(work, "branch", "-q", "-D", "pr-7");
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bun\nimport { appendFileSync, writeFileSync, readFileSync } from "node:fs";\nconst a = process.argv.slice(2);\nappendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ tool: ${JSON.stringify(name)}, args: a, body: a.includes("--body-file") ? readFileSync(a[a.indexOf("--body-file") + 1], "utf8") : null }) + "\\n");\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("ffmpeg", `writeFileSync(a[a.length - 1], "converted");`);
  stub(
    "gh",
    `if (a[0] === "pr-image" && a[1] === "upload") { const f = a[2]; console.log("![" + f.split("/").pop() + "](https://example.test/" + f.split("/").pop() + ")"); }
else if (a[0] === "pr" && a[1] === "comment") console.log("https://github.com/o/r/pull/7#issuecomment-1");
else { console.error("unexpected gh " + a.join(" ")); process.exit(1); }`,
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = (extra: Record<string, string> = {}) => {
  const base = { ...process.env, PATH: `${bin}:${process.env.PATH}`, LINKLOG_SLOTS_DIR: ledger, LINKLOG_SLOT_NOTIFY_CMD: "true", LINKLOG_SLOTS_SKIP_PORT_CHECK: "1", LINKLOG_QA_DIR: qaStore, CI: "", ...extra } as Record<string, string | undefined>;
  delete base.LINKLOG_SLOT; // never in the worker's shell: cleanup would kill it
  return base as Record<string, string>;
};
const slots = (...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, SLOTS, ...args], { cwd: work, env: env() });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};
/** A granted lease, as the coordinator would hand one over. */
const lease = () => /GRANTED (\S+)/.exec(slots("request", "--kind", "verify", "--owner", "bot:test", "--label", "FAC-594").out)![1]!;
const leaseActive = (id: string) => !/nothing to release/.test(slots("release", id).out);

function recheck(args: string[]) {
  const p = Bun.spawnSync([process.execPath, QA_RECHECK, ...args], { cwd: work, env: env() });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const recorded = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cmd: string; file: string | null; slotMarker: string | null; slotFile: boolean }) : []);
const posted = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool: string; args: string[]; body: string | null }) : []);

/** What a first pass leaves (the format scripts/lib/qa-record.ts writes): journeys, and criteria.json. */
function firstPass(pr: number, criteria: unknown, journeys = [`${JOURNEYS}/alpha.ts`, `${JOURNEYS}/beta.ts`], statuses: Record<string, string> | undefined = Object.fromEntries(journeys.map((j) => [j, "passed"]))) {
  const root = join(qaStore, String(pr));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "first-pass.json"), JSON.stringify({ pr, commit: "1111111", recordedAt: "2026-12-01T14:30:00.000Z", journeys, statuses }));
  writeFileSync(join(root, "criteria.json"), JSON.stringify(criteria, null, 2));
}
const CRITERIA = [
  { criterion: "Alpha does its thing", result: "pass", journey: "alpha", evidence: ["01-saved.png", "video.webm"], note: "Confirmed after a reload." },
  { criterion: "Beta does its thing", result: "pass", journey: "beta", evidence: ["01-saved.png"] },
  { criterion: "Extension flow", result: "not covered", note: "Needs test:browser." },
];
/** Rewrites a journey in the PR head so the stub run fails (the stub reads FAIL in the file). */
function breakJourney(name: string) {
  const sha = git(work, "ls-remote", "origin", "refs/pull/7/head").split("\t")[0]!;
  git(work, "fetch", "-q", "origin", "refs/pull/7/head");
  git(work, "checkout", "-q", "-b", "pr-7b", sha);
  const next = commit(work, { [`${JOURNEYS}/${name}.ts`]: "// FAIL\nexport default async () => {};\n" }, "break a journey");
  git(work, "push", "-q", "-f", "origin", `${next}:refs/pull/7/head`);
  git(work, "checkout", "-q", "main");
  git(work, "branch", "-q", "-D", "pr-7b");
}

describe("qa-recheck: nothing recorded", () => {
  test("no first pass for the PR: non-zero exit, says to run a normal QA pass, starts nothing", () => {
    const id = lease();
    const head = git(work, "rev-parse", "HEAD");
    const r = recheck(["7", "--lease", id]);
    expect(r.code).not.toBe(0);
    expect(r.code).not.toBe(75);
    expect(r.err).toContain("no first pass recorded; run a normal QA pass");
    expect(recorded()).toEqual([]);
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
    expect(leaseActive(id)).toBe(true); // the lease was never attached or released: it is the coordinator's
  });

  test("a first pass for another PR does not count", () => {
    firstPass(8, CRITERIA);
    const r = recheck(["7", "--lease", lease()]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("no first pass recorded; run a normal QA pass");
  });

  test("a criterion naming a journey that was not recorded is refused before anything starts", () => {
    firstPass(7, [{ criterion: "Gamma", result: "pass", journey: "gamma", evidence: ["01-saved.png"] }]);
    const r = recheck(["7", "--lease", lease()]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/gamma/);
    expect(recorded()).toEqual([]);
  });
});

describe("qa-recheck: heavy-run slots", () => {
  test("without a lease it exits 75 and starts nothing", () => {
    firstPass(7, CRITERIA);
    const head = git(work, "rev-parse", "HEAD");
    const r = recheck(["7"]);
    expect(r.code).toBe(75);
    expect(r.err).toMatch(/--lease/);
    expect(r.err).toMatch(/do not wait or retry/i);
    expect(recorded()).toEqual([]);
    expect(posted()).toEqual([]);
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
  });

  test("attach comes first and release last: the stack runs on the lease, and the lease is free at the end", () => {
    firstPass(7, CRITERIA);
    const id = lease();
    const r = recheck(["7", "--lease", id, "--dry-run"]);
    expect(r.code, r.err + r.out).toBe(0);
    const [up] = recorded();
    expect(up!.cmd).toBe("up");
    expect(up!.slotFile).toBe(true); // .cache/slot (written by attach) existed when up started
    expect(up!.slotMarker).toBeNull(); // the script never sets LINKLOG_SLOT itself
    expect(leaseActive(id)).toBe(false); // released
  });

  test("a lease that is not active stops before qa-up", () => {
    firstPass(7, CRITERIA);
    const r = recheck(["7", "--lease", "nope"]);
    expect(r.code).not.toBe(0);
    expect(recorded()).toEqual([]);
  });
});

describe("qa-recheck: the run", () => {
  test("all criteria pass: up, each journey, publish with verdict 'passes', down, release", () => {
    firstPass(7, CRITERIA);
    const id = lease();
    const r = recheck(["7", "--lease", id]);
    expect(r.code, r.err + r.out).toBe(0);
    expect(recorded().map((c) => c.cmd + (c.file ? ` ${c.file.split("/").pop()}` : ""))).toEqual(["up", "run alpha.ts", "run beta.ts", "down"]);
    expect(r.out).toMatch(/VERDICT: passes/);
    const comment = posted().find((c) => c.tool === "gh" && c.args[1] === "comment")!;
    expect(comment.args).toContain("7");
    expect(comment.body).toMatch(/Verdict: \*\*passes\*\*/);
    expect(comment.body).toMatch(/Alpha does its thing: ✅ pass/);
    expect(comment.body).toMatch(/Beta does its thing: ✅ pass/);
    expect(comment.body).toMatch(/Extension flow: ⚠️ not covered/);
    expect(comment.body).toContain("Needs test:browser.");
    expect(comment.body).toContain("alpha"); // the new evidence is the recheck's own
    expect(leaseActive(id)).toBe(false);
    // The recheck did not replace the first pass.
    expect(JSON.parse(readFileSync(join(qaStore, "7", "first-pass.json"), "utf8")).commit).toBe("1111111");
  });

  test("a journey fails: the verdict is 'does not pass', its criterion fails, down and release still run", () => {
    firstPass(7, CRITERIA);
    breakJourney("beta");
    const id = lease();
    const r = recheck(["7", "--lease", id]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/VERDICT: does not pass/);
    expect(recorded().map((c) => c.cmd)).toEqual(["up", "run", "run", "down"]); // the other journey still ran
    const comment = posted().find((c) => c.tool === "gh" && c.args[1] === "comment")!;
    expect(comment.body).toMatch(/Verdict: \*\*does not pass\*\*/);
    expect(comment.body).not.toMatch(/Verdict: \*\*passes\*\*/);
    expect(comment.body).toMatch(/Alpha does its thing: ✅ pass/);
    expect(comment.body).toMatch(/Beta does its thing: ❌ fail/);
    expect(comment.body).toContain("beta-failed.png"); // the failure's own capture
    expect(leaseActive(id)).toBe(false);
  });

  test("a criterion with no journey of its own depends on every journey", () => {
    firstPass(7, [{ criterion: "Everything works", result: "pass", evidence: ["01-saved.png"] }]);
    breakJourney("alpha");
    const r = recheck(["7", "--lease", lease()]);
    expect(r.code).toBe(1);
    expect(posted().find((c) => c.args[1] === "comment")!.body).toMatch(/Everything works: ❌ fail/);
  });

  test("up fails: nothing is published, down and release still run, exit is non-zero", () => {
    firstPass(7, CRITERIA);
    const sha = git(work, "ls-remote", "origin", "refs/pull/7/head").split("\t")[0]!;
    git(work, "fetch", "-q", "origin", "refs/pull/7/head");
    git(work, "checkout", "-q", "-b", "pr-7c", sha);
    const next = commit(work, { "up-fails.txt": "x\n" }, "up fails");
    git(work, "push", "-q", "-f", "origin", `${next}:refs/pull/7/head`);
    git(work, "checkout", "-q", "main");
    const id = lease();
    const r = recheck(["7", "--lease", id]);
    expect(r.code).not.toBe(0);
    expect(posted().filter((c) => c.args[1] === "comment")).toEqual([]);
    expect(recorded().map((c) => c.cmd)).toEqual(["up", "down"]);
    expect(leaseActive(id)).toBe(false);
  });

  test("a recorded journey missing from the PR head is a failed recheck, with down and release", () => {
    firstPass(7, [{ criterion: "Alpha does its thing", result: "pass", evidence: ["01-saved.png"] }], [`${JOURNEYS}/alpha.ts`, `${JOURNEYS}/gone.ts`]);
    const id = lease();
    const r = recheck(["7", "--lease", id]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/gone\.ts/);
    expect(posted().filter((c) => c.args[1] === "comment")).toEqual([]);
    expect(recorded().map((c) => c.cmd)).toEqual(["up", "down"]);
    expect(leaseActive(id)).toBe(false);
  });
});

// The Lead's review of FAC-594: QA often fails a criterion from what it saw (overflow at 320 px) while the journey passed, since
// no check asserts it. Rerunning that journey passes again, so a script must not turn the criterion into a pass.
describe("qa-recheck: a criterion QA failed by judgment", () => {
  const overflow = { criterion: "Nothing overflows at 320px", result: "fail", journey: "alpha", evidence: ["01-saved.png"], note: "The title is cut off." };
  const judgment = "failed by QA's judgment, not by a journey check; needs an agent recheck";
  const commentOf = () => posted().find((c) => c.args[1] === "comment")!.body!;

  test("the journey passed in the first pass: the criterion is not covered, and the verdict is 'needs a QA pass'", () => {
    firstPass(7, [CRITERIA[0], overflow], [`${JOURNEYS}/alpha.ts`], { [`${JOURNEYS}/alpha.ts`]: "passed" });
    const id = lease();
    const r = recheck(["7", "--lease", id]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/VERDICT: needs a QA pass/);
    const body = commentOf();
    expect(body).toMatch(/Verdict: \*\*needs a QA pass\*\*/);
    expect(body).toMatch(/Nothing overflows at 320px: ⚠️ not covered/);
    expect(body).not.toMatch(/Nothing overflows at 320px: ✅/);
    expect(body).toContain(judgment);
    expect(body).toContain("The title is cut off."); // QA's own note stays
    expect(body).toMatch(/Alpha does its thing: ✅ pass/); // the rest was still rechecked
    expect(recorded().map((c) => c.cmd)).toEqual(["up", "run", "down"]);
    expect(leaseActive(id)).toBe(false);
  });

  test("the journey's first-pass status is unknown (an old record, or a journey given with --journey): same", () => {
    firstPass(7, [overflow], [`${JOURNEYS}/alpha.ts`], undefined);
    const r = recheck(["7", "--lease", lease(), "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Verdict: \*\*needs a QA pass\*\*/);
    expect(r.out).toMatch(/Nothing overflows at 320px: ⚠️ not covered/);
  });

  test("a criterion that failed with its journey is rechecked: passing now is a pass", () => {
    firstPass(7, [{ ...overflow, criterion: "Saving works" }], [`${JOURNEYS}/alpha.ts`], { [`${JOURNEYS}/alpha.ts`]: "failed" });
    const r = recheck(["7", "--lease", lease()]);
    expect(r.code, r.err + r.out).toBe(0);
    expect(commentOf()).toMatch(/Saving works: ✅ pass/);
    expect(commentOf()).toMatch(/Verdict: \*\*passes\*\*/);
  });

  test("a journey that fails now still makes the verdict 'does not pass'", () => {
    firstPass(7, [CRITERIA[0], overflow], [`${JOURNEYS}/alpha.ts`], { [`${JOURNEYS}/alpha.ts`]: "passed" });
    breakJourney("alpha");
    const r = recheck(["7", "--lease", lease()]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/VERDICT: does not pass/);
  });
});

describe("qa-recheck --dry-run", () => {
  /** The comment, with what differs between a dry run and a post (image URLs, the evidence dir's name) made equal. */
  const normalize = (out: string) =>
    out
      .slice(out.indexOf("## QA evidence"))
      .replace(/\n(RELEASED|VERDICT:)[\s\S]*$/, "\n")
      .replace(/\]\([^)]*\)/g, "](URL)")
      .replace(/recheck-7-[\w-]+/g, "DIR")
      .trimEnd();

  test("prints the comment that a real run posts, and posts nothing", () => {
    firstPass(7, CRITERIA);
    const dry = recheck(["7", "--lease", lease(), "--dry-run"]);
    expect(dry.code, dry.err + dry.out).toBe(0);
    expect(dry.out).toMatch(/VERDICT: passes/);
    expect(posted().filter((c) => c.tool === "gh")).toEqual([]);
    expect(dry.out).toMatch(/dry run/i);
    rmSync(ghLog, { force: true });
    rmSync(calls, { force: true });

    const real = recheck(["7", "--lease", lease()]);
    expect(real.code, real.err + real.out).toBe(0);
    const body = posted().find((c) => c.args[1] === "comment")!.body!;
    expect(normalize(dry.out)).toBe(normalize(body));
    expect(normalize(body)).toMatch(/Verdict: \*\*passes\*\*/);
  });

  test("a failing journey in a dry run shows 'does not pass' and still exits non-zero", () => {
    firstPass(7, CRITERIA);
    breakJourney("alpha");
    const id = lease();
    const r = recheck(["7", "--lease", id, "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Verdict: \*\*does not pass\*\*/);
    expect(posted().filter((c) => c.tool === "gh")).toEqual([]);
    expect(leaseActive(id)).toBe(false);
  });
});

describe("qa-recheck: usage", () => {
  test("rejects anything that is not a PR number", () => {
    for (const bad of ["", "abc", "0"]) expect(recheck(bad ? [bad, "--lease", "x"] : []).code, bad).toBe(2);
    expect(recorded()).toEqual([]);
  });
});
