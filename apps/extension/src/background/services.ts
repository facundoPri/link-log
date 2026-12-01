import { LOCAL_BRIDGE_MATCHES } from "@linklog/browser-protocol";
import { CONTENT_ORIGINS, LINKLOG_ORIGINS } from "../config";
import { ResultCache } from "./cache";
import type { Services } from "./commands";
import { GroupMetaStore } from "./groups";
import { Hub } from "./hub";
import { Mutex, type KV } from "./kv";
import { LOAD_DEFAULTS, LoadQueue } from "./loader";
import { OpenLedger } from "./opens";
import { TabRegistry, type Change } from "./registry";

// Bridge content-script matches show up as granted origins; they are for the bridge
// only and never count as access to read a page.
const BRIDGE_PATTERNS = new Set([...LOCAL_BRIDGE_MATCHES, ...LINKLOG_ORIGINS.map((o) => `${o}/*`)]);

/**
 * Writes go through only while their stores are the live ones (FAC-361). After the user stops
 * Linklog, anything still holding the old stores (a task queued before, a Load run, a bridge
 * request) reads what it likes but writes nothing, so the storage the stop emptied stays empty.
 */
function fenced(kv: KV, open: () => boolean): KV {
  return {
    quota: kv.quota,
    get: (key) => kv.get(key),
    getMany: (keys) => kv.getMany(keys),
    keys: (prefix) => kv.keys(prefix),
    bytesInUse: () => kv.bytesInUse(),
    set: (items) => (open() ? kv.set(items) : Promise.resolve()),
    remove: (keys) => (open() ? kv.remove(keys) : Promise.resolve()),
  };
}

/**
 * The extension's stores and what it takes to start them. `init` can run more than once
 * (a failed start is retried, and the next one after a stop is a new start), so every step in
 * it is safe to repeat. `reset` throws the stores away for fresh ones: the registry, cache,
 * groups and Load queue keep state in memory that a cleared storage doesn't clear, and a
 * stopped Load queue stays stopped.
 */
export function createServices(session: KV, local: KV, onGroupsChange: () => void) {
  let epoch = 0;

  function build(existing?: Hub) {
    const mine = ++epoch;
    // Dormant until its start begins: nothing may write between a stop and the next start.
    let started = false;
    const open = () => epoch === mine && started;
    const kvSession = fenced(session, open);
    const kvLocal = fenced(local, open);
    const mutex = new Mutex();
    const registry = new TabRegistry(kvSession);
    const cache = new ResultCache(kvSession, mutex);
    const groups = new GroupMetaStore(kvSession, mutex, kvLocal);
    const hub = existing ?? new Hub(kvSession, registry, groups);
    if (existing) hub.reset(kvSession, registry, groups);
    const opens = new OpenLedger(kvSession);
    const loader = new LoadQueue(kvSession, mutex, registry, cache, hub, LOAD_DEFAULTS, kvLocal);
    hub.cache = cache;
    hub.loader = loader;

    async function refreshAccess() {
      hub.grants = ((await chrome.permissions.getAll()).origins ?? []).filter((o) => !BRIDGE_PATTERNS.has(o));
      const granted = await chrome.permissions.contains({ origins: CONTENT_ORIGINS });
      if (granted !== hub.granted) {
        hub.granted = granted;
        hub.broadcast({ event: "access-changed", contentAccess: granted });
      }
    }

    async function applyChanges(changes: Change[]) {
      for (const change of changes) {
        if (change.kind === "removed") await cache.dropTab(change.instance.tabInstanceId);
        if (change.kind === "navigated")
          await cache.dropStaleRevisions(change.instance.tabInstanceId, change.instance.documentRevision);
      }
      if (changes.some((c) => c.kind !== "created")) hub.broadcast({ event: "results-changed", windowId: -1 });
      // A tab found or changed counts as loading for SETTLE_MS: look again when that has passed, or a page
      // that asked right after a start is never told the tab became readable (previews and lenses wait).
      if (changes.some((c) => c.kind === "created" || c.kind === "navigated")) hub.scheduleSettle();
    }

    /**
     * Brings the registry and the groups in line with Chrome: what changed while the worker slept
     * or while no Linklog page was open (events are ignored then). Runs at every start and every
     * Linklog (re)connection.
     */
    async function reconcile() {
      await refreshAccess();
      await applyChanges(await registry.reconcile(await chrome.tabs.query({})));
      const alive = await chrome.tabGroups.query({}).catch(() => []);
      await groups.prune(new Set(alive.map((g) => g.id)));
      await groups.restoreBindings(alive);
      await groups.syncHints(alive);
    }

    async function init(): Promise<Services> {
      started = true;
      // Session data is for trusted extension contexts only, never content scripts.
      await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});
      let installationId = await kvLocal.get<string>("installationId");
      if (!installationId) {
        installationId = crypto.randomUUID();
        await kvLocal.set({ installationId });
      }
      // The id is stored last: it is what tells a later run the session isn't new, so a start
      // that fails part way must not leave it behind or the retry would skip the restore below.
      let browserSessionId = await kvSession.get<string>("browserSessionId");
      const fresh = !browserSessionId;
      browserSessionId ??= crypto.randomUUID();
      await Promise.all([registry.load(), groups.load(), hub.load()]);
      // Chrome restart or extension reload: re-bind pinned groups Chrome kept or restored.
      if (fresh) await groups.beginRestore();
      await reconcile();
      groups.onChange = onGroupsChange;
      // A run the previous worker left continues, including the tabs it had woken.
      await loader.resume();
      if (fresh) await kvSession.set({ browserSessionId });
      return { registry, cache, groups, hub, opens, loader, ids: { installationId, browserSessionId } };
    }

    return { registry, cache, groups, hub, opens, loader, refreshAccess, applyChanges, reconcile, init };
  }

  let current = build();
  const hub = current.hub;

  // Listeners and the start are wired once, so they reach the stores through here.
  return {
    hub,
    get registry() {
      return current.registry;
    },
    get cache() {
      return current.cache;
    },
    get groups() {
      return current.groups;
    },
    get opens() {
      return current.opens;
    },
    get loader() {
      return current.loader;
    },
    refreshAccess: () => current.refreshAccess(),
    applyChanges: (changes: Change[]) => current.applyChanges(changes),
    reconcile: () => current.reconcile(),
    init: () => current.init(),
    /** The user stopped Linklog reading tabs (FAC-361): fresh stores, the old ones stop writing. */
    reset() {
      current.loader.stop();
      current = build(hub);
    },
  };
}
