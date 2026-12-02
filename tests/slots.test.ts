// FAC-573: the heavy-run slot ledger and its CLI. Every test drives `bun scripts/slots.ts` as a real process on a temp
// LINKLOG_SLOTS_DIR, with the clock injected through LINKLOG_SLOTS_NOW and the notifier through LINKLOG_SLOT_NOTIFY_CMD.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { slotPorts } from "../scripts/ports";

const SCRIPT = resolve(import.meta.dir, "../scripts/slots.ts");
const T0 = Date.parse("2026-12-01T14:30:00Z");
const MIN = 60_000;

let dir: string, slots: string, notifyLog: string;
const spawned: Bun.Subprocess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "slots-test-"));
  slots = join(dir, "slots");
  notifyLog = join(dir, "notify.jsonl");
  writeFileSync(
    join(dir, "notify.ts"),
    `import { appendFileSync } from "node:fs";
await Bun.sleep(Number(process.env.SLOT_NOTIFY_SLEEP_MS || 0));
appendFileSync(${JSON.stringify(notifyLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.SLOT_NOTIFY_STDERR) console.error(process.env.SLOT_NOTIFY_STDERR);
process.exit(Number(process.env.SLOT_NOTIFY_EXIT || 0));`,
  );
});

afterEach(() => {
  for (const p of spawned.splice(0)) p.kill(9);
  rmSync(dir, { recursive: true, force: true });
});

type Opts = { now?: number; extra?: Record<string, string>; cwd?: string };
function env({ now = T0, extra = {} }: Opts = {}) {
  return {
    ...process.env,
    LINKLOG_SLOTS_DIR: slots,
    LINKLOG_SLOTS_NOW: String(now),
    LINKLOG_SLOT_NOTIFY_CMD: `bun ${join(dir, "notify.ts")}`,
    CI: "", // under CI, `exec` and the harnesses skip the ledger; these tests are about the ledger
    LINKLOG_SLOT: "",
    LINKLOG_SLOTS_SKIP_PORT_CHECK: "1", // these tests are about the ledger, not about this machine's ports
    ...extra,
  };
}
function run(args: string[], opts: Opts = {}) {
  const r = Bun.spawnSync(["bun", SCRIPT, ...args], { env: env(opts), cwd: opts.cwd ?? dir });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}
function request(owner: string, label: string, opts: Opts & { kind?: string; maxMin?: number } = {}) {
  const args = ["request", "--kind", opts.kind ?? "verify", "--owner", owner, "--label", label];
  if (opts.maxMin) args.push("--max-min", String(opts.maxMin));
  const r = run(args, opts);
  const id = /(?:GRANTED|QUEUED) (\S+)/.exec(r.out)?.[1] ?? "";
  return { ...r, id };
}

