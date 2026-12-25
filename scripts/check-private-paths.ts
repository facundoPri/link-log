// Rejects files that belong to the owner's machine, not the repo: `local/`, `fixtures/private/`,
// and the folders .gitignore already marks as local output. The pre-commit hook runs it on the
// staged files (`--staged`); CI runs it on the PR diff (`<base-ref>`), because a local hook can be skipped.
// Deploys run it on every file in the commit (`--tracked`): a push's diff would miss a file from an earlier push.
import { $ } from "bun";

export const PRIVATE_PATHS = [/^local\//, /(^|\/)fixtures\/private\//, /^\.profiles\//, /^qa\/out\//, /(^|\/)\.dev\.vars(\.(?!example$)[^/]+)?$/, /(^|\/)\.env(\.(?!example$)[^/]+)?$/];

export function privatePaths(files: string[]): string[] {
  return files.filter((file) => PRIVATE_PATHS.some((pattern) => pattern.test(file)));
}

if (import.meta.main) {
  const arg = process.argv[2];
  if (!arg) throw new Error("Usage: bun scripts/check-private-paths.ts --staged | --tracked | <base-ref>");
  const files =
    arg === "--staged" ? $`git diff --cached --name-only --no-renames --diff-filter=AMR -z`
    : arg === "--tracked" ? $`git ls-tree -r --full-tree --name-only -z HEAD`
    : $`git diff --name-only --no-renames --diff-filter=AMR -z ${arg}...HEAD`;
  const bad = privatePaths((await files.text()).split("\0").filter(Boolean));
  if (bad.length) {
    console.error(`Private paths must stay out of git (${bad.join(", ")}). ${arg === "--staged" ? "Unstage them: git restore --staged <path>" : "Remove them: git rm --cached <path>"}.`);
    process.exit(1);
  }
  console.log(`No private paths in the ${arg === "--tracked" ? "commit" : "change"}: ok.`);
}
