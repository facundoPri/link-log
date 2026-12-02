#!/usr/bin/env bun
// Heavy-run slots (FAC-572): a machine-wide ledger that limits browser runs (verify.ts, test:browser) to two at once,
// plus a one-seat `desktop` pool for tools that cannot run headless. A coordinator requests a lease before it starts a
// worker; when no slot is free the request is queued and whoever frees a slot promotes the next one and wakes its owner.
//
//   bun scripts/slots.ts request --kind verify|test-browser|desktop --owner bot:<Name> --label <ticket> [--max-min 30]
//   bun scripts/slots.ts attach <id> [--pid <pid>]...      bind the worker's worktree, mark the lease running
//   bun scripts/slots.ts release <id>                      clean up, free the slot, promote the next request
//   bun scripts/slots.ts cancel <id>                       leave the queue
//   bun scripts/slots.ts extend <id> --min <≤30> --why <text>
//   bun scripts/slots.ts touch <id>                        mark a lease seen (a coordinator's lease with no live pid)
//   bun scripts/slots.ts status [--json]
//   bun scripts/slots.ts exec --kind <k> [--owner o] [--label l] [--wait] -- <cmd...>
//   bun scripts/slots.ts sweep [--check | --attention]
//   bun scripts/slots.ts outbox [--json | --ack <id>]      notices a sessionless sweep could not send; an agent sends, then acks
//
// The ledger lives in ~/.linklog/slots (LINKLOG_SLOTS_DIR): state.json (written temp-then-rename), lock/ (a mkdir
// mutex) and log.jsonl (one line per transition). LINKLOG_SLOTS_NOW injects the clock and LINKLOG_SLOT_NOTIFY_CMD the
// notifier (default `orca orchestration send`, called with --to --type --subject --body), so tests need no Orca.
// LINKLOG_SLOTS_SKIP_PORT_CHECK=1 skips the check that a leased run's ports are free (tests on a busy machine).
// LINKLOG_SLOTS_POLL_MS sets how often `exec --wait` looks for a free slot, and LINKLOG_SLOTS_NO_SIGNALS=1 makes cleanup
// scan but send no signals (to test what survives one).
//
// The harnesses call requireLease (verify.ts up) or run under `exec` (test:browser); with CI set neither touches the ledger.
// Cleanup, on release, reap and exec exit: `verify.ts down` for each session.json under the lease's worktree, SIGTERM then
// SIGKILL to each recorded process group, and the same to every other process whose environment carries
// LINKLOG_SLOT=<id> (Playwright's detached Chromium, orphaned workerd), never this process or its ancestors. It never
// deletes evidence/, logs/, the worktree or ~/.claude/projects/.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { slotPorts } from "./ports";

export type Kind = "verify" | "test-browser" | "desktop";
type Proc = { pid: number; started: string };
type Ending = "released" | "expired" | "reaped" | "cancelled";
export type Lease = {
  id: string;
  kind: Kind;
  owner: string;
  label: string;
  state: "queued" | "granted" | "running";
  index: number | null;
  auto: boolean;
  forced: boolean;
  maxMin: number;
  worktree: string | null;
  procs: Proc[];
  queuedAt: string;
  grantedAt: string | null;
  lastSeenAt: string | null;
  deadlineAt: string | null;
  notifiedAt: string | null;
  warnedAt: string | null;
  escalatedAt: string | null;
  /** When `sweep --attention` last woke someone about this lease (a long queue wait, a long forced run). */
  alarmedAt: string | null;
};
/** A notification for a lease's owner. `grant` marks the handoff whose delivery sets the lease's `notifiedAt`. */
type Pending = { leaseId: string; args: string[]; grant: boolean };
/** `sendingSince` (real time) marks an entry a sweep has taken to send; after SENDING_STALE_MS its sender is presumed dead. */
type Message = Pending & { id: string; resends: number; sendingSince?: number; lastError?: string; queuedAt?: number };
type Ledger = {
  version: 1;
  capacity: number;
  leases: Lease[];
  /** Notifications whose send failed; `sweep` re-sends them. */
  outbox: Message[];
  /** Grants that expired unclaimed, by `owner label`; cleared on attach. */
  lapses: Record<string, number>;
  /** Events someone has to look at, reported and cleared by `sweep --attention`. */
  attention: string[];
};

export const EXIT_BUSY = 75;
const KINDS: Kind[] = ["verify", "test-browser", "desktop"];
const MIN = 60_000;
const GRANT_TTL = 10 * MIN;
const SILENCE_TTL = 10 * MIN;
const DEADLINE_GRACE = 5 * MIN;
const QUEUE_ALARM = 20 * MIN;
const FORCED_ALARM = 30 * MIN;
const MAX_EXTEND_MIN = 30;
const LOCK_STALE_MS = 30_000;
const KILL_GRACE_MS = 5_000;
/** A grant still unannounced this long after it was saved lost its message (the sender died); it is queued again. */
const LOST_GRANT_MS = MIN;
const SENDING_STALE_MS = MIN;
/** An entry that failed this many resends is dropped (and logged): the recipient is not going to get it. */
export const MAX_RESENDS = 20;
/** "Slot expired" and "Slot reaped" are born when their lease ends, so they outlive it; they go stale after this long. */
export const END_NOTICE_TTL = 2 * 60 * MIN;
const isEndNotice = (m: Pending) => /^Slot (expired|reaped)/.test(m.args[m.args.indexOf("--subject") + 1] ?? "");

export class SlotError extends Error {}
/** The lock could not be taken, or was broken while held: nothing this command did was saved. */
class LockError extends SlotError {}
/** No slot is free: the caller exits 75 and does not wait. */
export class SlotBusy extends SlotError {}

const slotsDir = () => process.env.LINKLOG_SLOTS_DIR || join(homedir(), ".linklog/slots");
const clock = () => Number(process.env.LINKLOG_SLOTS_NOW) || Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const at = (s: string | null) => (s ? Date.parse(s) : NaN);
const pool = (kind: Kind) => (kind === "desktop" ? "desktop" : "heavy");
const active = (s: Ledger, id: string) => s.leases.find((l) => l.id === id);
const minutes = (ms: number) => Math.round(ms / MIN);