type Lease = { id: string; owner: string; label: string; kind: string; state: string; index: number | null; forced: boolean; procs: { pid: number; started: string }[]; notifiedAt: string | null };
type State = { version: number; capacity: number; leases: Lease[]; outbox: unknown[] };
const state = (): State => JSON.parse(readFileSync(join(slots, "state.json"), "utf8"));
const writeState = (s: State) => writeFileSync(join(slots, "state.json"), JSON.stringify(s));
const lease = (id: string) => state().leases.find((l) => l.id === id);
const notifications = (): string[][] =>
  existsSync(notifyLog) ? readFileSync(notifyLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const log = () => readFileSync(join(slots, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; id: string });

function sleeper() {
  const p = Bun.spawn(["sleep", "600"]);
  spawned.push(p);
  return p;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function deadSoon(pid: number) {
  for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50);
  return !alive(pid);
}

describe("request", () => {
  test("ten concurrent requests from separate processes grant exactly two; the rest queue first in, first out", async () => {
    const procs = Array.from({ length: 10 }, (_, i) =>
      Bun.spawn(["bun", SCRIPT, "request", "--kind", "verify", "--owner", `bot:Q${i}`, "--label", `LL-${i}`], {
        env: env(),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(procs.map(async (p) => ({ code: await p.exited, out: await new Response(p.stdout).text() })));

    expect(results.filter((r) => r.code === 0).map((r) => r.out)).toEqual([expect.stringMatching(/^GRANTED /), expect.stringMatching(/^GRANTED /)]);
    const queued = results.filter((r) => r.code === 75);
    expect(queued).toHaveLength(8);
    const positions = queued.map((r) => Number(/QUEUED \S+ position (\d+)/.exec(r.out)![1])).sort((a, b) => a - b);
    expect(positions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const s = state();
    expect(s.leases.filter((l) => l.state === "granted").map((l) => l.index).sort()).toEqual([0, 1]);
    // The queue in the ledger is in the order the positions were handed out.
    const byPosition = queued.sort((a, b) => Number(/position (\d+)/.exec(a.out)![1]) - Number(/position (\d+)/.exec(b.out)![1])).map((r) => /QUEUED (\S+)/.exec(r.out)![1]!);
    expect(s.leases.filter((l) => l.state === "queued").map((l) => l.id)).toEqual(byPosition);
    expect(log().filter((e) => e.event === "requested")).toHaveLength(10);
  }, 30_000);

  test("the same owner and label get back the existing lease or queue entry", () => {
    const a = request("bot:QA", "LL-1");
    request("bot:Eng", "LL-2");
    const c = request("bot:QA", "LL-3");
    expect(c.code).toBe(75);

    const a2 = request("bot:QA", "LL-1");
    expect(a2).toMatchObject({ code: 0, id: a.id });
    const c2 = request("bot:QA", "LL-3");
    expect(c2).toMatchObject({ code: 75, id: c.id });
    expect(c2.out).toContain("position 1");
    expect(state().leases).toHaveLength(3);
  });

  test("the desktop pool has its own capacity of one, apart from the two heavy slots", () => {
    expect(request("bot:QA", "store", { kind: "desktop" }).code).toBe(0);
    expect(request("bot:Eng", "install", { kind: "desktop" }).code).toBe(75);
    expect(request("bot:QA", "LL-1").code).toBe(0);
    expect(request("bot:Eng", "LL-2", { kind: "test-browser" }).code).toBe(0);
    expect(request("bot:Eng", "LL-3").code).toBe(75);
  });
});

describe("release", () => {
  test("promotes the head of the queue, notifies its owner once, and is idempotent", () => {
    const a = request("bot:QA", "LL-1");
    request("bot:Eng", "LL-2");
    const c = request("bot:QA", "LL-3");
    const d = request("bot:Eng", "LL-4");

    expect(run(["release", a.id], { now: T0 + 5 * MIN }).code).toBe(0);
    expect(lease(a.id)).toBeUndefined();
    expect(lease(c.id)).toMatchObject({ state: "granted", index: 0 });
    expect(lease(d.id)?.state).toBe("queued");

    const sent = notifications();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual(expect.arrayContaining(["--to", "bot:QA", "--type", "handoff"]));
    expect(flag(sent[0]!, "--subject")).toBe("Slot granted: LL-3");
    expect(flag(sent[0]!, "--body")).toContain(c.id);
    expect(lease(c.id)?.notifiedAt).not.toBeNull();

    expect(run(["release", a.id], { now: T0 + 6 * MIN }).code).toBe(0);
    expect(notifications()).toHaveLength(1);
    expect(lease(d.id)?.state).toBe("queued");
    expect(log().filter((e) => e.event === "released")).toHaveLength(1);
  });

  test("cancel leaves the queue without promoting anyone else", () => {
    request("bot:QA", "LL-1");
    request("bot:Eng", "LL-2");
    const c = request("bot:QA", "LL-3");
    const d = request("bot:Eng", "LL-4");
    expect(run(["cancel", c.id]).code).toBe(0);
    expect(lease(c.id)).toBeUndefined();
    expect(request("bot:Eng", "LL-4").out).toContain("position 1");
    expect(lease(d.id)?.state).toBe("queued");
  });
});

describe("attach", () => {
  test("binds the worker's worktree, writes .cache/slot and marks the lease running", () => {
    const a = request("bot:QA", "LL-1");
    const worktree = join(dir, "wt");
    mkdirSync(worktree);
    const p = sleeper();
    expect(run(["attach", a.id, "--pid", String(p.pid)], { cwd: worktree }).code).toBe(0);
    expect(readFileSync(join(worktree, ".cache/slot"), "utf8").trim()).toBe(a.id);
    expect(lease(a.id)).toMatchObject({ state: "running", worktree: expect.stringContaining("wt") });
    expect(lease(a.id)?.procs.map((x) => x.pid)).toEqual([p.pid]);
  });

  test("refuses a lease that is no longer active", () => {
    const a = request("bot:QA", "LL-1");
    run(["release", a.id]);
    const r = run(["attach", a.id]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("released");
  });
});

describe("expiry and reaping", () => {
  test("an unclaimed grant expires after 10 minutes, tells its owner and promotes the next entry", () => {
    const a = request("bot:QA", "LL-1");
    request("bot:Eng", "LL-2");
    const c = request("bot:Eng", "LL-3");

    run(["sweep"], { now: T0 + 9 * MIN });
    expect(lease(a.id)?.state).toBe("granted");
    expect(notifications()).toHaveLength(0);

    run(["sweep"], { now: T0 + 10 * MIN + 1000 });
    expect(lease(a.id)).toBeUndefined();
    expect(lease(c.id)?.state).toBe("granted");
    const sent = notifications();
    expect(sent.find((n) => flag(n, "--to") === "bot:QA")).toEqual(expect.arrayContaining(["--type", "handoff"]));
    expect(sent.filter((n) => flag(n, "--subject")?.startsWith("Slot granted") && flag(n, "--to") === "bot:Eng")).not.toHaveLength(0);
    expect(log().find((e) => e.id === a.id && e.event === "expired")).toBeDefined();
  });

  test("a running lease with dead pids is reaped once lastSeenAt is 10 minutes old", async () => {
    const a = request("bot:QA", "LL-1");
    request("bot:Eng", "LL-2");
    const c = request("bot:Eng", "LL-3");
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)]);

    run(["sweep"], { now: T0 + 12 * MIN });
    expect(lease(a.id)?.state).toBe("running");

    p.kill(9);
    await p.exited;
    run(["sweep"], { now: T0 + 5 * MIN });
    expect(lease(a.id)?.state).toBe("running");

    run(["sweep"], { now: T0 + 11 * MIN });
    expect(lease(a.id)).toBeUndefined();
    expect(lease(c.id)?.state).toBe("granted");
    expect(log().find((e) => e.id === a.id && e.event === "reaped")).toBeDefined();
  });

  test("a reused pid does not keep a lease alive: the start time must match", () => {
    const a = request("bot:QA", "LL-1");
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)]);
    const s = state();
    s.leases[0]!.procs[0]!.started = "Thu Jan  1 00:00:00 1970";
    writeState(s);

    run(["sweep"], { now: T0 + 11 * MIN });
    expect(lease(a.id)).toBeUndefined();
    // The live process that merely reuses the pid is not ours to kill.
    expect(alive(p.pid)).toBe(true);
  });

  test("a run past its deadline by 5 minutes is reaped and its processes are stopped", async () => {
    const a = request("bot:QA", "LL-1", { maxMin: 20 });
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)], { now: T0 + MIN });
    run(["sweep"], { now: T0 + 24 * MIN });
    expect(lease(a.id)?.state).toBe("running");
    run(["sweep"], { now: T0 + 25 * MIN + 1000 });
    expect(lease(a.id)).toBeUndefined();
    expect(await deadSoon(p.pid)).toBe(true);
  }, 15_000);

  test("extend moves the deadline and is logged", () => {
    const a = request("bot:QA", "LL-1", { maxMin: 20 });
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)]);
    expect(run(["extend", a.id, "--min", "45", "--why", "x"]).code).not.toBe(0);
    expect(run(["extend", a.id, "--min", "15", "--why", "slow seed"]).code).toBe(0);
    run(["sweep"], { now: T0 + 30 * MIN });
    expect(lease(a.id)?.state).toBe("running");
    expect(log().find((e) => e.event === "extended")).toMatchObject({ id: a.id, why: "slow seed" });
  });
});

