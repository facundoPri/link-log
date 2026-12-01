import type { Connection, Hub } from "./hub";
import { Mutex } from "./kv";

type Start = { get(): Promise<unknown>; state(): "idle" | "starting" | "done" | "failed" };

/**
 * When the extension may read tabs (FAC-414). It reads only while the user has accepted on the
 * Connect page and a Linklog page is open, meaning a bridge connection exists. At any other
 * time, tab, group and permission events are dropped: nothing is stored and no tab is read.
 * What was read stays in storage.session until Chrome closes, so reopening Linklog reuses it.
 *
 * Every (re)connection reconciles with Chrome, which covers what the dropped events missed.
 * Event tasks and that reconcile run one at a time, so a reconcile never reads the tab list
 * between an event's change and its own.
 *
 * A Load content run is not an event task: it polls tabs and keeps going when the last page
 * closes (owner, 2026-12-01).
 */
export function createLifecycle({
  hub,
  start,
  reconcile,
  consentKnown,
}: {
  hub: Pick<Hub, "connections" | "learnOrigin" | "schedule">;
  start: Start;
  reconcile: () => Promise<void>;
  /** Settles once the stored consent has been read. */
  consentKnown: Promise<unknown>;
}) {
  let consented = false;
  const mutex = new Mutex();
  const activated = new WeakSet<Connection>();
  let queuedReconcile: Promise<void> | null = null;
  const active = () => consented && hub.connections.size > 0;
  const warn = (error: unknown) => console.warn("Linklog:", error);

  /**
   * Runs a task once the extension is started, if Linklog is open before the start and
   * still open after it. Otherwise it is dropped.
   */
  function run(task: () => Promise<unknown>) {
    void consentKnown
      .then(() =>
        mutex.run(async () => {
          if (!active()) return;
          await start.get();
          if (active()) await task();
        }),
      )
      .catch(warn);
  }

  /** One reconcile running and at most one waiting; a caller joins the waiting one. */
  function reconcileSoon() {
    return (queuedReconcile ??= mutex.run(async () => {
      queuedReconcile = null;
      if (active()) await reconcile();
    }));
  }

  /** A page is connected and the user has accepted: start, catch up with Chrome, tell the page. */
  async function activate(c: Connection) {
    if (!consented || activated.has(c) || !hub.connections.has(c.id)) return;
    activated.add(c);
    // A first start reads the tabs itself; any other connection reconciles after it.
    const state = start.state();
    try {
      await start.get();
      if (state === "done" || state === "starting") await reconcileSoon();
    } catch (error) {
      activated.delete(c);
      throw error;
    }
    // Pages that connected before Accept are learned here too, once the start is done.
    if (!hub.connections.has(c.id)) return;
    await hub.learnOrigin(c.port.sender?.tab?.url);
    hub.schedule(0);
  }

  return {
    consented: () => consented,
    active,
    /** The user accepted. Pages already connected start the extension now; with none open, nothing is read. */
    grant(): Promise<unknown> {
      if (consented) return Promise.resolve();
      consented = true;
      return Promise.all(
        [...hub.connections.values()].map((c) =>
          activate(c).catch((error) => console.warn("Linklog: could not start", error)),
        ),
      );
    },
    /** A Linklog page connected its bridge. Rejects when the extension could not start. */
    async connect(c: Connection) {
      hub.connections.set(c.id, c);
      await consentKnown;
      await activate(c);
    },
    disconnect(c: Connection) {
      hub.connections.delete(c.id);
      run(async () => hub.schedule());
    },
    run,
    /** Resolves once the tasks queued so far have finished. */
    idle() {
      return consentKnown.then(() => mutex.run(async () => {}));
    },
  };
}