// --- processes: a pid counts as ours only while its start time matches, so a reused pid is not alive ---

function pidExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
export function startTime(pid: number): string | null {
  if (!pidExists(pid)) return null;
  const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)]);
  return (r.exitCode === 0 && r.stdout.toString().trim()) || null;
}
const isAlive = (p: Proc) => startTime(p.pid) === p.started;
function procOf(pid: number): Proc {
  const started = startTime(pid);
  if (!started) throw new SlotError(`process ${pid} is not running`);
  return { pid, started };
}
function selfAndAncestors() {
  const pids = new Set<number>();
  for (let pid = process.pid; pid > 1 && !pids.has(pid); ) {
    pids.add(pid);
    pid = Number(Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)]).stdout.toString().trim()) || 0;
  }
  return pids;
}
function signalPid(pid: number, sig: NodeJS.Signals) {
  try {
    process.kill(pid, sig);
  } catch {}
}
function signal(pid: number, sig: NodeJS.Signals) {
  try {
    process.kill(-pid, sig); // the whole process group, when the pid leads one
  } catch {
    signalPid(pid, sig);
  }
}
/**
 * SIGTERM, then SIGKILL after 5 s, to each live recorded process (and, with `groups`, its process group), never this
 * process or its ancestors.
 */
export function stop(procs: Proc[], groups = true) {
  if (process.env.LINKLOG_SLOTS_NO_SIGNALS) return;
  const spared = selfAndAncestors();
  const targets = procs.filter((p) => !spared.has(p.pid) && isAlive(p));
  const send = (p: Proc, sig: NodeJS.Signals) => (groups ? signal(p.pid, sig) : signalPid(p.pid, sig));
  for (const p of targets) send(p, "SIGTERM");
  const until = Date.now() + KILL_GRACE_MS;
  while (Date.now() < until && targets.some(isAlive)) Bun.sleepSync(100);
  for (const p of targets.filter(isAlive)) send(p, "SIGKILL");
}

/** Processes whose environment carries `LINKLOG_SLOT=<id>`, found with `ps -E` (macOS) or /proc (Linux); not this process or its ancestors. */
export function markedProcs(id: string): Proc[] {
  const spared = selfAndAncestors();
  const marker = new RegExp(`(^|[\\s\\0])LINKLOG_SLOT=${id.replace(/[^\w-]/g, "")}($|[\\s\\0])`);
  const pids: number[] = [];
  if (process.platform === "linux") {
    for (const name of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
      try {
        if (marker.test(readFileSync(`/proc/${name}/environ`, "utf8"))) pids.push(Number(name));
      } catch {} // gone, or not ours
    }
  } else {
    const out = Bun.spawnSync(["ps", "-Eww", "-A", "-o", "pid=,command="]).stdout.toString();
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s(.*)$/.exec(line);
      if (m && marker.test(m[2]!)) pids.push(Number(m[1]));
    }
  }
  return pids.filter((pid) => !spared.has(pid)).flatMap((pid) => {
    const started = startTime(pid);
    return started ? [{ pid, started }] : [];
  });
}

// --- the ledger: lock, state and log ---
const readOwner = (lock: string) => {
  try {
    return readFileSync(join(lock, "owner.json"), "utf8");
  } catch {
    return null;
  }
};
/** A lock is stale when its owner is dead (pid plus start time) or it is over 30 s old. */
function lockIsStale(lock: string, raw: string | null) {
  if (raw === null) {
    try {
      return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS; // its owner died between mkdir and writing owner.json
    } catch {
      return false;
    }
  }
  let owner: { pid: number; started?: string; at: number };
  try {
    owner = JSON.parse(raw);
  } catch {
    return false; // being written
  }
  if (Date.now() - owner.at > LOCK_STALE_MS) return true;
  return owner.started ? !isAlive({ pid: owner.pid, started: owner.started }) : !pidExists(owner.pid);
}
/**
 * Break a stale lock without taking a fresh one: the owner we judged may have released it and exited, letting another
 * process take the lock in between. So break only if owner.json is still the one judged, and put back anything else.
 */
