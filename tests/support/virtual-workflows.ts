// Runs many real LinkWorkflow instances at once on a virtual clock, with the parts of Cloudflare Workflows that slot
// hand-off depends on: stored step results, retries, sleeps, buffered events, timeouts, terminate and engine restarts.
// Like the local engine, a restart brings back the events it had already used. Step timeouts are not simulated.
// The queue consumer and the cron are the Worker's own. Time moves only when every instance is waiting for it.
import type { setup } from "../worker-harness";
import { dispatch, tick } from "../worker-harness";
import { LinkWorkflow } from "../../worker/workflow";
import { runCron } from "./env";

type Harness = Awaited<ReturnType<typeof setup>>;
type Stored = { value: unknown } | { error: unknown };
type SentEvent = { type: string; payload?: unknown };
type Status = "running" | "waiting" | "complete" | "errored" | "terminated";
type Instance = {
  id: string;
  /** What the engine persisted: step results, sleep deadlines and attempts used. It survives a restart. */
  stored: Map<string, Stored>;
  deadlines: Map<string, number>;
  attempts: Map<string, number>;
  events: SentEvent[];
  /** Every event it ever got. */
  received: SentEvent[];
  waiter?: { type: string; wake: () => void };
  status: Status;
  /** Each restart starts a new run; the code of an older one never continues. */
  run: number;
};
/** What happens to one event: delivered once, twice, a minute later, never (accepted and lost), or refused with an error. */
export type Delivery = "once" | "twice" | "late" | "lost" | "refused";

// Assumed, not measured: how long an event and a queue message take. Workflows starts up to 100 instances a second.
const EVENT_MS = 50, LATE_MS = 60_000, QUEUE_MS = 100, START_EVERY_MS = 10;
const UNIT_MS: Record<string, number> = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };
const durationMs = (value: string | number) => {
  if (typeof value === "number") return value;
  const [amount, unit = ""] = value.split(" ");
  const ms = Number(amount) * UNIT_MS[unit.replace(/s$/, "")]!;
  if (!Number.isFinite(ms)) throw new Error(`Unknown duration "${value}"`);
  return ms;
};
const never = () => new Promise<never>(() => {});

