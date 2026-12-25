import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { privatePaths } from "../scripts/check-private-paths";

it("flags files under private folders and env files", () => {
  const files = ["local/notes.md", "tests/fixtures/private/a.json", ".profiles/x/Default", "qa/out/v.webm", ".dev.vars", "apps/landing/.dev.vars", "apps/x/.env.local", "src/ok.ts", ".dev.vars.example", "src/local/ok.ts", ".env.example", "docs/agents/domain.md"];
  expect(privatePaths(files)).toEqual(["local/notes.md", "tests/fixtures/private/a.json", ".profiles/x/Default", "qa/out/v.webm", ".dev.vars", "apps/landing/.dev.vars", "apps/x/.env.local"]);
});

const SCRIPT = join(import.meta.dir, "../scripts/check-private-paths.ts");
let repo: string;

// Without the GIT_* a hook sets, or git would act on this checkout instead of the fixture.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
function run(cmd: string[], cwd = repo) {
  const p = Bun.spawnSync(cmd, { cwd, env });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}
function git(...args: string[]) {
  const p = run(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args]);
  if (p.code) throw new Error(p.out);
}
function commit(...files: string[]) {
  for (const file of files) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), "synthetic\n");
  }
  git("add", "-f", ...files);
  git("commit", "-qm", "synthetic");
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "private-paths-"));
  git("init", "-q");
  commit("src/ok.ts", ".dev.vars.example");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

it("--tracked, the deploy's check, rejects a private file from any earlier commit, which a diff misses", () => {
  writeFileSync(join(repo, ".env"), "synthetic, untracked\n");
  expect(run(["bun", SCRIPT, "--tracked"]).code).toBe(0);

  commit("local/notes.md");
  commit("src/later.ts");
  expect(run(["bun", SCRIPT, "HEAD^1"]).code).toBe(0);
  const tracked = run(["bun", SCRIPT, "--tracked"]);
  expect(tracked.code).toBe(1);
  expect(tracked.out).toContain("local/notes.md");
  expect(tracked.out).not.toContain(".env");
});

it("--tracked checks the whole repository from any folder", () => {
  commit("local/from-src.md");
  const tracked = run(["bun", SCRIPT, "--tracked"], join(repo, "src"));
  expect(tracked.code).toBe(1);
  expect(tracked.out).toContain("local/from-src.md");
});