function breakLock(lock: string, judged: string | null) {
  if (readOwner(lock) !== judged) return;
  const moved = `${lock}.stale-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    renameSync(lock, moved);
  } catch {
    return;
  }
  if (readOwner(moved) !== judged) {
    try {
      renameSync(moved, lock);
      return;
    } catch {}
  }
  rmSync(moved, { recursive: true, force: true });
}
/** `mkdir` is the mutex. `fn` gets a check to run before writing, which fails if the lock was broken under it. */
function withLock<T>(fn: (assertHeld: () => void) => T): T {
  const dir = slotsDir();
  const lock = join(dir, "lock");
  mkdirSync(dir, { recursive: true });
  const timeout = Number(process.env.LINKLOG_SLOTS_LOCK_TIMEOUT_MS) || 15_000;
  const started = startTime(process.pid);
  const start = Date.now();
  let mine = "";
  for (;;) {
    try {
      mkdirSync(lock);
      mine = JSON.stringify({ pid: process.pid, started, at: Date.now() });
      writeFileSync(join(lock, "owner.json"), mine);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOENT") throw e; // ENOENT: broken between mkdir and write; try again
    }
    const raw = readOwner(lock);
    if (lockIsStale(lock, raw)) {
      breakLock(lock, raw);
      continue;
    }
    if (Date.now() - start > timeout) throw new LockError(`the slots lock ${lock} is held by another live process; try again`);
    Bun.sleepSync(5 + Math.random() * 20);
  }
  const assertHeld = () => {
    if (readOwner(lock) !== mine) throw new LockError("the slots lock was broken while this command held it; nothing was saved, try again");
  };
  try {
    return fn(assertHeld);
  } finally {
    if (readOwner(lock) === mine) rmSync(lock, { recursive: true, force: true });
  }
}

function load(): Ledger {
  try {
    const s = JSON.parse(readFileSync(join(slotsDir(), "state.json"), "utf8")) as Partial<Ledger>;
    return { version: 1, capacity: s.capacity ?? 2, leases: s.leases ?? [], outbox: s.outbox ?? [], lapses: s.lapses ?? {}, attention: s.attention ?? [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { version: 1, capacity: 2, leases: [], outbox: [], lapses: {}, attention: [] };
  }
}
function save(s: Ledger) {
  const file = join(slotsDir(), "state.json");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, file);
}

/** One command's view of time and its side effects. A dry run (`sweep --check`) records what it would do instead. */
type Tx = { t: number; dry: boolean; actions: string[]; reaped: Lease[]; messages: Pending[] };
const newTx = (dry = false): Tx => ({ t: clock(), dry, actions: [], reaped: [], messages: [] });

function logLine(t: number, event: string, fields: Record<string, unknown>) {
  appendFileSync(join(slotsDir(), "log.jsonl"), JSON.stringify({ at: iso(t), event, ...fields }) + "\n");
}
function record(tx: Tx, event: string, l: Lease, extra: Record<string, unknown> = {}) {
  tx.actions.push(`${event} ${l.id}`);
  if (!tx.dry) logLine(tx.t, event, { id: l.id, kind: l.kind, owner: l.owner, label: l.label, ...extra });
}
function lastEvent(id: string) {
  try {
    const lines = readFileSync(join(slotsDir(), "log.jsonl"), "utf8").trim().split("\n");
    return lines.map((l) => JSON.parse(l) as { at: string; event: string; id: string }).findLast((e) => e.id === id);
  } catch {
    return undefined;
  }
}

/** A person running `release` or `request` by hand has no orca to read the handoff, so the text goes to their terminal. */
function showHandoff(cmd: string, args: string[]) {
  const orca = cmd ? /^orca(\s|$)/.test(cmd) : !!Bun.which("orca");
  if (orca) return;
  const flag = (name: string) => args[args.indexOf(name) + 1] ?? "";
  console.log(`HANDOFF\nto: ${flag("--to")}\nsubject: ${flag("--subject")}\nbody: ${flag("--body")}`);
}
const asHandoff = (args: string[]) => {
  const i = args.indexOf("--type");
  return i < 0 || !args[args.indexOf("--to") + 1]?.startsWith("bot:") ? args : args.with(i + 1, "handoff");
};
/** `orca orchestration send` needs the calling terminal; a sweep run by an automation's precheck has none. */
const NO_SENDER = "no_active_sender_terminal";
type Delivery = { ok: boolean; error?: string; noSender?: boolean };
function deliver(args: string[]): Delivery {
  const cmd = process.env.LINKLOG_SLOT_NOTIFY_CMD || "orca orchestration send";
  showHandoff(process.env.LINKLOG_SLOT_NOTIFY_CMD ?? "", args);
  const r = Bun.spawnSync(["sh", "-c", `${cmd} "$@"`, "slots-notify", ...args], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
  if (r.exitCode === 0) return { ok: true };
  const out = `${r.stderr}${r.stdout}`.trim();
  const error = (out.split("\n")[0] ?? "").slice(0, 300) || `exit ${r.exitCode}`;
  return { ok: false, error, noSender: out.includes(NO_SENDER) };
}
/**
 * Queue a message for a lease's owner; `transact` sends it once the lock is released. Messages go to bots only; a
 * person holding a slot is watching their terminal.
 */
function notify(tx: Tx, s: Ledger, l: Lease, subject: string, body: string, grant = false) {
  if (!l.owner.startsWith("bot:")) return;
  tx.actions.push(`notify ${l.owner}: ${subject}`);
  if (!tx.dry) tx.messages.push({ leaseId: l.id, args: ["--to", l.owner, "--type", "handoff", "--subject", subject, "--body", body], grant });
}
/** Deliver outside the lock (a send can take seconds), then record the outcome in a short second transaction. */
function send(t: number, messages: Pending[]) {
  if (!messages.length) return;
  const results = messages.map((m) => ({ m, d: deliver(m.args) }));
  try {
    recordDeliveries(t, results);
  } catch (e) {
    if (!(e instanceof LockError)) throw e;
    console.error(`messages were sent but their outcome was not recorded: ${e.message}`);
  }
}
function recordDeliveries(t: number, results: { m: Pending; d: Delivery }[]) {
  withLedger((s) => {
    for (const { m, d } of results) {
      if (d.ok) {
        const l = m.grant ? active(s, m.leaseId) : undefined;
        if (l) l.notifiedAt = iso(t);
        continue;
      }
      s.outbox.push({ ...m, id: Math.random().toString(16).slice(2), resends: 0, lastError: d.error, queuedAt: t });
      logLine(t, "notify_failed", { id: m.leaseId, to: m.args[1], subject: m.args[5], error: d.error });
    }
  });
}

// --- transitions ---

function newId(s: Ledger, t: number) {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  for (;;) {
    const id = `s-${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}-${Math.random().toString(16).slice(2, 5)}`;
    if (!active(s, id)) return id;
  }
}
const holders = (s: Ledger, kind: Kind) => s.leases.filter((l) => pool(l.kind) === pool(kind) && l.state !== "queued");
const queue = (s: Ledger, kind: Kind) => s.leases.filter((l) => pool(l.kind) === pool(kind) && l.state === "queued");
const capacity = (s: Ledger, kind: Kind) => (pool(kind) === "desktop" ? 1 : s.capacity);
function freeIndex(s: Ledger, kind: Kind) {
  const taken = new Set(holders(s, kind).filter((l) => !l.forced).map((l) => l.index));
  for (let i = 0; i < capacity(s, kind); i++) if (!taken.has(i)) return i;
  return null;
}

function grant(tx: Tx, l: Lease, index: number) {
  Object.assign(l, { state: "granted", index, grantedAt: iso(tx.t), lastSeenAt: iso(tx.t), deadlineAt: iso(tx.t + l.maxMin * MIN) });
  record(tx, "granted", l, { index, ...(l.forced ? { forced: true } : {}) });
}
function end(tx: Tx, s: Ledger, l: Lease, how: Ending, extra: Record<string, unknown> = {}) {
  s.leases = s.leases.filter((x) => x !== l);
  s.outbox = s.outbox.filter((m) => !(m.grant && m.leaseId === l.id));
  record(tx, how, l, { worktree: l.worktree, ...extra });
}
/** Fill free slots from the head of each pool's queue, first in, first out. */
function promote(tx: Tx, s: Ledger) {
  for (const kind of ["verify", "desktop"] as const) {
    for (let head = queue(s, kind)[0], index = freeIndex(s, kind); head && index !== null; head = queue(s, kind)[0], index = freeIndex(s, kind)) {
      grant(tx, head, index);
      notify(tx, s, head, ...grantMessage(head), true);
    }
  }
}
const grantMessage = (l: Lease) => [`Slot granted: ${l.label}`, `${l.id}; start the worker now; expires unclaimed in 10 min`] as const;
function staleReason(l: Lease, t: number) {
  const live = l.procs.some(isAlive);
  if (l.auto && l.procs.length > 0 && !live) return "none of its processes is alive";
  if (!l.auto && !live && t - at(l.lastSeenAt) > SILENCE_TTL) return "no process alive and not seen for 10 minutes";
  if (t - at(l.deadlineAt) > DEADLINE_GRACE) return "it passed its deadline more than 5 minutes ago";
  return null;
}

const releasing = new Set<string>();

/** Reap what is stale and promote: every mutating command runs this first. */
function maintain(tx: Tx, s: Ledger) {
  const t = tx.t;
  for (const l of [...s.leases]) {
    if (l.state === "granted" && t - at(l.grantedAt) >= GRANT_TTL) {
      end(tx, s, l, "expired");
      const key = `${l.owner} ${l.label}`;
      s.lapses[key] = (s.lapses[key] ?? 0) + 1;
      if (s.lapses[key] >= 2) s.attention.push(`the grant for ${l.label} (${l.owner}) lapsed twice`);
      notify(tx, s, l, `Slot expired: ${l.label}`, `${l.id} was not attached within 10 min and went to the next request. Request again if the run is still needed.`);
      continue;
    }
    if (l.state !== "running" || releasing.has(l.id)) continue;
    const why = staleReason(l, t);
    if (why) {
      end(tx, s, l, "reaped", { why });
      tx.reaped.push(l);
      notify(tx, s, l, `Slot reaped: ${l.label}`, `${l.id} was reaped: ${why}. Its processes were stopped and the slot went to the next request.`);
      continue;
    }
    const granted = at(l.grantedAt);
    const deadline = at(l.deadlineAt);
    if (t >= deadline && !l.escalatedAt) {
      l.escalatedAt = l.warnedAt = iso(t);
      record(tx, "deadline", l);
      notify(tx, s, l, `Slot deadline reached: ${l.label}`, `${l.id} reached its deadline; it is reaped in 5 min unless you run \`bun scripts/slots.ts extend ${l.id} --min <n> --why <text>\` or release it.`);
    } else if (t >= granted + 0.8 * (deadline - granted) && !l.warnedAt) {
      l.warnedAt = iso(t);
      record(tx, "warned", l);
      notify(tx, s, l, `Slot deadline near: ${l.label}`, `${l.id} reaches its deadline in ${minutes(deadline - t)} min. Extend it or release it when the run ends.`);
    }
  }
  promote(tx, s);
  requeueLostGrants(tx, s);
}
/** A grant saved but never announced (the sender died, or could not record the outcome) goes to the outbox. */
function requeueLostGrants(tx: Tx, s: Ledger) {
  for (const l of s.leases) {
    if (l.state !== "granted" || l.notifiedAt || !l.owner.startsWith("bot:") || tx.t - at(l.grantedAt) < LOST_GRANT_MS) continue;
    if (s.outbox.some((m) => m.grant && m.leaseId === l.id)) continue;
    const [subject, body] = grantMessage(l);
    s.outbox.push({ id: Math.random().toString(16).slice(2), leaseId: l.id, grant: true, resends: 0, args: ["--to", l.owner, "--type", "handoff", "--subject", subject, "--body", body] });
    record(tx, "grant_requeued", l);
  }
}

