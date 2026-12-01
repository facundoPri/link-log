#!/usr/bin/env bun
// qa-up (FAC-576): one command from "test PR 85" to a running verify-linklog instance in this worktree.
//
//   bun scripts/qa-up.ts <PR> [--remote origin] [-- <verify.ts up flags>]
//
// <PR> is a number, #number or a GitHub pull request URL. It
//   1. refuses when the worktree has uncommitted changes (checking out would lose or mix them),
//   2. fetches `pull/<PR>/head` from the remote and checks that commit out, detached,
//   3. runs `bun install --frozen-lockfile`,
//   4. runs the PR's own `verify.ts up`, which takes the heavy-run lease (docs/agents/heavy-runs.md).
// qa-up never touches the slot ledger and never sets LINKLOG_SLOT: with a lease bound by `slots.ts attach` (.cache/slot)
// `up` runs on it, and with none it takes a free slot or exits 75. On 75 qa-up exits 75 too, and says which commit the
// heavy run is needed at. Do not wait or retry.
// Exit: 0 up (verify.ts printed READY), 1 failed, 2 usage, 75 no free slot.
import { existsSync } from "node:fs";
import { join } from "node:path";

const VERIFY = ".agents/skills/verify-linklog/scripts/verify.ts";
const BUSY = 75;

const fail = (message: string, code = 1): never => {
  console.error(message);
  process.exit(code);
};

/** The PR number in `7`, `#7` or `https://github.com/<owner>/<repo>/pull/7[...]`, or null. */
export function parsePr(arg: string | undefined): number | null {
  const m = /^#?(\d+)$/.exec(arg ?? "") ?? /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)(?:[/?#].*)?$/.exec(arg ?? "");
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : null;
}

function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync(["git", ...args], { cwd });
  return { ok: p.exitCode === 0, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
}

/** Runs a command with this process's terminal; resolves to its exit code. */
async function run(cwd: string, cmd: string[]) {
  const child = Bun.spawn(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"] });
  return child.exited;
}

async function main() {
  const argv = process.argv.slice(2);
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const verifyArgs = split < 0 ? [] : argv.slice(split + 1);
  let remote = "origin";
  const positional: string[] = [];
  for (let i = 0; i < own.length; i++) {
    if (own[i] === "--remote") remote = own[++i] ?? "";
    else positional.push(own[i]!);
  }
  const pr = parsePr(positional[0]);
  if (!pr || !remote || positional.length !== 1) fail("Usage: bun scripts/qa-up.ts <PR number | #n | PR URL> [--remote origin] [-- <verify.ts up flags>]", 2);

  const top = git(process.cwd(), "rev-parse", "--show-toplevel");
  if (!top.ok) fail("Run qa-up inside the worktree that should test the PR.");
  const root = top.out;

  if (git(root, "status", "--porcelain", "--untracked-files=no").out) {
    fail("This worktree has uncommitted changes. Commit or discard them first: qa-up checks out another commit.");
  }
  const fetched = git(root, "fetch", "--quiet", remote, `pull/${pr}/head`);
  if (!fetched.ok) fail(`Could not fetch pull/${pr}/head from ${remote} (PR #${pr}):\n${fetched.err}`);
  const sha = git(root, "rev-parse", "FETCH_HEAD").out;
  const checkout = git(root, "checkout", "--quiet", "--detach", sha);
  if (!checkout.ok) fail(`Could not check out ${sha.slice(0, 7)}:\n${checkout.err}`);
  const short = sha.slice(0, 7);
  console.log(`PR #${pr} checked out at ${short} (detached) in ${root}`);

  const installed = await run(root, [process.execPath, "install", "--frozen-lockfile"]);
  if (installed !== 0) fail(`bun install --frozen-lockfile failed (exit ${installed}); PR #${pr} at ${short} is checked out.`);

  const verify = join(root, VERIFY);
  if (!existsSync(verify)) fail(`PR #${pr} has no ${VERIFY}: it predates the verify-linklog harness.`);
  const code = await run(root, [process.execPath, verify, "up", ...verifyArgs]);
  if (code === BUSY) {
    console.error(`needs heavy run at ${short}: no heavy-run slot is free. Do not wait or retry; report this to your coordinator (docs/agents/heavy-runs.md).`);
  }
  process.exit(code);
}

if (import.meta.main) await main();
