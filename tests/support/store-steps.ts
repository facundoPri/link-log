// Runs the `run:` steps of a store job from the workflow files, as Actions would (bash -e, step outputs, `if`),
// offline: `gh` is a script over local fixture releases and the store is the in-memory fake one. An expression
// or a `gh` command it doesn't know fails the test instead of being guessed.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoreState } from "./fake-webstore-preload";

export type Step = { id?: string; name?: string; uses?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> };
export type Job = {
  needs?: string | string[];
  if?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": boolean };
  steps: Step[];
};
export type Workflow = { on: Record<string, unknown>; permissions?: Record<string, string>; concurrency?: { group: string }; jobs: Record<string, Job> };

export const readWorkflow = async (file: string) => Bun.YAML.parse(await Bun.file(`.github/workflows/${file}`).text()) as Workflow;

const ROOT = join(import.meta.dir, "../..");

export type Release = { version: string; isDraft?: boolean; isPrerelease?: boolean; tagName?: string; /** What the ZIP's manifest says (default: version); null: no ZIP attached. */ zip?: string | null };

/** A proxy nobody listens on: if the fake store were ever not in place, a request fails here instead of leaving. */
const NO_NETWORK = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" };

const GH = `#!/bin/bash
echo "$*" >> "$FAKE_GH/calls"
[ -n "$GH_TOKEN" ] || { echo "gh: set GH_TOKEN" >&2; exit 4; }
[ ! -e "$FAKE_GH/down" ] || { echo "HTTP 502" >&2; exit 1; }
case "$1 $2" in
  "release list") cat "$FAKE_GH/releases.json" ;;
  "release download")
    tag="$3"; shift 3
    while [ $# -gt 0 ]; do case "$1" in
      --repo) shift 2 ;; --pattern) pattern="$2"; shift 2 ;; --dir) dir="$2"; shift 2 ;;
      *) echo "fake gh: unknown flag $1" >&2; exit 1 ;;
    esac; done
    [ -f "$FAKE_GH/$tag/$pattern" ] || { echo "no assets match the file pattern" >&2; exit 1; }
    mkdir -p "$dir" && cp "$FAKE_GH/$tag/$pattern" "$dir/" ;;
  *) echo "fake gh: unknown command $*" >&2; exit 1 ;;
esac
`;

let throwaway: Promise<Record<string, string>> | undefined;
async function createSecrets(): Promise<Record<string, string>> {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"])) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  return {
    CWS_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: "ci@example.invalid", private_key: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n` }),
    CWS_PUBLISHER_ID: "fake-publisher",
    CWS_ITEM_ID: "fake-item",
  };
}

/** A GitHub repository with these extension releases and a Chrome Web Store in this state. */
export async function storeWorld(options: { releases: Release[]; store: StoreState; secrets?: Record<string, string>; githubDown?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "store-steps-"));
  const [bin, gh, work, statePath] = [join(dir, "bin"), join(dir, "gh"), join(dir, "work"), join(dir, "store.json")];
  for (const path of [bin, gh, work]) mkdirSync(path);
  const script = (name: string, text: string) => {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  };
  script("gh", GH);
  script("bun", `#!/bin/bash\nexec "${process.execPath}" --preload "${ROOT}/tests/support/fake-webstore-preload.ts" "$@"\n`);
  for (const path of ["scripts", "src", "apps"]) symlinkSync(join(ROOT, path), join(work, path));

  const sha256: Record<string, string> = {};
  for (const { version, zip, tagName = `extension-v${version}` } of options.releases) {
    if (zip === null) continue;
    const release = join(gh, tagName);
    mkdirSync(release);
    writeFileSync(join(release, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Fixture", version: zip ?? version }));
    const file = join(release, `linklog-extension-${version}.zip`);
    const made = Bun.spawnSync(["zip", "-q", "-j", file, join(release, "manifest.json")]);
    if (made.exitCode !== 0) throw new Error(`zip: ${made.stderr}`);
    sha256[version] = new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
  }
  writeFileSync(join(gh, "releases.json"), JSON.stringify(options.releases.map((r) => ({ tagName: r.tagName ?? `extension-v${r.version}`, isDraft: r.isDraft ?? false, isPrerelease: r.isPrerelease ?? false }))));
  if (options.githubDown) writeFileSync(join(gh, "down"), "");
  writeFileSync(statePath, JSON.stringify(options.store));
  const secrets = options.secrets ?? (await (throwaway ??= createSecrets()));

  const store = () => JSON.parse(readFileSync(statePath, "utf8")) as StoreState;
  return {
    store,
    setStore: (change: Partial<StoreState>) => writeFileSync(statePath, JSON.stringify({ ...store(), ...change })),
    sha256,
    ghCalls: () => (existsSync(join(gh, "calls")) ? readFileSync(join(gh, "calls"), "utf8").trim().split("\n") : []),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    /** Runs the job's steps in order; like Actions, stops at the first that fails. */
    run(job: Job, needs: Record<string, string> = {}) {
      rmSync(join(work, "store-zip"), { recursive: true, force: true });
      const outputs: Record<string, Record<string, string>> = {};
      const value = (expression: string): string => {
        const [scope, a, b, c] = expression.split(".");
        if (expression === "github.token") return "fake-github-token";
        if (scope === "secrets" && a && !b) return secrets[a] ?? "";
        if (scope === "steps" && b === "outputs" && c) return outputs[a!]?.[c] ?? "";
        if (scope === "needs" && b === "outputs" && c && `${a}.${c}` in needs) return needs[`${a}.${c}`]!;
        throw new Error(`Unknown expression: ${expression}`);
      };
      const passes = (condition: string) => {
        const [, left, right] = condition.match(/^(\S+) == '([^']*)'$/) ?? [];
        if (!left) throw new Error(`Unknown condition: ${condition}`);
        return value(left) === right;
      };
      const ran: string[] = [];
      let log = "";
      for (const [i, step] of job.steps.entries()) {
        if (step.if && !passes(step.if)) continue;
        if (!step.run) continue;
        ran.push(step.name ?? step.run);
        const outputPath = join(dir, `output-${i}`);
        writeFileSync(outputPath, "");
        const env = Object.fromEntries(Object.entries({ ...job.env, ...step.env }).map(([k, v]) => [k, String(v).replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, e: string) => value(e))]));
        const result = Bun.spawnSync(["bash", "-e", "-c", step.run], {
          cwd: work,
          env: { ...NO_NETWORK, PATH: `${bin}:${process.env.PATH}`, HOME: dir, GITHUB_OUTPUT: outputPath, GITHUB_REPOSITORY: "example/fixture", FAKE_GH: gh, FAKE_STORE_STATE: statePath, ...env },
          stdout: "pipe",
          stderr: "pipe",
        });
        log += result.stdout.toString() + result.stderr.toString();
        if (step.id) outputs[step.id] = Object.fromEntries(readFileSync(outputPath, "utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
        if (result.exitCode !== 0) return { ok: false, ran, log };
      }
      return { ok: true, ran, log };
    },
  };
}