/** Load the ledger under the lock, run `fn` and save, even when `fn` throws (its error is rethrown after saving). */
function withLedger<T>(fn: (s: Ledger) => T): T {
  return withLock((assertHeld) => {
    const s = load();
    let out: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      out = { ok: true, value: fn(s) };
    } catch (error) {
      out = { ok: false, error };
    }
    assertHeld();
    save(s);
    if (!out.ok) throw out.error;
    return out.value;
  });
}

/**
 * Run `fn` on the locked ledger after maintenance and save it. Then, with the lock released, stop the processes of
 * anything reaped and send the queued messages. A command that throws still saves and sends its maintenance.
 */
function transact<T>(fn: (tx: Tx, s: Ledger) => T): T {
  const tx = newTx();
  try {
    return withLedger((s) => {
      maintain(tx, s);
      return fn(tx, s);
    });
  } catch (e) {
    if (e instanceof LockError) {
      // unsaved: announce and clean up nothing
      tx.messages = [];
      tx.reaped = [];
    }
    throw e;
  } finally {
    const notes = tx.reaped.flatMap((l) => cleanup(l) ?? []); // a survivor is news for `sweep --attention`
    send(tx.t, tx.messages);
    if (notes.length) withLedger((s) => void s.attention.push(...notes));
  }
}

// --- cleanup: everything a lease started, and nothing the owner keeps ---

