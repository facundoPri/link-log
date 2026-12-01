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
 * The extension's stores and what it takes to start them. `init` can run more than once
 * (a failed start is retried), so every step in it is safe to repeat.
 */
export function createServices(session: KV, local: KV, onGroupsChange: () => void) {
  const mutex = new Mutex();
  const registry = new TabRegistry(session);
  const cache = new ResultCache(session, mutex);
  const groups = new GroupMetaStore(session, mutex, local);
  const hub = new Hub(session, registry, groups);
  const opens = new OpenLedger(session);
  const loader = new LoadQueue(session, mutex, registry, cache, hub, LOAD_DEFAULTS, local);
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
    // Session data is for trusted extension contexts only, never content scripts.
    await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});
    let installationId = await local.get<string>("installationId");
    if (!installationId) {
      installationId = crypto.randomUUID();
      await local.set({ installationId });
    }
    // The id is stored last: it is what tells a later run the session isn't new, so a start
    // that fails part way must not leave it behind or the retry would skip the restore below.
    let browserSessionId = await session.get<string>("browserSessionId");
    const fresh = !browserSessionId;
    browserSessionId ??= crypto.randomUUID();
    await Promise.all([registry.load(), groups.load(), hub.load()]);
    // Chrome restart or extension reload: re-bind pinned groups Chrome kept or restored.
    if (fresh) await groups.beginRestore();
    await reconcile();
    groups.onChange = onGroupsChange;
    // A run the previous worker left continues, including the tabs it had woken.
    await loader.resume();
    if (fresh) await session.set({ browserSessionId });
    return { registry, cache, groups, hub, opens, loader, ids: { installationId, browserSessionId } };
  }

  return { registry, cache, groups, hub, opens, loader, refreshAccess, applyChanges, reconcile, init };
}