describe("notifications", () => {
  test("are sent after the lock is released, so a slow notifier doesn't block other commands", async () => {
    const a = request("bot:QA", "LL-1");
    request("bot:QA", "LL-2");
    const c = request("bot:Eng", "LL-3");
    const releasing = Bun.spawn(["bun", SCRIPT, "release", a.id], { env: env({ extra: { SLOT_NOTIFY_SLEEP_MS: "2000" } }), stdout: "pipe", stderr: "pipe" });
    await Bun.sleep(700);
    const d = request("bot:Eng", "LL-4", { extra: { LINKLOG_SLOTS_LOCK_TIMEOUT_MS: "500" } });
    expect(d.out).not.toContain("lock");
    expect(d.code).toBe(75);
    expect(await releasing.exited).toBe(0);
    expect(lease(c.id)).toMatchObject({ state: "granted" });
    expect(lease(c.id)?.notifiedAt).not.toBeNull();
    expect(notifications().filter((n) => flag(n, "--type") === "handoff")).toHaveLength(1);
  }, 15_000);
});

describe("handoff text for a person at the terminal", () => {
  test("release prints the handoff (to, subject, body) when the notifier is not orca", () => {
    const a = request("user:me", "LL-1");
    request("user:me", "LL-2");
    const c = request("bot:QA", "LL-3");
    const r = run(["release", a.id], { now: T0 + MIN });
    expect(r.code).toBe(0);
    expect(r.out).toContain("RELEASED");
    expect(r.out).toContain("to: bot:QA");
    expect(r.out).toContain("subject: Slot granted: LL-3");
    expect(r.out).toContain(`body: ${c.id}; start the worker now`);
  });

  test("request prints nothing extra when no message is sent", () => {
    const r = request("bot:QA", "LL-1");
    expect(r.out).not.toContain("subject:");
  });

  test("with the default notifier and orca missing from PATH it prints too; with orca as the notifier it does not", () => {
    const a = request("user:me", "LL-1");
    request("user:me", "LL-2");
    request("bot:QA", "LL-3");
    const noOrca = run(["release", a.id], { now: T0 + MIN, extra: { LINKLOG_SLOT_NOTIFY_CMD: "", PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } });
    expect(noOrca.out).toContain("subject: Slot granted: LL-3");

    const b = request("user:me", "LL-4", { now: T0 + 2 * MIN });
    request("bot:Eng", "LL-5", { now: T0 + 2 * MIN });
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "orca"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const withOrca = run(["release", b.id], { now: T0 + 3 * MIN, extra: { LINKLOG_SLOT_NOTIFY_CMD: "", PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` } });
    expect(withOrca.out).not.toContain("subject:");
  });
});

describe("resending", () => {
  const handoffs = () => notifications().filter((n) => flag(n, "--type") === "handoff");

  test("a saved grant whose message was lost (the sender died before recording) is sent by the next sweep, once", () => {
    const a = request("bot:QA", "LL-1");
    request("bot:QA", "LL-2");
    const c = request("bot:Eng", "LL-3");
    // The notifier kills the slots process that runs it: the grant is saved, nothing is delivered or recorded.
    run(["release", a.id], { extra: { LINKLOG_SLOT_NOTIFY_CMD: "kill -9 $PPID #" } });
    expect(lease(c.id)).toMatchObject({ state: "granted", notifiedAt: null });
    expect(state().outbox).toHaveLength(0);

    run(["sweep"], { now: T0 + 2 * MIN });
    expect(handoffs().map((n) => flag(n, "--to"))).toEqual(["bot:Eng"]);
    expect(lease(c.id)?.notifiedAt).not.toBeNull();
    run(["sweep"], { now: T0 + 3 * MIN });
    expect(handoffs()).toHaveLength(1);
  });

  test("two concurrent sweeps deliver one outbox entry once", async () => {
    const a = request("bot:QA", "LL-1");
    request("bot:QA", "LL-2");
    request("bot:Eng", "LL-3");
    run(["release", a.id], { extra: { SLOT_NOTIFY_EXIT: "1" } });
    expect(state().outbox).toHaveLength(1);
    const sweeps = [0, 1].map(() =>
      Bun.spawn(["bun", SCRIPT, "sweep"], { env: env({ now: T0 + MIN, extra: { SLOT_NOTIFY_SLEEP_MS: "1000" } }), stdout: "pipe", stderr: "pipe" }),
    );
    expect(await Promise.all(sweeps.map((p) => p.exited))).toEqual([0, 0]);
    expect(handoffs()).toHaveLength(2); // the failed first send, then exactly one resend
    expect(state().outbox).toHaveLength(0);
  }, 15_000);

  test("an outbox grant is not delivered once its lease is gone or already running", () => {
    const a = request("bot:QA", "LL-1");
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)]);
    const s = state();
    const grant = (leaseId: string) => ({ id: leaseId, leaseId, grant: true, resends: 0, args: ["--to", "bot:QA", "--type", "handoff", "--subject", "Slot granted: x", "--body", leaseId] });
    s.outbox = [grant("s-gone"), grant(a.id)];
    writeState(s);
    run(["sweep"], { now: T0 + MIN });
    expect(handoffs()).toHaveLength(0);
    expect(state().outbox).toHaveLength(0);
  });
});

describe("notices to bots", () => {
  const entry = (leaseId: string, subject: string, resends = 0, type = "escalation") => ({ id: `e-${leaseId}-${subject}`, leaseId, grant: false, resends, args: ["--to", "bot:QA", "--type", type, "--subject", subject, "--body", "b"] });

  test("every notice to a bot goes out as a handoff", () => {
    const a = request("bot:QA", "LL-1", { maxMin: 30 });
    run(["attach", a.id]); // no live pid: a coordinator's lease
    for (const m of [8, 16, 24]) run(["touch", a.id], { now: T0 + m * MIN });
    run(["sweep"], { now: T0 + 25 * MIN }); // near the deadline
    run(["touch", a.id], { now: T0 + 29 * MIN });
    run(["sweep"], { now: T0 + 31 * MIN }); // deadline reached
    run(["sweep"], { now: T0 + 50 * MIN }); // reaped
    const sent = notifications().map((n) => [flag(n, "--subject"), flag(n, "--type")]);
    expect(sent.map(([s]) => s)).toEqual(expect.arrayContaining([expect.stringContaining("deadline near"), expect.stringContaining("deadline reached"), expect.stringContaining("reaped")]));
    for (const [, type] of sent) expect(type).toBe("handoff");
  });

  test("an unclaimed grant that expires tells a bot with a handoff", () => {
    request("bot:QA", "LL-1");
    run(["sweep"], { now: T0 + 11 * MIN });
    const expired = notifications().filter((n) => flag(n, "--subject")?.startsWith("Slot expired"));
    expect(expired.map((n) => flag(n, "--type"))).toEqual(["handoff"]);
  });

  test("an outbox entry whose lease ended is dropped and logged, not resent", () => {
    request("bot:Eng", "LL-0");
    const s = state();
    s.outbox = [entry("s-gone", "Slot deadline reached: x")];
    writeState(s);
    run(["sweep"], { now: T0 + MIN });
    expect(notifications()).toHaveLength(0);
    expect(state().outbox).toHaveLength(0);
    expect(log().filter((e) => e.event === "notify_dropped")).toMatchObject([{ id: "s-gone", why: "lease_ended" }]);
  });

  test("expired and reaped notices outlive their ended lease and stay in the outbox until acked", () => {
    request("bot:Eng", "LL-0");
    const s = state();
    s.outbox = [entry("s-gone", "Slot expired: x"), entry("s-gone2", "Slot reaped: y")].map((e) => ({ ...e, queuedAt: T0 }));
    writeState(s);
    run(["sweep"], { now: T0 + MIN, extra: { SLOT_NOTIFY_EXIT: "1", SLOT_NOTIFY_STDERR: "error: no_active_sender_terminal: x" } });
    expect(state().outbox).toHaveLength(2);
    expect(log().filter((e) => e.event === "notify_dropped")).toHaveLength(0);
    run(["sweep"], { now: T0 + 2 * MIN }); // a session delivers them
    expect(notifications().filter((n) => /^Slot (expired|reaped): [xy]$/.test(flag(n, "--subject") ?? "")).slice(-2).map((n) => flag(n, "--type"))).toEqual(["handoff", "handoff"]); // after the two failed tries
    expect(state().outbox).toHaveLength(0);
  });

  test("an expired or reaped notice older than 2 hours is dropped as stale", () => {
    request("bot:Eng", "LL-0");
    const s = state();
    s.outbox = [{ ...entry("s-gone", "Slot expired: x"), queuedAt: T0 }, { ...entry("s-gone2", "Slot reaped: y"), queuedAt: T0 + 30 * MIN }];
    writeState(s);
    run(["sweep"], { now: T0 + 121 * MIN, extra: { SLOT_NOTIFY_EXIT: "1" } });
    expect(log().filter((e) => e.event === "notify_dropped" && e.id.startsWith("s-gone"))).toMatchObject([{ id: "s-gone", why: "stale" }]);
    expect((state().outbox as { leaseId: string }[]).filter((m) => m.leaseId.startsWith("s-gone"))).toMatchObject([{ leaseId: "s-gone2" }]);
  });

  test("an entry for a live lease is resent as a handoff even if it was queued as an escalation", () => {
    const a = request("bot:QA", "LL-1");
    run(["attach", a.id]);
    const s = state();
    s.outbox = [entry(a.id, "Slot deadline near: x", 3, "status")];
    writeState(s);
    run(["sweep"], { now: T0 + MIN });
    expect(notifications().map((n) => flag(n, "--type"))).toEqual(["handoff"]);
    expect(state().outbox).toHaveLength(0);
  });

  test("an entry that failed 20 resends is dropped and logged", () => {
    const a = request("bot:QA", "LL-1");
    run(["attach", a.id]);
    const s = state();
    s.outbox = [entry(a.id, "Slot deadline near: x", 20), entry(a.id, "Slot deadline reached: x", 19)];
    writeState(s);
    run(["sweep"], { now: T0 + MIN, extra: { SLOT_NOTIFY_EXIT: "1" } });
    expect(notifications()).toHaveLength(1); // only the 19-resend one was tried
    expect(state().outbox).toMatchObject([{ resends: 20 }]);
    expect(log().filter((e) => e.event === "notify_dropped")).toMatchObject([{ id: a.id, why: "resend_cap", resends: 20 }]);
  });
});

describe("outbox for a sessionless sweep", () => {
  const NO_SENDER = "error: no_active_sender_terminal: Could not determine the calling terminal\nmore detail";
  const fail = { SLOT_NOTIFY_EXIT: "1", SLOT_NOTIFY_STDERR: NO_SENDER };
  const pending = () => JSON.parse(run(["outbox", "--json"]).out) as { id: string; leaseId: string; to: string; type: string; subject: string; body: string }[];

  function failedNotice() {
    const a = request("bot:QA", "LL-1", { maxMin: 30 });
    run(["attach", a.id]);
    for (const m of [8, 16, 23]) run(["touch", a.id], { now: T0 + m * MIN });
    run(["sweep"], { now: T0 + 25 * MIN, extra: fail }); // "deadline near" cannot be sent
    return a;
  }

  test("outbox --json lists a pending notice and --ack removes it and logs the delivery", () => {
    const a = failedNotice();
    const [e] = pending();
    expect(e).toMatchObject({ leaseId: a.id, to: "bot:QA", type: "handoff" });
    expect(e!.subject).toContain("deadline near");
    expect(e!.body).toContain(a.id);
    expect(run(["outbox", "--ack", e!.id]).code).toBe(0);
    expect(pending()).toHaveLength(0);
    expect(log().filter((x) => x.event === "notify_delivered")).toMatchObject([{ id: a.id }]);
    expect(run(["outbox", "--ack", e!.id]).code).not.toBe(0);
  });

  test("sweep --attention exits 0 while the outbox has entries, 1 once it is empty", () => {
    failedNotice();
    const first = run(["sweep", "--attention"], { now: T0 + 26 * MIN, extra: fail });
    expect(first.code).toBe(0);
    expect(first.out).toContain("outbox");
    run(["outbox", "--ack", pending()[0]!.id]);
    expect(run(["sweep", "--attention"], { now: T0 + 27 * MIN }).code).toBe(1);
  });

  test("no_active_sender_terminal keeps the entry without counting toward the cap, and logs why once", () => {
    failedNotice();
    for (let i = 0; i < 4; i++) run(["touch", state().leases[0]!.id], { now: T0 + (26 + i) * MIN, extra: fail }), run(["sweep"], { now: T0 + (26 + i) * MIN, extra: fail });
    const s = state();
    expect(s.outbox).toMatchObject([{ resends: 0 }]);
    const failed = log().filter((x) => x.event === "notify_failed") as unknown as { error: string }[];
    expect(failed).toHaveLength(1);
    expect(failed[0]!.error).toBe("error: no_active_sender_terminal: Could not determine the calling terminal");
  });

  test("another failure still counts toward the cap", () => {
    failedNotice();
    run(["sweep"], { now: T0 + 26 * MIN, extra: { SLOT_NOTIFY_EXIT: "1", SLOT_NOTIFY_STDERR: "error: timeout" } });
    expect(state().outbox).toMatchObject([{ resends: 1 }]);
  });
});

describe("touch", () => {
  test("keeps a coordinator's lease with no live process from being reaped", () => {
    const a = request("bot:QA", "LL-1");
    run(["attach", a.id]);
    expect(run(["touch", a.id], { now: T0 + 8 * MIN }).code).toBe(0);
    run(["sweep"], { now: T0 + 12 * MIN });
    expect(lease(a.id)?.state).toBe("running");
    run(["sweep"], { now: T0 + 19 * MIN });
    expect(lease(a.id)).toBeUndefined();
  });

  test("refuses a lease that is no longer active", () => {
    const a = request("bot:QA", "LL-1");
    run(["release", a.id]);
    expect(run(["touch", a.id]).code).not.toBe(0);
  });
});

describe("lock", () => {
  const lockWith = (owner: object) => {
    mkdirSync(join(slots, "lock"), { recursive: true });
    writeFileSync(join(slots, "lock/owner.json"), JSON.stringify(owner));
  };
  const quick = { extra: { LINKLOG_SLOTS_LOCK_TIMEOUT_MS: "500" } };

  test("a lock whose pid is dead is broken", async () => {
    const p = sleeper();
    p.kill(9);
    await p.exited;
    lockWith({ pid: p.pid, started: "x", at: Date.now() });
    expect(request("bot:QA", "LL-1", quick).code).toBe(0);
  });

  test("a lock older than 30 seconds is broken even if its pid is alive", () => {
    lockWith({ pid: process.pid, at: Date.now() - 31_000 });
    expect(request("bot:QA", "LL-1", quick).code).toBe(0);
  });

  test("a fresh lock held by a live process is respected", () => {
    lockWith({ pid: process.pid, at: Date.now() });
    const r = request("bot:QA", "LL-1", quick);
    expect(r.code).not.toBe(0);
    expect(r.code).not.toBe(75);
    expect(r.out).toContain("lock");
  });
});

describe("sweep --attention", () => {
  const attention = (now: number, extra: Record<string, string> = {}) => run(["sweep", "--attention"], { now, extra });

  test("exits non-zero when everything is quiet", () => {
    expect(attention(T0).code).not.toBe(0);
    const a = request("bot:QA", "LL-1");
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)]);
    expect(attention(T0 + 2 * MIN).code).not.toBe(0);
  });

  test("wakes someone when the head of the queue has waited more than 20 minutes", () => {
    for (const [i, owner] of ["bot:A", "bot:B", "bot:C"].entries()) {
      const r = request(owner, `LL-${i}`);
      const p = sleeper();
      if (r.code === 0) run(["attach", r.id, "--pid", String(p.pid)], { now: T0 + MIN });
    }
    expect(attention(T0 + 19 * MIN).code).not.toBe(0);
    const r = attention(T0 + 21 * MIN);
    expect(r.code).toBe(0);
    expect(r.out).toContain("bot:C");
    // One wake per wait: the next tick, 3 minutes later, stays quiet while the same head keeps waiting.
    expect(attention(T0 + 24 * MIN).code).not.toBe(0);
  });

  test("wakes someone when the same grant lapses twice", () => {
    request("bot:QA", "LL-1");
    expect(attention(T0 + 11 * MIN).code).not.toBe(0);
    request("bot:QA", "LL-1", { now: T0 + 12 * MIN });
    const r = attention(T0 + 23 * MIN);
    expect(r.code).toBe(0);
    expect(r.out).toContain("LL-1");
    expect(attention(T0 + 24 * MIN).code).not.toBe(0);
  });

  test("resends a failed notification, and wakes someone when the resend fails twice", () => {
    const a = request("bot:QA", "LL-1");
    request("bot:QA", "LL-2");
    const c = request("bot:Eng", "LL-3");
    const failing = { SLOT_NOTIFY_EXIT: "1" };
    run(["release", a.id], { extra: failing });
    expect(lease(c.id)).toMatchObject({ state: "granted", notifiedAt: null });

    expect(attention(T0 + MIN, failing).code).toBe(0);
    expect(attention(T0 + 2 * MIN, failing).code).toBe(0);
    expect(attention(T0 + 3 * MIN).code).not.toBe(0);
    expect(lease(c.id)?.notifiedAt).not.toBeNull();
    const handoffs = notifications().filter((n) => flag(n, "--type") === "handoff");
    expect(handoffs).toHaveLength(4);
    expect(attention(T0 + 4 * MIN).code).not.toBe(0);
    expect(notifications().filter((n) => flag(n, "--type") === "handoff")).toHaveLength(4);
  });

  test("wakes someone when a forced lease has run for more than 30 minutes", () => {
    const a = request("bot:QA", "LL-1");
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)]);
    const s = state();
    s.leases[0]!.forced = true;
    writeState(s);
    expect(attention(T0 + 29 * MIN).code).not.toBe(0);
    expect(attention(T0 + 31 * MIN).code).toBe(0);
    expect(attention(T0 + 34 * MIN).code).not.toBe(0);
  });

  test("warns the holder once at 80% of the deadline, without waking anyone", () => {
    const a = request("bot:QA", "LL-1", { maxMin: 10 });
    const p = sleeper();
    run(["attach", a.id, "--pid", String(p.pid)]);
    expect(attention(T0 + 7 * MIN).code).not.toBe(0);
    expect(notifications()).toHaveLength(0);
    expect(attention(T0 + 8 * MIN).code).not.toBe(0);
    expect(attention(T0 + 9 * MIN).code).not.toBe(0);
    const warnings = notifications();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual(expect.arrayContaining(["--to", "bot:QA"]));
    expect(flag(warnings[0]!, "--body")).toContain(a.id);
  });

  test("--check changes nothing and exits 0 only when there is work", () => {
    const a = request("bot:QA", "LL-1");
    expect(run(["sweep", "--check"], { now: T0 + MIN }).code).not.toBe(0);
    expect(run(["sweep", "--check"], { now: T0 + 11 * MIN }).code).toBe(0);
    expect(lease(a.id)?.state).toBe("granted");
  });
});

describe("status", () => {
  test("lists holders and the queue", () => {
    const a = request("bot:QA", "LL-1");
    request("bot:Eng", "LL-2");
    request("bot:Eng", "LL-3");
    const r = run(["status"], { now: T0 + 3 * MIN });
    expect(r.out).toContain(a.id);
    expect(r.out).toMatch(/LL-3/);
    const json = JSON.parse(run(["status", "--json"]).out);
    expect(json.holders).toHaveLength(2);
    expect(json.queue.map((l: Lease) => l.label)).toEqual(["LL-3"]);
  });
});

describe("exec", () => {
  test("runs the command under a lease with its ports, then releases it", () => {
    const r = run(["exec", "--kind", "test-browser", "--owner", "bot:QA", "--label", "LL-9", "--", "sh", "-c", 'echo "$LINKLOG_SLOT $TEST_UI_PORT $TEST_API_PORT"; exit 3']);
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/s-\S+ 3010 8790/);
    expect(state().leases).toHaveLength(0);
    expect(log().map((e) => e.event)).toEqual(["requested", "granted", "attached", "released"]);
  });

  test("exits 75 without starting the command when no slot is free", () => {
    request("bot:QA", "LL-1");
    request("bot:QA", "LL-2");
    const r = run(["exec", "--kind", "verify", "--", "sh", "-c", "echo COMMAND-STARTED"]);
    expect(r.code).toBe(75);
    expect(r.out).not.toContain("COMMAND-STARTED");
  });
});

describe("slotPorts", () => {
  test("returns the two port blocks, index 0 matching tests/browser/env.ts", async () => {
    for (const k of ["TEST_UI_PORT", "TEST_API_PORT", "TEST_SITE_PORT", "TEST_OTHER_APP_PORT"]) delete process.env[k];
    const env = await import("./browser/env");
    expect(slotPorts(0)).toEqual({
      verify: { ui: 3400, api: 9100 },
      testBrowser: { ui: env.UI_PORT, api: env.API_PORT, site: env.SITE_PORT, otherApp: env.OTHER_APP_PORT },
    });
    expect(slotPorts(1)).toEqual({ verify: { ui: 3410, api: 9110 }, testBrowser: { ui: 3020, api: 8890, site: 3097, otherApp: 3096 } });
  });
});