function sessionRuns(worktree: string) {
  const base = join(worktree, ".cache/verify-linklog");
  try {
    return readdirSync(base).map((n) => join(base, n)).filter((d) => existsSync(join(d, "session.json")));
  } catch {
    return [];
  }
}
/** `verify.ts down` deletes the instance state and keeps evidence/ and logs/. It must not release the lease again. */
function runDown(worktree: string, runDir: string) {
  const own = join(worktree, ".agents/skills/verify-linklog/scripts/verify.ts");
  const script = existsSync(own) ? own : join(import.meta.dir, "../.agents/skills/verify-linklog/scripts/verify.ts");
  Bun.spawnSync([process.execPath, script, "down", "--run", runDir], {
    cwd: worktree,
    env: { ...process.env, LINKLOG_SLOT_CLEANUP: "1" },
    stdout: "ignore",
    stderr: "ignore",
    timeout: 60_000,
  });
}
/** Stop what the lease started. Returns a note for `sweep --attention` when something carrying its marker survives. */
function cleanup(l: Lease): string | null {
  if (l.worktree) for (const run of sessionRuns(l.worktree)) runDown(l.worktree, run);
  stop(l.procs);
  stop(markedProcs(l.id), false);
  if (l.worktree) {
    const binding = join(l.worktree, ".cache/slot");
    if (existsSync(binding) && readFileSync(binding, "utf8").trim() === l.id) rmSync(binding, { force: true });
  }
  const left = markedProcs(l.id);
  return left.length ? `${l.id} (${l.owner}, ${l.label}) ended but ${left.length} process(es) still carry its marker: pids ${left.map((p) => p.pid).join(", ")}` : null;
}

// --- commands ---

export type Requested = { granted: true; lease: Lease } | { granted: false; lease: Lease; position: number };
const FORCED_INDEXES = [2, 3];
function forcedIndex(s: Ledger) {
  const taken = new Set(s.leases.filter((l) => l.forced).map((l) => l.index));
  const index = FORCED_INDEXES.find((i) => !taken.has(i));
  if (index === undefined) throw new SlotError("too many forced slots are in use; wait for one to end");
  return index;
}

/** `force` (people only, `LINKLOG_SLOT=force`) takes an extra slot beyond the capacity, with its own port block. */
export function request(opts: { kind: Kind; owner: string; label: string; maxMin?: number; auto?: boolean; force?: boolean }): Requested {
  if (!KINDS.includes(opts.kind)) throw new SlotError(`--kind must be one of ${KINDS.join(", ")}`);
  if (opts.maxMin !== undefined && !(opts.maxMin > 0)) throw new SlotError("--max-min must be a positive number of minutes");
  if (opts.force && pool(opts.kind) !== "heavy") throw new SlotError("LINKLOG_SLOT=force applies to verify and test-browser only");
  return transact((tx, s) => {
    let l = s.leases.find((x) => x.owner === opts.owner && x.label === opts.label);
    if (!l) {
      l = {
        id: newId(s, tx.t),
        kind: opts.kind,
        owner: opts.owner,
        label: opts.label,
        state: "queued",
        index: null,
        auto: opts.auto ?? false,
        forced: !!opts.force,
        maxMin: opts.maxMin ?? 30,
        worktree: null,
        procs: [],
        queuedAt: iso(tx.t),
        grantedAt: null,
        lastSeenAt: null,
        deadlineAt: null,
        notifiedAt: null,
        warnedAt: null,
        escalatedAt: null,
        alarmedAt: null,
      };
      s.leases.push(l);
      record(tx, "requested", l);
      const index = opts.force ? forcedIndex(s) : queue(s, l.kind)[0] === l ? freeIndex(s, l.kind) : null;
      if (index !== null) {
        grant(tx, l, index);
        l.notifiedAt = l.grantedAt; // told by this command's own output
      }
    }
    return l.state === "queued" ? { granted: false, lease: l, position: queue(s, l.kind).indexOf(l) + 1 } : { granted: true, lease: l };
  });
}

function worktreeOf(cwd: string) {
  const r = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stderr: "ignore" });
  return (r.exitCode === 0 && r.stdout.toString().trim()) || cwd;
}
function notActive(id: string) {
  const e = lastEvent(id);
  return new SlotError(e ? `lease ${id} is not active: ${e.event} at ${e.at}. Report to your coordinator.` : `no lease ${id}`);
}

export function attach(id: string, pids: number[] = [], cwd = process.cwd()) {
  const worktree = worktreeOf(cwd);
  const procs = pids.map(procOf);
  return transact((tx, s) => {
    const l = active(s, id);
    if (!l) throw notActive(id);
    if (l.state === "queued") throw new SlotError(`lease ${id} is still queued; wait for the grant`);
    if (l.state === "running" && l.worktree !== worktree) throw new SlotError(`lease ${id} is attached to ${l.worktree}`);
    l.state = "running";
    l.worktree = worktree;
    l.lastSeenAt = iso(tx.t);
    l.procs.push(...procs.filter((p) => !l.procs.some((q) => q.pid === p.pid)));
    delete s.lapses[`${l.owner} ${l.label}`];
    mkdirSync(join(worktree, ".cache"), { recursive: true });
    writeFileSync(join(worktree, ".cache/slot"), id + "\n");
    record(tx, "attached", l, { worktree, pids: procs.map((p) => p.pid) });
    return l;
  });
}

/** Stop the lease's processes, free its slot and promote the next request. Releasing twice is fine. */
export function release(id: string) {
  const l = active(load(), id);
  releasing.add(id); // its processes are about to die: that is not a crash to reap
  const note = l ? cleanup(l) : null; // before the slot is freed, so the next holder never meets this run's ports
  return transact((tx, s) => {
    releasing.delete(id);
    if (note) s.attention.push(note);
    const l = active(s, id);
    if (!l) return false;
    end(tx, s, l, "released");
    promote(tx, s);
    return true;
  });
}

