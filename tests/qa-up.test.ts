// FAC-576 criterion 2: `qa-up <PR>` checks the PR head out into the current worktree, installs with the frozen lockfile and
// runs `verify.ts up`, which takes the lease. Nothing here starts a stack: the "remote" is a local bare repo that carries
// a fake `refs/pull/7/head`, and the worktree's verify.ts is a stub that records how it was called.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);

const QA_UP = resolve(import.meta.dir, "../scripts/qa-up.ts");
const VERIFY = ".agents/skills/verify-linklog/scripts/verify.ts";

let dir: string, remote: string, work: string, calls: string;

const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};

/** A verify.ts stand-in: records its arguments, the cwd, the checked-out file, and whether a lease marker was in its environment. */
const stubVerify = (exit = 0) => `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify("CALLS")}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), slot: process.env.LINKLOG_SLOT ?? null, installed: existsSync(".installed"), feature: existsSync("feature.txt") }) + "\\n");
process.exit(${exit});
`;

function commit(cwd: string, files: Record<string, string>, message: string) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), body);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

let mainSha: string, prSha: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "qa-up-")));
  remote = join(dir, "remote.git");
  work = join(dir, "work");
  calls = join(dir, "calls.jsonl");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", remote);
  // No dependencies, so `bun install --frozen-lockfile` runs for real and offline. Its postinstall leaves a marker that
  // verify.ts can look for: install ran, and ran before it.
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "fake-linklog", private: true, scripts: { postinstall: "touch .installed" } }));
  writeFileSync(join(work, ".gitignore"), "node_modules\n.cache\n.installed\n");
  mainSha = commit(work, { [VERIFY]: stubVerify().replace('"CALLS"', JSON.stringify(calls)) }, "main");
  git(work, "push", "-q", "origin", "main");
  // The PR: one commit on a branch that is only reachable through refs/pull/7/head, as on GitHub.
  git(work, "checkout", "-q", "-b", "pr-7");
  prSha = commit(work, { "feature.txt": "the PR\n" }, "the PR");
  git(work, "push", "-q", "origin", `${prSha}:refs/pull/7/head`);
  git(work, "checkout", "-q", "main");
  git(work, "branch", "-q", "-D", "pr-7");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function qaUp(args: string[], env: Record<string, string | undefined> = {}) {
  const base = { ...process.env, ...env } as Record<string, string | undefined>;
  delete base.LINKLOG_SLOT; // qa-up must work without one, and must never add one
  const p = Bun.spawnSync([process.execPath, QA_UP, ...args], { cwd: work, env: base as Record<string, string> });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const recorded = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; cwd: string; slot: string | null; installed: boolean; feature: boolean }) : []);

describe("qa-up", () => {
  test("checks out the PR head, installs and runs verify.ts up, in that order", () => {
    const r = qaUp(["7"]);
    expect(r.code, r.err + r.out).toBe(0);
    expect(git(work, "rev-parse", "HEAD")).toBe(prSha);
    const [call, ...more] = recorded();
    expect(more).toEqual([]);
    expect(call!.args).toEqual(["up"]);
    expect(call!.cwd).toBe(work);
    expect(call!.feature).toBe(true); // the PR's files were on disk when verify.ts ran
    expect(call!.installed).toBe(true); // bun install had run
    expect(r.out).toContain(prSha.slice(0, 7));
  });

  test("takes a PR number written as #7 or as a URL", () => {
    expect(qaUp(["#7"]).code).toBe(0);
    git(work, "checkout", "-q", mainSha);
    expect(qaUp(["https://github.com/facundoPri/link-log/pull/7"]).code).toBe(0);
    expect(git(work, "rev-parse", "HEAD")).toBe(prSha);
  });

  test("passes the flags after -- to verify.ts up", () => {
    expect(qaUp(["7", "--", "--fast-retries", "--var", "BROWSER_CONCURRENCY=1"]).code).toBe(0);
    expect(recorded()[0]!.args).toEqual(["up", "--fast-retries", "--var", "BROWSER_CONCURRENCY=1"]);
  });

  test("leaves the lease to verify.ts: it adds no LINKLOG_SLOT", () => {
    expect(qaUp(["7"]).code).toBe(0);
    expect(recorded()[0]!.slot).toBeNull();
  });

  test("when no slot is free (exit 75) it exits 75 and reports where to resume", () => {
    git(work, "checkout", "-q", "main");
    writeFileSync(join(work, VERIFY), stubVerify(75).replace('"CALLS"', JSON.stringify(calls)));
    git(work, "commit", "-qam", "busy");
    git(work, "push", "-q", "origin", "main");
    const busy = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "-b", "pr-busy");
    const sha = commit(work, { "feature.txt": "busy PR\n" }, "busy PR");
    git(work, "push", "-q", "origin", `${sha}:refs/pull/9/head`);
    git(work, "checkout", "-q", busy);
    const r = qaUp(["9"]);
    expect(r.code).toBe(75);
    expect(r.err).toContain(`needs heavy run at ${sha.slice(0, 7)}`);
    expect(r.err).toMatch(/do not wait or retry/i);
  });

  test("refuses a dirty worktree and changes nothing", () => {
    writeFileSync(join(work, "notes.txt"), "uncommitted\n");
    git(work, "add", "notes.txt");
    const r = qaUp(["7"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/uncommitted/i);
    expect(git(work, "rev-parse", "HEAD")).toBe(mainSha);
    expect(recorded()).toEqual([]);
  });

  test("an unknown PR fails before install or verify.ts run", () => {
    const r = qaUp(["8"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/pull\/8\/head|PR 8|#8/);
    expect(git(work, "rev-parse", "HEAD")).toBe(mainSha);
    expect(recorded()).toEqual([]);
  });

  test("rejects anything that is not a PR number", () => {
    for (const bad of ["", "abc", "7; rm -rf /", "-7", "0"]) {
      const r = qaUp(bad ? [bad] : []);
      expect(r.code, bad).toBe(2);
    }
    expect(recorded()).toEqual([]);
  });

  test("a failed install stops before verify.ts", () => {
    writeFileSync(join(work, "bun.lock"), "not a lockfile\n");
    git(work, "add", "-f", "bun.lock");
    git(work, "commit", "-qm", "break the lockfile");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "-b", "pr-broken");
    const sha = commit(work, { "feature.txt": "x\n" }, "PR on a broken lockfile");
    git(work, "push", "-q", "origin", `${sha}:refs/pull/10/head`);
    git(work, "checkout", "-q", "main");
    const r = qaUp(["10"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("bun install --frozen-lockfile failed");
    expect(recorded()).toEqual([]);
  });
});