export function virtualWorkflows(s: Harness, options: { stepMs?: number; cronMs?: number | null } = {}) {
  const { stepMs = 150, cronMs = 5 * 60_000 } = options;
  let now = 0, busy = 0, nextStart = -START_EVERY_MS;
  const timers: { at: number; fire: () => void }[] = [];
  const at = (ms: number, fire: () => void) => {
    const time = now + Math.max(0, ms);
    let low = 0, high = timers.length;
    while (low < high) { const mid = (low + high) >> 1; if (timers[mid]!.at <= time) low = mid + 1; else high = mid; }
    const timer = { at: time, fire };
    timers.splice(low, 0, timer);
    return () => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); };
  };
  /** Virtual time spent inside a step's callback (a page that takes 8 s). */
  const wait = async (ms: number) => { busy--; await new Promise<void>((done) => at(ms, done)); busy++; };

  const instances = new Map<string, Instance>();
  /** What the run cost, to compare designs: steps, events, and D1 statements and round trips. */
  const counts = { do: 0, sleep: 0, waitForEvent: 0, events: 0, statements: 0, trips: 0 };
  const hooks: {
    /** Decides each event's fate. */
    onEvent?: (id: string) => Delivery;
    /** Runs when a step's callback finished and its result is not stored yet, where a crash repeats the step. */
    onCommit?: (id: string, step: string) => void;
  } = {};

  const real = s.env.DB;
  const DB = {
    ...real,
    prepare: (sql: string) => (counts.statements++, counts.trips++, real.prepare(sql)),
    // A batch is one trip. A statement prepared once can be in it several times.
    batch: (list: D1PreparedStatement[]) => { const once = new Set(list).size; counts.trips -= once - 1; counts.statements += list.length - once; return real.batch(list); },
  };

  function stepOf(instance: Instance) {
    const run = instance.run;
    const alive = async () => { if (instance.run !== run || instance.status === "terminated") await never(); };
    const pause = async (ms: number) => { await new Promise<void>((done) => at(ms, done)); await alive(); };
    const replay = (key: string) => {
      const stored = instance.stored.get(key);
      if (stored && "error" in stored) throw stored.error;
      return stored;
    };
    return {
      do: async (name: string, a: unknown, b?: unknown) => {
        await alive();
        const key = `do:${name}`, done = replay(key);
        if (done) return structuredClone((done as { value: unknown }).value);
        const fn = (typeof a === "function" ? a : b) as (ctx: unknown) => Promise<unknown>;
        // Workflows' own default, for a step that sets none.
        const retries = (typeof a === "object" && (a as { retries?: { limit: number; delay: string | number; backoff?: string } }).retries) || { limit: 5, delay: "10 seconds", backoff: "exponential" };
        counts.do++;
        for (let attempt = (instance.attempts.get(key) ?? 0) + 1; ; attempt++) {
          let value: unknown;
          busy++;
          try {
            value = await fn({ step: { name, count: 1 }, attempt, config: {} });
          } catch (error) {
            busy--;
            await alive();
            if (attempt > retries.limit) {
              instance.stored.set(key, { error });
              throw error;
            }
            instance.attempts.set(key, attempt);
            await pause(durationMs(retries.delay) * (retries.backoff === "exponential" ? 2 ** (attempt - 1) : 1));
            continue;
          }
          busy--;
          await alive();
          hooks.onCommit?.(instance.id, name);
          await pause(stepMs);
          instance.stored.set(key, { value: structuredClone(value) });
          return value;
        }
      },
      sleep: async (name: string, duration: string | number) => {
        await alive();
        const key = `sleep:${name}`;
        if (replay(key)) return;
        if (!instance.deadlines.has(key)) { counts.sleep++; instance.deadlines.set(key, now + durationMs(duration)); }
        await pause(instance.deadlines.get(key)! - now);
        instance.stored.set(key, { value: undefined });
      },
      waitForEvent: async (name: string, { type, timeout = "24 hours" }: { type: string; timeout?: string | number }) => {
        await alive();
        const key = `wait:${name}`, done = replay(key);
        if (done) return (done as { value: unknown }).value;
        if (!instance.deadlines.has(key)) { counts.waitForEvent++; instance.deadlines.set(key, now + durationMs(timeout)); }
        const take = () => { const i = instance.events.findIndex((e) => e.type === type); return i < 0 ? undefined : instance.events.splice(i, 1)[0]; };
        let event = take();
        if (!event) {
          instance.status = "waiting";
          await new Promise<void>((wake) => {
            const cancel = at(instance.deadlines.get(key)! - now, wake);
            instance.waiter = { type, wake: () => { cancel(); wake(); } };
          });
          await alive();
          instance.waiter = undefined;
          instance.status = "running";
          event = take();
        }
        if (!event) {
          const error = Object.assign(new Error(`Execution timed out after ${durationMs(timeout)}ms`), { name: "WorkflowTimeoutError" });
          instance.stored.set(key, { error });
          throw error;
        }
        instance.stored.set(key, { value: event });
        return event;
      },
    };
  }

  function start(instance: Instance) {
    instance.status = "running";
    instance.waiter = undefined;
    const run = ++instance.run;
    const workflow = Object.assign(Object.create(LinkWorkflow.prototype), { env: s.env }) as LinkWorkflow;
    const end = (status: Status) => { if (instance.run === run && instance.status !== "terminated") instance.status = status; };
    void workflow.run({ payload: { id: instance.id } } as never, stepOf(instance) as never).then(() => end("complete"), () => end("errored"));
  }
  const found = (id: string) => {
    const instance = instances.get(id);
    if (!instance) throw new Error("instance.not_found");
    return instance;
  };
  const ended = (instance: Instance) => ["complete", "errored", "terminated"].includes(instance.status);

  const PROCESS_LINK = {
    create: async ({ id }: { id: string }) => {
      if (instances.has(id)) throw new Error("instance.already_exists");
      const instance: Instance = { id, stored: new Map(), deadlines: new Map(), attempts: new Map(), events: [], received: [], status: "running", run: 0 };
      instances.set(id, instance);
      // One after another, so a burst does not run in step: polls that all fall together would look worse than they are.
      nextStart = Math.max(now, nextStart + START_EVERY_MS);
      if (nextStart > now) at(nextStart - now, () => { if (instance.run === 0 && instance.status === "running") start(instance); });
      else start(instance);
    },
    get: async (id: string) => {
      const instance = found(id);
      return {
        id,
        status: async () => ({ status: instance.status }),
        terminate: async () => {
          if (ended(instance)) throw new Error("Cannot terminate instance since its on a finite state");
          instance.status = "terminated";
        },
        sendEvent: async (event: SentEvent) => {
          if (ended(instance)) throw new Error("Cannot send an event to an instance on a finite state");
          counts.events++;
          const delivery = hooks.onEvent?.(id) ?? "once";
          if (delivery === "refused") throw new Error("Network connection lost");
          for (let i = 0; i < { once: 1, twice: 2, late: 1, lost: 0 }[delivery]; i++) at(delivery === "late" ? LATE_MS : EVENT_MS, () => {
            instance.events.push(event);
            instance.received.push(event);
            if (instance.waiter?.type === event.type) instance.waiter.wake();
          });
        },
      };
    },
  };
  // The jobs queue: messages arrive in batches of 10 and a retried one comes back after its delay.
  const deliver = (bodies: { id: string }[]) => void at(QUEUE_MS, () => void dispatch({
    queue: "linklog-jobs",
    messages: bodies.map((body) => ({ body, ack() {}, retry: (o?: { delaySeconds?: number }) => void at((o?.delaySeconds ?? 0) * 1000, () => deliver([body])) })),
  } as never, s.env));
  const JOBS = { sendBatch: async (messages: { body: { id: string } }[]) => { for (let i = 0; i < messages.length; i += 10) deliver(messages.slice(i, i + 10).map((m) => m.body)); } };
  Object.assign(s.env as object, { DB, PROCESS_LINK, JOBS });

  const settle = async () => {
    // Everything but the clock is in memory, so a few turns settle it. A callback a test holds stays busy: move on.
    for (let i = 0; i < 50; i++) { await new Promise((r) => setImmediate(r)); if (!busy) return; }
  };
  if (cronMs) { const every = () => void at(cronMs, () => { every(); void runCron(s.env); }); every(); }

  /** Runs until `done` holds, or fails after `maxMs` of virtual time. */
  const until = async (done: () => boolean, maxMs = 3_600_000) => {
    const deadline = now + maxMs;
    for (await settle(); !done(); await settle()) {
      const next = timers[0]?.at ?? Infinity;
      if (next > deadline) throw new Error(`Not reached in ${maxMs / 1000} virtual seconds`);
      tick(next - now);
      now = next;
      while (timers[0] && timers[0].at <= now) timers.shift()!.fire();
    }
  };
  return {
    counts, hooks, instances, wait, until,
    now: () => now,
    /** Runs for this much virtual time. */
    advance: async (ms: number) => { let over = false; at(ms, () => { over = true; }); await until(() => over, ms + 1); },
    /** The engine loses the instance's memory and runs its code again over what it had stored. */
    restart: (id: string) => { const instance = found(id); if (!ended(instance)) { instance.events = [...instance.received]; start(instance); } },
    /** The instance ends without running any more of its code, like one that hit a platform limit. */
    kill: (id: string) => { const instance = found(id); instance.run++; instance.status = "errored"; },
  };
}