export function cancel(id: string) {
  return transact((tx, s) => {
    const l = active(s, id);
    if (!l) return false;
    if (l.state === "running") throw new SlotError(`lease ${id} is running; release it instead`);
    end(tx, s, l, "cancelled");
    promote(tx, s);
    return true;
  });
}

export function extend(id: string, min: number, why: string) {
  if (!(min > 0 && min <= MAX_EXTEND_MIN)) throw new SlotError(`--min must be between 1 and ${MAX_EXTEND_MIN}`);
  if (!why.trim()) throw new SlotError("--why is required");
  return transact((tx, s) => {
    const l = active(s, id);
    if (!l) throw notActive(id);
    if (l.state === "queued") throw new SlotError(`lease ${id} is still queued`);
    l.deadlineAt = iso(Math.max(at(l.deadlineAt), tx.t) + min * MIN);
    l.lastSeenAt = iso(tx.t);
    l.warnedAt = l.escalatedAt = null;
    record(tx, "extended", l, { why, deadlineAt: l.deadlineAt });
    return l;
  });
}

/** Mark a lease as seen, so a coordinator's lease with no live process is not reaped while its worker is busy. */
export function touch(id: string) {
  return transact((tx, s) => {
    const l = active(s, id);
    if (!l) throw notActive(id);
    l.lastSeenAt = iso(tx.t);
    return l;
  });
}

/**
 * Take the outbox under the lock, so two sweeps never send the same entry, and drop a grant whose lease is no longer
 * waiting to be claimed. Deliver outside the lock, then record: failures go back to the outbox. Returns what was resent.
 */
function resend(t: number) {
  const claimed = withLedger((s) => {
    s.outbox = s.outbox.filter((m) => {
      const state = active(s, m.leaseId)?.state;
      m.queuedAt ??= t; // an entry queued before it was recorded starts its clock now
      const why = m.grant && state !== "granted" ? "grant_moot" : !state && !isEndNotice(m) ? "lease_ended" : isEndNotice(m) && t - m.queuedAt > END_NOTICE_TTL ? "stale" : m.resends >= MAX_RESENDS ? "resend_cap" : null;
      if (why) logLine(t, "notify_dropped", { id: m.leaseId, to: m.args[1], subject: m.args[5], resends: m.resends, why });
      return !why;
    });
    for (const m of s.outbox) m.args = asHandoff(m.args); // entries queued before notices became handoffs
    const free = s.outbox.filter((m) => !m.sendingSince || Date.now() - m.sendingSince > SENDING_STALE_MS);
    for (const m of free) m.sendingSince = Date.now();
    return free.map((m) => ({ ...m }));
  });
  if (!claimed.length) return [];
  const results = claimed.map((m) => ({ m, d: deliver(m.args) }));
  return withLedger((s) => {
    const resent: string[] = [];
    for (const { m: sent, d } of results) {
      const m = s.outbox.find((x) => x.id === sent.id);
      if (d.ok) {
        s.outbox = s.outbox.filter((x) => x.id !== sent.id);
        const l = sent.grant ? active(s, sent.leaseId) : undefined;
        if (l) l.notifiedAt = iso(t);
        resent.push(`resent ${sent.leaseId}`);
        continue;
      }
      if (!m) continue; // its lease ended meanwhile
      delete m.sendingSince;
      if (m.lastError !== d.error) logLine(t, "notify_failed", { id: m.leaseId, to: m.args[1], subject: m.args[5], error: d.error });
      m.lastError = d.error;
      if (d.noSender) continue; // no Orca session here: the automation's agent sends it (`outbox`); not the recipient's fault
      if (++m.resends === 2) s.attention.push(`a message to ${m.args[1]} about ${m.leaseId} failed to send three times`);
    }
    return resent;
  });
}
/** Long waits and long forced runs, each reported once per lease so the precheck doesn't wake an agent every tick. */
function alarms(s: Ledger, t: number) {
  const found: string[] = [];
  const alarm = (l: Lease, text: string) => {
    if (l.alarmedAt) return;
    l.alarmedAt = iso(t);
    found.push(text);
  };
  for (const kind of ["verify", "desktop"] as const) {
    const head = queue(s, kind)[0];
    if (head && t - at(head.queuedAt) > QUEUE_ALARM) alarm(head, `${head.owner} has waited ${minutes(t - at(head.queuedAt))} min for ${head.label} (${head.id})`);
  }
  for (const l of s.leases) if (l.forced && l.state !== "queued" && t - at(l.grantedAt) > FORCED_ALARM) alarm(l, `forced lease ${l.id} (${l.owner}) has run ${minutes(t - at(l.grantedAt))} min`);
  return found;
}

/**
 * Reap, promote and re-send failed messages. `check` changes nothing and reports whether there is work; `attention`
 * reports what someone has to look at. Returns the lines to print and whether the caller should exit 0.
 */
export function sweep(mode: "repair" | "check" | "attention" = "repair"): { lines: string[]; ok: boolean } {
  if (mode === "check") {
    const s = load();
    const tx = newTx(true);
    maintain(tx, s);
    const work = [...tx.actions, ...s.outbox.map((m) => `resend ${m.leaseId}`)];
    return { lines: work, ok: work.length > 0 };
  }
  const repaired = transact((tx) => tx.actions);
  const resent = resend(clock());
  if (mode === "repair") return { lines: [...repaired, ...resent], ok: true };
  const found = withLedger((s) => [
    ...s.attention.splice(0),
    ...alarms(s, clock()),
    ...(s.outbox.length ? [`${s.outbox.length} notice(s) to send: bun scripts/slots.ts outbox --json, send each, then outbox --ack <id>`] : []),
  ]);
  return { lines: found.length ? found : ["quiet"], ok: found.length > 0 };
}

