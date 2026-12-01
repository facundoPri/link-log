// FAC-574: the harnesses (verify.ts up, test:browser) go through the heavy-run slots, clean up what they start and run
// headless. Nothing here starts a browser or the real stack: `verify.ts up` runs against a copy of the harness files in a
// temp tree, with LINKLOG_VERIFY_SERVE pointing at a stub `serve` that carries the marker like the real one, and
// test:browser's child is a script that records that it ran. The ledger is a temp LINKLOG_SLOTS_DIR.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { launchCommand } from "../scripts/chrome-launch";
import { slotPorts } from "../scripts/ports";

setDefaultTimeout(60_000);

const REPO = resolve(import.meta.dir, "..");
const T0 = Date.parse("2026-12-01T14:30:00Z");
const MIN = 60_000;
const HARNESS_FILES = [".agents/skills/verify-linklog/scripts/verify.ts", "scripts/slots.ts", "scripts/ports.ts", "scripts/headed.ts"];

let dir: string, slots: string, home: string, notifyLog: string, stubServe: string;
const trees: string[] = [];
const spawned: Bun.Subprocess[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "slots-harness-")));
  slots = join(dir, "slots");
  home = join(dir, "home");
  notifyLog = join(dir, "notify.jsonl");
  mkdirSync(join(home, ".claude/projects"), { recursive: true });
  writeFileSync(join(home, ".claude/projects/transcript.jsonl"), "{}\n");
  writeFileSync(join(dir, "notify.ts"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(notifyLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");`);
  // A stand-in for `verify.ts serve`: it records what it was given and the marker it inherited, leaves one orphan in its
  // own process group and one in a group of its own (as Playwright's Chromium does), and writes session.json.
  stubServe = join(dir, "stub-serve.ts");
  writeFileSync(
    stubServe,
    `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const a = process.argv.slice(2);
const opt = (n: string) => a[a.indexOf(n) + 1]!;
const run = opt("--run");
mkdirSync(run, { recursive: true });
const idle = "setInterval(() => {}, 1000)";
const inGroup = Bun.spawn(["bun", "-e", idle], { stdio: ["ignore", "ignore", "ignore"] });
const apart = Bun.spawn(["bun", "-e", idle], { stdio: ["ignore", "ignore", "ignore"], detached: true });
const started = new TextDecoder().decode(Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(process.pid)]).stdout).trim();
const stub = JSON.stringify({ pid: process.pid, inGroup: inGroup.pid, apart: apart.pid, slot: process.env.LINKLOG_SLOT ?? null, ci: process.env.CI ?? null, args: a });
writeFileSync(join(run, "stub.json"), stub);
appendFileSync(process.env.STUB_LOG!, stub + "\\n"); // outside the run dir, so teardown finds the pids after down
writeFileSync(join(run, "session.json"), JSON.stringify({ pid: process.pid, pidStarted: started, runDir: run, ui: "http://127.0.0.1:" + opt("--ui-port"), api: "http://127.0.0.1:" + opt("--api-port"), startedAt: Date.now(), commit: "stub", options: {}, accounts: [{ label: "A", email: "a@example.test", password: "", cookie: "" }] }));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
  );
});

afterEach(() => {
  for (const p of spawned.splice(0)) p.kill(9);
  const log = join(dir, "stubs.jsonl");
  const logged = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Stub) : [];
  for (const stub of logged) for (const pid of [stub.pid, stub.inGroup, stub.apart]) kill(pid);
  trees.length = 0;
  if (existsSync(join(dir, "pids.json"))) for (const pid of JSON.parse(readFileSync(join(dir, "pids.json"), "utf8")) as number[]) kill(pid);
  rmSync(dir, { recursive: true, force: true });
});

function kill(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(...pids: number[]) {
  for (let i = 0; i < 100 && pids.some(alive); i++) await Bun.sleep(50);
  return !pids.some(alive);
}

/** A copy of the harness files, so ROOT, .cache/ and .cache/slot belong to the test and never to this worktree. */
function makeTree() {
  const tree = realpathSync(mkdtempSync(join(dir, "tree-")));
  for (const file of HARNESS_FILES) {
    if (!existsSync(join(REPO, file))) continue;
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    copyFileSync(join(REPO, file), join(tree, file));
  }
  const scripts = { "test:browser": JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).scripts["test:browser"] };
  writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "tree", scripts }));
  mkdirSync(join(tree, "tests/browser"), { recursive: true });
  writeFileSync(join(tree, "tests/browser/run.ts"), `await Bun.write(${JSON.stringify(join(tree, "RAN"))}, JSON.stringify({ slot: process.env.LINKLOG_SLOT ?? null, ui: process.env.TEST_UI_PORT ?? null }));`);
  trees.push(tree);
  return tree;
}
const SLOTS = (tree: string) => join(tree, "scripts/slots.ts");
const VERIFY = (tree: string) => join(tree, ".agents/skills/verify-linklog/scripts/verify.ts");
const runsOf = (tree: string) => {
  const base = join(tree, ".cache/verify-linklog");
  return existsSync(base) ? readdirSync(base).filter((n) => existsSync(join(base, n, "stub.json"))).map((n) => join(base, n)) : [];
};
type Stub = { pid: number; inGroup: number; apart: number; slot: string | null; ci: string | null; args: string[] };
const stubs = (tree: string): Stub[] => runsOf(tree).map((r) => JSON.parse(readFileSync(join(r, "stub.json"), "utf8")));

type Opts = { now?: number; extra?: Record<string, string>; cwd?: string };
function env({ now, extra = {} }: Opts = {}) {
  const e: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    LINKLOG_SLOTS_DIR: slots,
    LINKLOG_SLOT_NOTIFY_CMD: `bun ${join(dir, "notify.ts")}`,
    LINKLOG_VERIFY_SERVE: stubServe,
    STUB_LOG: join(dir, "stubs.jsonl"),
    LINKLOG_SLOTS_SKIP_PORT_CHECK: "1", // the port check looks at this machine; its own tests turn it back on
    LINKLOG_SLOTS_POLL_MS: "100",
    CI: "",
    LINKLOG_SLOT: "",
    LINKLOG_HEADED_OK: "",
    HEADED: "",
    ...extra,
  };
  if (now) e.LINKLOG_SLOTS_NOW = String(now);
  for (const k of Object.keys(e)) if (e[k] === "") delete e[k]; // "" means unset
  return e;
}
function sh(cmd: string[], tree: string, opts: Opts = {}) {
  const r = Bun.spawnSync(cmd, { cwd: opts.cwd ?? tree, env: env(opts) });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}
const slotsCli = (tree: string, args: string[], opts: Opts = {}) => sh(["bun", SLOTS(tree), ...args], tree, opts);
const verify = (tree: string, args: string[], opts: Opts = {}) => sh(["bun", VERIFY(tree), ...args], tree, opts);
function request(tree: string, owner: string, label: string, opts: Opts = {}) {
  const r = slotsCli(tree, ["request", "--kind", "verify", "--owner", owner, "--label", label], opts);
  return { ...r, id: /(?:GRANTED|QUEUED) (\S+)/.exec(r.out)?.[1] ?? "" };
}
/** Both slots held by coordinators that have not attached yet. */
function holdBoth(tree: string) {
  return [request(tree, "bot:QA", "LL-1"), request(tree, "bot:Eng", "LL-2")];
}
type Lease = { id: string; state: string; index: number | null; forced: boolean; auto: boolean; worktree: string | null; lastSeenAt: string; procs: { pid: number }[] };
const ledger = (): { leases: Lease[]; attention: string[] } => JSON.parse(readFileSync(join(slots, "state.json"), "utf8"));
const lease = (id: string) => ledger().leases.find((l) => l.id === id);

const markerOf = (pid: number) => {
  if (process.platform === "linux") return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find((e) => e.startsWith("LINKLOG_SLOT=")) ?? "";
  const out = Bun.spawnSync(["ps", "-Eww", "-p", String(pid), "-o", "command="]).stdout.toString();
  return /\bLINKLOG_SLOT=\S+/.exec(out)?.[0] ?? "";
};
const IDLE = "setInterval(() => {}, 1000)";

describe("1. both slots held: verify.ts up and test:browser refuse at once", () => {
  test("verify.ts up exits 75 in under 2 s, starts nothing and says not to wait or retry", () => {
    const tree = makeTree();
    holdBoth(tree);
    const t = Date.now();
    const r = verify(tree, ["up"]);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.code).toBe(75);
    expect(r.out).toMatch(/(don't|do not) wait or retry; report to your coordinator/i);
    expect(r.out).toContain("bot:QA"); // the holders
    expect(existsSync(join(tree, ".cache/verify-linklog"))).toBe(false); // no run dir, so no serve
    expect(ledger().leases).toHaveLength(2); // the refused request left no entry behind
  });

  test("bun run test:browser exits 75 in under 2 s and never starts the runner", () => {
    const tree = makeTree();
    holdBoth(tree);
    const t = Date.now();
    const r = sh(["bun", "run", "test:browser"], tree);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.code).toBe(75);
    expect(r.out).toMatch(/(don't|do not) wait or retry; report to your coordinator/i);
    expect(existsSync(join(tree, "RAN"))).toBe(false);
  });

  test("package.json routes test:browser through slots exec, and the runner itself refuses to run without a lease", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["test:browser"]).toBe("bun scripts/slots.ts exec --kind test-browser -- bun tests/browser/run.ts");
    const t = Date.now();
    const r = Bun.spawnSync(["bun", "tests/browser/run.ts"], { cwd: REPO, env: env() });
    expect(r.exitCode).toBe(75);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.stderr.toString()).toMatch(/slot/i);
  });
});

describe("2. two leased runs side by side", () => {
  test("two execs take the two test:browser port blocks at once", async () => {
    const tree = makeTree();
    const child = `console.log(JSON.stringify([process.env.TEST_UI_PORT, process.env.TEST_API_PORT, process.env.TEST_SITE_PORT, process.env.TEST_OTHER_APP_PORT, process.env.LINKLOG_SLOT])); await Bun.sleep(1500);`;
    const start = (label: string) => Bun.spawn(["bun", SLOTS(tree), "exec", "--kind", "test-browser", "--label", label, "--", "bun", "-e", child], { cwd: tree, env: env(), stdout: "pipe", stderr: "pipe" });
    const [a, b] = [start("run-a"), start("run-b")];
    spawned.push(a, b);
    const [outA, outB] = await Promise.all([new Response(a.stdout).text(), new Response(b.stdout).text()]);
    expect([await a.exited, await b.exited]).toEqual([0, 0]);
    const [pa, pb] = [JSON.parse(outA) as string[], JSON.parse(outB) as string[]];
    const want = [slotPorts(0).testBrowser, slotPorts(1).testBrowser].map((p) => [p.ui, p.api, p.site, p.otherApp].map(String));
    expect([pa.slice(0, 4), pb.slice(0, 4)].sort()).toEqual(want.sort());
    expect(pa[4]).not.toBe(pb[4]);
  });

  test("two verify.ts up runs on two leases use the two verify blocks side by side", () => {
    const [treeA, treeB] = [makeTree(), makeTree()];
    const [la, lb] = [request(treeA, "bot:QA", "LL-A"), request(treeB, "bot:QA", "LL-B")];
    for (const [tree, l] of [[treeA, la], [treeB, lb]] as const) {
      expect(slotsCli(tree, ["attach", l.id]).code).toBe(0);
      expect(verify(tree, ["up"], { extra: { LINKLOG_SLOT: l.id } }).code).toBe(0);
    }
    const [sa, sb] = [stubs(treeA)[0]!, stubs(treeB)[0]!];
    const port = (s: Stub, name: string) => Number(s.args[s.args.indexOf(name) + 1]);
    expect([port(sa, "--ui-port"), port(sa, "--api-port")]).toEqual([slotPorts(0).verify.ui, slotPorts(0).verify.api]);
    expect([port(sb, "--ui-port"), port(sb, "--api-port")]).toEqual([slotPorts(1).verify.ui, slotPorts(1).verify.api]);
    expect(alive(sa.pid) && alive(sb.pid)).toBe(true);
  });

  test("slotPorts covers the extra blocks a forced lease uses without touching the first two", () => {
    expect(slotPorts(2)).toEqual({ verify: { ui: 3420, api: 9120 }, testBrowser: { ui: 3030, api: 8990, site: 3095, otherApp: 3094 } });
    expect(slotPorts(3).verify).toEqual({ ui: 3430, api: 9130 });
    expect(() => slotPorts(4)).toThrow();
  });

  test("up refuses a second live instance on the same lease", () => {
    const tree = makeTree();
    expect(verify(tree, ["up"]).code).toBe(0); // takes an auto lease
    const again = verify(tree, ["up"]);
    expect(again.code).toBe(1);
    expect(again.out).toMatch(/already|down/i);
    expect(stubs(tree)).toHaveLength(1);
    expect(ledger().leases).toHaveLength(1);
  });
});

describe("3. cleanup", () => {
  test("up takes an auto lease, serve inherits the marker and is recorded, and down releases the lease", () => {
    const tree = makeTree();
    expect(verify(tree, ["up"]).code).toBe(0);
    const [stub] = stubs(tree);
    const [l] = ledger().leases;
    expect(l).toMatchObject({ auto: true, state: "running", index: 0, worktree: tree });
    expect(stub!.slot).toBe(l!.id);
    expect(markerOf(stub!.pid)).toBe(`LINKLOG_SLOT=${l!.id}`);
    expect(l!.procs.map((p) => p.pid)).toContain(stub!.pid);
    expect(readFileSync(join(tree, ".cache/slot"), "utf8").trim()).toBe(l!.id);

    const down = verify(tree, ["down"]);
    expect(down.code).toBe(0);
    expect(ledger().leases).toHaveLength(0);
  });

  test("after kill -9 of serve, release leaves no process carrying the marker and keeps evidence, logs and ~/.claude/projects", async () => {
    const tree = makeTree();
    expect(verify(tree, ["up"]).code).toBe(0);
    const [run] = runsOf(tree);
    const [stub] = stubs(tree);
    const id = ledger().leases[0]!.id;
    mkdirSync(join(run!, "evidence/j-1"), { recursive: true });
    writeFileSync(join(run!, "evidence/j-1/report.json"), "{}");
    writeFileSync(join(run!, "logs/extra.log"), "log");
    expect(markerOf(stub!.apart)).toBe(`LINKLOG_SLOT=${id}`);

    kill(stub!.pid); // the runner dies hard: its orphans carry on
    expect(alive(stub!.inGroup) && alive(stub!.apart)).toBe(true);

    const r = slotsCli(tree, ["release", id]);
    expect(r.code).toBe(0);
    expect(await gone(stub!.inGroup, stub!.apart)).toBe(true);
    expect(existsSync(join(run!, "evidence/j-1/report.json"))).toBe(true);
    expect(existsSync(join(run!, "logs/extra.log"))).toBe(true);
    expect(existsSync(join(run!, "session.json"))).toBe(false); // what `down` deletes
    expect(existsSync(join(tree, ".cache/slot"))).toBe(false);
    expect(existsSync(join(tree, "package.json"))).toBe(true); // the worktree is untouched
    expect(existsSync(join(home, ".claude/projects/transcript.jsonl"))).toBe(true);
  });

  test("after kill -9 of a test:browser runner, release stops its orphans, including a process in a group of its own", async () => {
    const tree = makeTree();
    const pids = join(dir, "pids.json");
    const child = `const g = Bun.spawn(["bun", "-e", ${JSON.stringify(IDLE)}], { detached: true, stdio: ["ignore", "ignore", "ignore"] }); await Bun.write(${JSON.stringify(pids)}, JSON.stringify([process.pid, g.pid])); ${IDLE};`;
    const runner = Bun.spawn(["bun", SLOTS(tree), "exec", "--kind", "test-browser", "--", "bun", "-e", child], { cwd: tree, env: env(), stdout: "ignore", stderr: "ignore" });
    spawned.push(runner);
    for (let i = 0; i < 100 && !existsSync(pids); i++) await Bun.sleep(50);
    const [childPid, apart] = JSON.parse(readFileSync(pids, "utf8")) as number[];
    const id = ledger().leases[0]!.id;
    expect(markerOf(apart!)).toBe(`LINKLOG_SLOT=${id}`);

    runner.kill(9);
    await runner.exited;
    expect(alive(childPid!) && alive(apart!)).toBe(true);
    expect(slotsCli(tree, ["release", id]).code).toBe(0);
    expect(await gone(childPid!, apart!)).toBe(true);
    expect(ledger().leases).toHaveLength(0);
  });

  test("a reaped lease is cleaned up the same way, by the next slots command", async () => {
    const tree = makeTree();
    expect(verify(tree, ["up"], { now: T0 }).code).toBe(0);
    const [stub] = stubs(tree);
    kill(stub!.pid);
    const r = slotsCli(tree, ["sweep"], { now: T0 + MIN });
    expect(r.code).toBe(0);
    expect(await gone(stub!.inGroup, stub!.apart)).toBe(true);
    expect(ledger().leases).toHaveLength(0);
  });

  test("an orphan that survives the cleanup is reported by sweep --attention", () => {
    const tree = makeTree();
    expect(verify(tree, ["up"]).code).toBe(0);
    const id = ledger().leases[0]!.id;
    const r = slotsCli(tree, ["release", id], { extra: { LINKLOG_SLOTS_NO_SIGNALS: "1" } });
    expect(r.code).toBe(0);
    const attention = slotsCli(tree, ["sweep", "--attention"]);
    expect(attention.code).toBe(0);
    expect(attention.out).toMatch(new RegExp(`${id}.*still carry its marker`, "i"));
    expect(slotsCli(tree, ["sweep", "--attention"]).code).not.toBe(0); // reported once
  });

  test("a coordinator's lease attached without --pid stays alive past 10 minutes while serve lives", () => {
    const tree = makeTree();
    const l = request(tree, "bot:QA", "LL-7", { now: T0 });
    expect(slotsCli(tree, ["attach", l.id], { now: T0 }).code).toBe(0);
    expect(lease(l.id)!.procs).toHaveLength(0);
    expect(verify(tree, ["up"], { now: T0, extra: { LINKLOG_SLOT: l.id } }).code).toBe(0);
    const [stub] = stubs(tree);
    expect(lease(l.id)!.procs.map((p) => p.pid)).toContain(stub!.pid);

    expect(slotsCli(tree, ["sweep"], { now: T0 + 15 * MIN }).code).toBe(0);
    expect(lease(l.id)).toBeDefined(); // not reaped for silence
    expect(alive(stub!.pid)).toBe(true);
  });

  test("run and doctor mark the lease as seen", () => {
    const tree = makeTree();
    const l = request(tree, "bot:QA", "LL-8", { now: T0 });
    slotsCli(tree, ["attach", l.id], { now: T0 });
    verify(tree, ["up"], { now: T0, extra: { LINKLOG_SLOT: l.id } });
    expect(lease(l.id)!.lastSeenAt).toBe(new Date(T0).toISOString());
    verify(tree, ["doctor"], { now: T0 + 8 * MIN }); // the stub's ports are not listening, so it exits 1; it still marks the lease
    expect(lease(l.id)!.lastSeenAt).toBe(new Date(T0 + 8 * MIN).toISOString());
    writeFileSync(join(tree, "j.ts"), "export default async () => {};");
    verify(tree, ["run", join(tree, "j.ts")], { now: T0 + 9 * MIN }); // fails later, in the missing journey runner; the lease is marked first
    expect(lease(l.id)!.lastSeenAt).toBe(new Date(T0 + 9 * MIN).toISOString());
  });

  test("a recorded session whose pid was reused by another process is not signalled", async () => {
    const tree = makeTree();
    const bystander = Bun.spawn(["bun", "-e", IDLE]);
    spawned.push(bystander);
    const runDir = join(tree, ".cache/verify-linklog/old");
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "session.json"), JSON.stringify({ pid: bystander.pid, pidStarted: "Mon Jan  1 00:00:00 2001", runDir, ui: "http://127.0.0.1:1", api: "http://127.0.0.1:2", accounts: [] }));
    expect(verify(tree, ["down", "--run", runDir]).code).toBe(0);
    await Bun.sleep(300);
    expect(alive(bystander.pid)).toBe(true);
    expect(existsSync(join(runDir, "session.json"))).toBe(false);
  });
});

describe("4. CI leaves the ledger alone", () => {
  test("slots exec runs the command, returns its exit code and never touches the ledger", () => {
    const tree = makeTree();
    const r = slotsCli(tree, ["exec", "--kind", "test-browser", "--", "sh", "-c", 'echo "slot=[$LINKLOG_SLOT] ui=[$TEST_UI_PORT]"; exit 4'], { extra: { CI: "1" } });
    expect(r.code).toBe(4);
    expect(r.out).toContain("slot=[] ui=[]");
    expect(existsSync(slots)).toBe(false);
  });

  test("bun run test:browser under CI=1 runs the runner with no lease", () => {
    const tree = makeTree();
    holdBoth(tree);
    const before = readFileSync(join(slots, "state.json"), "utf8");
    const r = sh(["bun", "run", "test:browser"], tree, { extra: { CI: "1" } });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(tree, "RAN"), "utf8"))).toEqual({ slot: null, ui: null });
    expect(readFileSync(join(slots, "state.json"), "utf8")).toBe(before);
  });

  test("verify.ts up and down under CI=1 pick their own ports and leave the ledger untouched", () => {
    const tree = makeTree();
    expect(verify(tree, ["up"], { extra: { CI: "true" } }).code).toBe(0);
    const [stub] = stubs(tree);
    expect(stub!.slot).toBeNull();
    expect(existsSync(slots)).toBe(false);
    expect(existsSync(join(tree, ".cache/slot"))).toBe(false);
    expect(verify(tree, ["down"], { extra: { CI: "true" } }).code).toBe(0);
    expect(existsSync(slots)).toBe(false);
  });

  test("browser-journeys.yml sets CI and drives verify.ts directly, so it needs no change", () => {
    const yml = readFileSync(join(REPO, ".github/workflows/browser-journeys.yml"), "utf8");
    expect(yml).toMatch(/^\s+CI: 'true'$/m);
    expect(yml).toContain('bun "$V" up');
    expect(yml).not.toContain("slots");
  });
});

describe("5. headless unless the owner says otherwise", () => {
  const headed = (requested: string, extra: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["bun", "-e", `import { headed } from "./scripts/headed"; console.log(headed(${requested}), headed(${requested}))`], { cwd: REPO, env: env({ extra }) });
    return { out: r.stdout.toString().trim(), err: r.stderr.toString() };
  };

  test("--headed or HEADED=1 without LINKLOG_HEADED_OK run headless and say so once", () => {
    const r = headed('"1"');
    expect(r.out).toBe("false false");
    expect(r.err).toMatch(/headless/i);
    expect(r.err.match(/headless/gi)).toHaveLength(1);
  });

  test("LINKLOG_HEADED_OK=1 lets the owner see the browser; not asking stays headless and silent", () => {
    expect(headed('"1"', { LINKLOG_HEADED_OK: "1" })).toEqual({ out: "true true", err: "" });
    expect(headed("undefined")).toEqual({ out: "false false", err: "" });
  });

  test("every launcher goes through the gate", () => {
    for (const file of ["tests/browser/cdp.ts", "tests/browser/env.ts", "qa/video/recorder.ts", ".agents/skills/verify-linklog/scripts/journey.ts"]) {
      const src = readFileSync(join(REPO, file), "utf8");
      expect(src).toMatch(/headed\(/);
      expect(src.replace(/headed\(process\.env\.HEADED\)/g, "")).not.toMatch(/process\.env\.HEADED/);
      expect(src).not.toMatch(/headless:\s*!headed\b(?!\()/);
    }
  });

  test("scripts/chrome.ts opens the browser in the background on macOS", () => {
    const exe = "/Users/me/Library/Caches/ms-playwright/chromium-1/chrome-mac/Chromium.app/Contents/MacOS/Chromium";
    expect(launchCommand(exe, ["--user-data-dir=/p", "http://x"], "darwin")).toEqual(["open", "-g", "-n", "-a", "/Users/me/Library/Caches/ms-playwright/chromium-1/chrome-mac/Chromium.app", "--args", "--user-data-dir=/p", "http://x"]);
    expect(launchCommand("/usr/bin/chromium", ["a"], "linux")).toEqual(["/usr/bin/chromium", "a"]);
    expect(readFileSync(join(REPO, "scripts/chrome.ts"), "utf8")).toContain("launchCommand(");
  });
});

describe("6. for people: exec --wait and LINKLOG_SLOT=force", () => {
  test("exec --wait queues, shows the holders, and runs once a slot frees", async () => {
    const tree = makeTree();
    const [first] = holdBoth(tree);
    const waiter = Bun.spawn(["bun", SLOTS(tree), "exec", "--kind", "verify", "--wait", "--", "sh", "-c", "echo RAN-AFTER-WAIT"], { cwd: tree, env: env(), stdout: "pipe", stderr: "pipe" });
    spawned.push(waiter);
    const seen = new Response(waiter.stderr).text();
    for (let i = 0; i < 100 && !(ledger().leases.length === 3); i++) await Bun.sleep(50);
    expect(ledger().leases.filter((l) => l.state === "queued")).toHaveLength(1);
    expect(slotsCli(tree, ["release", first!.id]).code).toBe(0);
    expect(await waiter.exited).toBe(0);
    expect(await new Response(waiter.stdout).text()).toContain("RAN-AFTER-WAIT");
    const err = await seen;
    expect(err).toMatch(/Queued as \S+ at position 1/);
    expect(err).toContain("bot:QA"); // the holders
    expect(ledger().leases).toHaveLength(1); // the waiter released its lease
  });

  test("LINKLOG_SLOT=force takes an extra slot that status marks as forced, and gives it up on exit", async () => {
    const tree = makeTree();
    const held = holdBoth(tree);
    const child = `console.log(JSON.stringify([process.env.LINKLOG_SLOT, process.env.TEST_UI_PORT])); await Bun.sleep(2500);`;
    const forced = Bun.spawn(["bun", SLOTS(tree), "exec", "--kind", "test-browser", "--", "bun", "-e", child], { cwd: tree, env: env({ extra: { LINKLOG_SLOT: "force" } }), stdout: "pipe", stderr: "pipe" });
    spawned.push(forced);
    for (let i = 0; i < 200 && ledger().leases.find((l) => l.forced)?.state !== "running"; i++) await Bun.sleep(50);
    const status = slotsCli(tree, ["status"]).out;
    expect(status).toMatch(/FORCED/);
    const f = ledger().leases.find((l) => l.forced)!;
    expect(f).toMatchObject({ state: "running", index: 2 });
    expect(ledger().leases.filter((l) => !l.forced).map((l) => l.id).sort()).toEqual(held.map((h) => h.id).sort());

    const [id, ui] = JSON.parse((await new Response(forced.stdout).text()).trim());
    expect(id).toBe(f.id);
    expect(ui).toBe("3030");
    expect(await forced.exited).toBe(0);
    expect(ledger().leases.map((l) => l.id).sort()).toEqual(held.map((h) => h.id).sort());
  });

  test("verify.ts up with LINKLOG_SLOT=force takes a forced lease with its own ports, and down releases it", () => {
    const tree = makeTree();
    holdBoth(tree);
    expect(verify(tree, ["up"], { extra: { LINKLOG_SLOT: "force" } }).code).toBe(0);
    const [stub] = stubs(tree);
    expect(stub!.args).toContain(String(slotPorts(2).verify.ui));
    expect(ledger().leases.find((l) => l.forced)).toMatchObject({ index: 2, worktree: tree });
    expect(verify(tree, ["down"]).code).toBe(0);
    expect(ledger().leases.some((l) => l.forced)).toBe(false);
  });

  test("exec under a coordinator's lease uses it and leaves its release to the coordinator", () => {
    const tree = makeTree();
    const l = request(tree, "bot:QA", "LL-5");
    slotsCli(tree, ["attach", l.id]);
    const r = sh(["bun", "run", "test:browser"], tree);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(tree, "RAN"), "utf8"))).toEqual({ slot: l.id, ui: "3010" });
    expect(lease(l.id)).toMatchObject({ state: "running" });
    expect(ledger().leases).toHaveLength(1);
  });
});

describe("7. a leased run checks that its ports are free", () => {
  const unchecked = { LINKLOG_SLOTS_SKIP_PORT_CHECK: "" };
  const lsof = (port: number) => Bun.spawnSync(["lsof", "-nP", "-ti", `tcp:${port}`, "-sTCP:LISTEN"]).stdout.toString().split(/\s+/).filter(Boolean);
  /** Listens on `port` (when nothing else does) and returns the pids that hold it, whoever they are. */
  function hold(port: number) {
    let server: { stop(close?: boolean): void } | undefined;
    try {
      server = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    } catch {} // another run on this machine already holds it: that is the case under test
    return { pids: lsof(port), release: () => server?.stop(true) };
  }

  test("up exits at once naming the pids that hold a port of its block, and starts nothing", () => {
    const tree = makeTree();
    const held = hold(slotPorts(0).verify.ui);
    try {
      expect(held.pids.length).toBeGreaterThan(0);
      const t = Date.now();
      const r = verify(tree, ["up"], { extra: unchecked });
      expect(Date.now() - t).toBeLessThan(2000);
      expect(r.code).toBe(1); // the slot is ours; the port is not
      for (const pid of held.pids) expect(r.out).toContain(pid);
      expect(r.out).toContain(String(slotPorts(0).verify.ui));
      expect(r.out).toMatch(/outside the slots/i);
      expect(existsSync(join(tree, ".cache/verify-linklog"))).toBe(false);
      expect(ledger().leases).toHaveLength(0); // the auto lease it took was given back
    } finally {
      held.release();
    }
  });

  test("up checks the wrangler inspector port (api + 1000) too", () => {
    const tree = makeTree();
    const held = hold(slotPorts(0).verify.api + 1000);
    try {
      const r = verify(tree, ["up"], { extra: unchecked });
      expect(r.code).toBe(1);
      for (const pid of held.pids) expect(r.out).toContain(pid);
      expect(stubs(tree)).toHaveLength(0);
    } finally {
      held.release();
    }
  });

  test("test:browser exits at once naming the pids that hold a port of its block, and never starts the runner", () => {
    const tree = makeTree();
    const held = hold(slotPorts(0).testBrowser.site);
    try {
      expect(held.pids.length).toBeGreaterThan(0);
      const t = Date.now();
      const r = sh(["bun", "run", "test:browser"], tree, { extra: unchecked });
      expect(Date.now() - t).toBeLessThan(2000);
      expect(r.code).toBe(1);
      for (const pid of held.pids) expect(r.out).toContain(pid);
      expect(r.out).toMatch(/outside the slots/i);
      expect(existsSync(join(tree, "RAN"))).toBe(false);
      expect(ledger().leases).toHaveLength(0);
    } finally {
      held.release();
    }
  });

  test("a coordinator's lease stays with its coordinator when its port is taken", () => {
    const tree = makeTree();
    const l = request(tree, "bot:QA", "LL-6");
    slotsCli(tree, ["attach", l.id]);
    const held = hold(slotPorts(0).testBrowser.ui);
    try {
      expect(sh(["bun", "run", "test:browser"], tree, { extra: unchecked }).code).toBe(1);
      expect(lease(l.id)).toMatchObject({ state: "running" });
    } finally {
      held.release();
    }
  });
});
