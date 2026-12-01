import type { createServices } from "./services";

type Gate = { run(task: () => Promise<unknown>): void };
type Wiring = Pick<ReturnType<typeof createServices>, "registry" | "groups" | "hub" | "applyChanges" | "refreshAccess">;

/**
 * Chrome events that keep the tab registry and the groups current. Each one goes through
 * `gate.run`, which drops it while Linklog is closed (FAC-414). Registered synchronously, so
 * Chrome can wake the worker for them.
 */
export function listenForChanges(gate: Gate, services: Wiring) {
  const { run } = gate;
  const { hub, applyChanges, refreshAccess } = services;
  // `services.registry` and `.groups` are read when an event comes: stopping Linklog replaces them (FAC-361).

  /** Re-binds restored pinned groups (fresh session only) and refreshes their hints. */
  function syncGroups() {
    run(async () => {
      const alive = await chrome.tabGroups.query({}).catch(() => [] as chrome.tabGroups.TabGroup[]);
      if (await services.groups.restoreBindings(alive)) hub.schedule();
      await services.groups.syncHints(alive);
    });
  }

  chrome.tabs.onCreated.addListener((tab) =>
    run(async () => {
      if (tab.id !== undefined) {
        const change = await services.registry.observe(tab.id, tab.url);
        if (change) await applyChanges([change]);
      }
      hub.schedule();
    }),
  );
  chrome.tabs.onUpdated.addListener((tabId, info, tab) =>
    run(async () => {
      if (info.url !== undefined || info.status !== undefined) {
        const change = await services.registry.observe(tabId, tab.url);
        if (change) {
          await applyChanges([change]);
          hub.scheduleSettle();
        }
        if (info.status === "complete") hub.scheduleSettle();
      }
      hub.schedule();
    }),
  );
  chrome.tabs.onRemoved.addListener((tabId) =>
    run(async () => {
      hub.forgetTab(tabId);
      const change = await services.registry.remove(tabId);
      if (change) await applyChanges([change]);
      hub.schedule();
    }),
  );
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) =>
    run(async () => {
      hub.forgetTab(removedTabId);
      const tab = await chrome.tabs.get(addedTabId).catch(() => null);
      await applyChanges(await services.registry.replace(addedTabId, removedTabId, tab?.url));
      hub.schedule();
    }),
  );
  for (const event of [
    chrome.tabs.onMoved,
    chrome.tabs.onAttached,
    chrome.tabs.onDetached,
    chrome.tabs.onActivated,
    chrome.tabGroups.onMoved,
    chrome.windows.onRemoved,
  ] as chrome.events.Event<() => void>[])
    event.addListener(() => run(async () => hub.schedule()));
  for (const event of [chrome.tabGroups.onCreated, chrome.tabGroups.onUpdated] as chrome.events.Event<() => void>[])
    event.addListener(() => {
      run(async () => hub.schedule());
      syncGroups();
    });
  chrome.tabGroups.onRemoved.addListener((group) =>
    run(async () => {
      // Closing a Chrome group drops its local association; a pinned definition stays.
      await services.groups.remove(group.id);
      hub.schedule();
    }),
  );
  // hub.granted may be stale after a gap; every connection's reconcile refreshes it.
  chrome.permissions.onAdded.addListener(() => run(async () => (await refreshAccess(), hub.schedule(0))));
  chrome.permissions.onRemoved.addListener(() => run(async () => (await refreshAccess(), hub.schedule(0))));

  return { syncGroups };
}