/** The pending notices, for an agent with an Orca session to send. */
export function outboxEntries() {
  return load().outbox.map((m) => {
    const flag = (name: string) => m.args[m.args.indexOf(name) + 1] ?? "";
    return { id: m.id, leaseId: m.leaseId, to: flag("--to"), type: flag("--type"), subject: flag("--subject"), body: flag("--body") };
  });
}
/** Mark an outbox entry delivered (an agent sent it): it leaves the outbox and the delivery is logged. */
export function ackOutbox(id: string) {
  return withLedger((s) => {
    const m = s.outbox.find((x) => x.id === id);
    if (!m) throw new SlotError(`no outbox entry ${id}`);
    s.outbox = s.outbox.filter((x) => x !== m);
    const l = m.grant ? active(s, m.leaseId) : undefined;
    if (l) l.notifiedAt = iso(clock());
    logLine(clock(), "notify_delivered", { id: m.leaseId, to: m.args[1], subject: m.args[5] });
  });
}

export function status() {
  const s = load();
  const t = clock();
  const view = (l: Lease) => ({ ...l, livePids: l.procs.filter(isAlive).map((p) => p.pid) });
  return { t, holders: s.leases.filter((l) => l.state !== "queued").map(view), queue: s.leases.filter((l) => l.state === "queued").map(view) };
}
function formatStatus({ t, holders, queue }: ReturnType<typeof status>) {
  const age = (s: string | null) => `${minutes(t - at(s))}m`;
  const lines = holders.length ? ["Holders:"] : ["Holders: none"];
  for (const l of holders)
    lines.push(
      `  ${l.id}  ${l.kind}#${l.index}  ${l.state}${l.forced ? " FORCED" : ""}${l.auto ? " auto" : ""}  ${l.owner}  ${l.label}  age ${age(l.grantedAt)}  left ${minutes(at(l.deadlineAt) - t)}m  pids ${l.livePids.join(",") || "none"}`,
    );
  lines.push(queue.length ? "Queue:" : "Queue: empty");
  for (const [i, l] of queue.entries()) lines.push(`  ${i + 1}. ${l.id}  ${l.kind}  ${l.owner}  ${l.label}  waiting ${age(l.queuedAt)}`);
  return lines.join("\n");
}

const busy = (kind: Kind) => new SlotBusy(`${formatStatus(status())}\nNo ${kind} slot is free. Do not wait or retry; report to your coordinator.`);
const forcing = () => process.env.LINKLOG_SLOT === "force";
/** The lease a run belongs to: LINKLOG_SLOT, else <root>/.cache/slot (written by `attach`). Only a granted or running heavy lease counts. */
function boundLease(root: string) {
  let id = forcing() ? "" : process.env.LINKLOG_SLOT;
  if (!id && !forcing()) {
    try {
      id = readFileSync(join(root, ".cache/slot"), "utf8").trim();
    } catch {}
  }
  if (!id) return undefined;
  return transact((_tx, s) => {
    const l = active(s, id);
    return l && pool(l.kind) === "heavy" && l.state !== "queued" ? l : undefined;
  });
}
/** The ports a run on this lease listens on: what `exec` or `verify.ts up` starts must find them all free. */
function leasePorts(kind: Kind, index: number) {
  const p = slotPorts(index);
  return kind === "test-browser" ? [p.testBrowser.ui, p.testBrowser.api, p.testBrowser.site, p.testBrowser.otherApp] : [p.verify.ui, p.verify.api, p.verify.api + 1000];
}
/** Who listens on `port`: pids from lsof (none when nothing does, or when lsof is not installed). */
function listeners(port: number) {
  try {
    return Bun.spawnSync(["lsof", "-nP", "-ti", `tcp:${port}`, "-sTCP:LISTEN"]).stdout.toString().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
/**
 * A leased run owns its port block, so a listener there belongs to a run outside the slots (an old checkout, a dev
 * server, a person). Fail before anything starts, naming it: the slot is the caller's, the port is not.
 */
export function assertPortsFree(ports: number[]) {
  if (process.env.LINKLOG_SLOTS_SKIP_PORT_CHECK) return;
  const taken = ports.flatMap((port) => listeners(port).map((pid) => ({ port, pid })));
  if (!taken.length) return;
  const command = (pid: number) => Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)]).stdout.toString().trim().slice(0, 100);
  const lines = taken.map(({ port, pid }) => `  port ${port}: pid ${pid} ${command(pid)}`);
  throw new SlotError(`A port of this slot's block is in use:\n${lines.join("\n")}\nThat process belongs to a run outside the slots. Stop it (or have its owner stop it), then start again. Nothing was started.`);
}

/** The lease's ports and marker as the environment of the command it runs. */
function leaseEnv(l: Lease, kind: Kind) {
  const env: Record<string, string | undefined> = { ...process.env, LINKLOG_SLOT: l.id };
  if (kind === "test-browser" && l.index !== null) {
    const p = slotPorts(l.index).testBrowser;
    Object.assign(env, { TEST_UI_PORT: `${p.ui}`, TEST_API_PORT: `${p.api}`, TEST_SITE_PORT: `${p.site}`, TEST_OTHER_APP_PORT: `${p.otherApp}` });
  }
  return env;
}

/**
 * What a harness calls before it starts anything: the lease it runs under, or null under CI (the ledger is not used).
 * `owned` means it took the lease itself (an `auto` lease, released when its run is taken down); otherwise the lease
 * is a coordinator's, and the coordinator releases it. With no lease and no free slot, or a queue ahead, it throws
 * SlotBusy before anything has started.
 */
export function requireLease(kind: Kind, opts: { root: string }): { lease: Lease; owned: boolean } | null {
  if (process.env.CI) return null;
  const bound = boundLease(opts.root);
  if (bound) return { lease: bound, owned: false };
  const r = request({ kind, owner: `auto:${basename(opts.root)}`, label: opts.root, auto: true, force: forcing() });
  if (!r.granted) {
    cancel(r.lease.id);
    throw busy(kind);
  }
  return { lease: r.lease, owned: true };
}

/** Whether a lease is still in the ledger (a read; it reaps nothing). */
export const find = (id: string) => active(load(), id);

/** Run a command under a lease in its own process group; stop the group and release when it exits. */
export async function exec(opts: { kind: Kind; owner: string; label: string; wait: boolean; cmd: string[] }) {
  if (process.env.CI) {
    const child = Bun.spawn(opts.cmd, { stdio: ["inherit", "inherit", "inherit"] });
    const code = await child.exited;
    return child.signalCode ? 128 + (constants.signals[child.signalCode] ?? 0) : code;
  }
  const root = worktreeOf(process.cwd());
  let l: Lease;
  let owned = true;
  const bound = boundLease(root);
  if (bound) {
    [l, owned] = [bound, false]; // a coordinator's lease: its release is the coordinator's
  } else {
    let r = request({ ...opts, auto: true, force: forcing() });
    if (!r.granted && !opts.wait) {
      cancel(r.lease.id);
      console.error(busy(opts.kind).message);
      return EXIT_BUSY;
    }
    if (!r.granted) {
      const id = r.lease.id;
      const leave = () => (cancel(id), process.exit(130));
      process.once("SIGINT", leave);
      console.error(`Queued as ${id} at position ${r.position}; waiting for a slot.\n${formatStatus(status())}`);
      while (!r.granted) {
        await Bun.sleep(Number(process.env.LINKLOG_SLOTS_POLL_MS) || 5_000);
        r = request({ ...opts, auto: true });
      }
      process.off("SIGINT", leave);
    }
    l = r.lease;
  }
  let child: Bun.Subprocess | undefined;
  try {
    if (opts.kind === "test-browser") assertPortsFree(leasePorts("test-browser", l.index ?? 0));
    child = Bun.spawn(opts.cmd, { env: leaseEnv(l, opts.kind), stdio: ["inherit", "inherit", "inherit"], detached: true });
    attach(l.id, [process.pid, child.pid]);
    const forward = (sig: NodeJS.Signals) => () => signal(child!.pid, sig);
    process.on("SIGINT", forward("SIGINT"));
    process.on("SIGTERM", forward("SIGTERM"));
    const code = await child.exited;
    return child.signalCode ? 128 + (constants.signals[child.signalCode] ?? 0) : code;
  } finally {
    if (child) {
      signal(child.pid, "SIGTERM"); // leftovers in the child's group, e.g. a browser it started
      await Bun.sleep(200);
      signal(child.pid, "SIGKILL");
    }
    if (owned) release(l.id);
  }
}

// --- CLI ---

function cli(argv: string[]): number | Promise<number> {
  const [command, ...rest] = argv;
  const split = rest.indexOf("--");
  const { values: v, positionals } = parseArgs({
    args: split === -1 ? rest : rest.slice(0, split),
    allowPositionals: true,
    options: {
      kind: { type: "string" },
      owner: { type: "string" },
      label: { type: "string" },
      "max-min": { type: "string" },
      pid: { type: "string", multiple: true },
      min: { type: "string" },
      why: { type: "string" },
      json: { type: "boolean" },
      wait: { type: "boolean" },
      check: { type: "boolean" },
      attention: { type: "boolean" },
      ack: { type: "string" },
    },
  });
  const need = (name: string, value: string | undefined) => {
    if (!value) throw new SlotError(`${command} needs ${name}`);
    return value;
  };
  const id = () => need("a lease id", positionals[0]);
  switch (command) {
    case "request": {
      const r = request({ kind: need("--kind", v.kind) as Kind, owner: need("--owner", v.owner), label: need("--label", v.label), maxMin: v["max-min"] ? Number(v["max-min"]) : undefined });
      if (r.granted) return console.log(`GRANTED ${r.lease.id} index ${r.lease.index}`), 0;
      console.log(`QUEUED ${r.lease.id} position ${r.position}`);
      return EXIT_BUSY;
    }
    case "attach": {
      const l = attach(id(), (v.pid ?? []).map(Number));
      console.log(`ATTACHED ${l.id} ${l.kind}#${l.index} ${l.worktree}`);
      return 0;
    }
    case "release":
      console.log(release(id()) ? `RELEASED ${id()}` : `no active lease ${id()}; nothing to release`);
      return 0;
    case "cancel":
      console.log(cancel(id()) ? `CANCELLED ${id()}` : `no active lease ${id()}; nothing to cancel`);
      return 0;
    case "extend": {
      const l = extend(id(), Number(need("--min", v.min)), need("--why", v.why));
      console.log(`EXTENDED ${l.id} until ${l.deadlineAt}`);
      return 0;
    }
    case "touch":
      console.log(`TOUCHED ${touch(id()).id}`);
      return 0;
    case "status":
      console.log(v.json ? JSON.stringify(status(), null, 2) : formatStatus(status()));
      return 0;
    case "sweep": {
      const r = sweep(v.attention ? "attention" : v.check ? "check" : "repair");
      if (r.lines.length) console.log(r.lines.join("\n"));
      return r.ok ? 0 : 1;
    }
    case "outbox": {
      if (v.ack) return ackOutbox(v.ack), console.log(`ACKED ${v.ack}`), 0;
      const entries = outboxEntries();
      if (v.json) console.log(JSON.stringify(entries, null, 2));
      else for (const e of entries) console.log(`${e.id}  ${e.to}  ${e.type}  ${e.subject}`);
      return 0;
    }
    case "exec": {
      const cmd = split === -1 ? [] : rest.slice(split + 1);
      if (!cmd.length) throw new SlotError("exec needs a command after --");
      const kind = need("--kind", v.kind) as Kind;
      return exec({ kind, owner: v.owner ?? `user:${process.env.USER ?? "unknown"}`, label: v.label ?? `pid ${process.pid} ${kind}: ${cmd.join(" ")}`.slice(0, 80), wait: !!v.wait, cmd });
    }
    default:
      throw new SlotError(`unknown command ${command ?? "(none)"}; see the header of scripts/slots.ts`);
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await cli(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof SlotError) && !(e instanceof TypeError)) throw e;
    console.error(e.message);
    process.exitCode = e instanceof SlotBusy ? EXIT_BUSY : 1;
  }
}
