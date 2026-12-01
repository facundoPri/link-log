import { BRIDGE_PORT, CONSENT_REQUIRED, parsePageRequest } from "@linklog/browser-protocol";
import { CONSENT_KEY, LINKLOG_ORIGINS } from "../config";
import { openConnectPage } from "./commands";
import type { Connection } from "./hub";
import { chromeKV } from "./kv";
import { answerRequest, statusReply } from "./replies";
import { isBridgeSender, isExtensionPage } from "./sender";
import { createServices } from "./services";
import { createStart } from "./start";

// The extension is the only authority on open tabs. Everything below survives
// service-worker suspension through chrome.storage.session; a browser restart or an
// extension reload/update starts a new browserSessionId with an empty cache.

const session = chromeKV(chrome.storage.session, chrome.storage.session.QUOTA_BYTES ?? 10 * 1024 * 1024);
const local = chromeKV(chrome.storage.local, 10 * 1024 * 1024);
const { registry, cache, groups, hub, refreshAccess, applyChanges, init } = createServices(session, local, () => syncGroups());

// Consent (FAC-305): until the user accepts on the Connect page, which stores CONSENT_KEY in
// storage.local, init() doesn't run, tab events do nothing and the bridge answers every request
// but openPermissions with CONSENT_REQUIRED. No tab is read, stored or sent before that.
let consented = false;
// A failed start is dropped and tried again on the next event or request (FAC-417).
const start = createStart(init);
let accept!: () => void;
const accepted = new Promise<void>((resolve) => (accept = resolve));
const grant = () => {
  if (consented) return;
  consented = true;
  accept();
  start.get().catch((error) => console.warn("Linklog: could not start", error));
};
const consentKnown = local.get<boolean>(CONSENT_KEY).then(
  (value) => void (value === true && grant()),
  (error) => console.warn("Linklog: could not read consent", error),
);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[CONSENT_KEY]?.newValue === true) grant();
});

/** Runs a task once the extension is started; before consent it is dropped. */
function run(task: () => Promise<unknown>) {
  void consentKnown
    .then(() => (consented ? start.get().then(task) : undefined))
    .catch((error) => console.warn("Linklog:", error));
}

/** Re-binds restored pinned groups (fresh session only) and refreshes their hints. */
function syncGroups() {
  run(async () => {
    const alive = await chrome.tabGroups.query({}).catch(() => [] as chrome.tabGroups.TabGroup[]);
    if (await groups.restoreBindings(alive)) hub.schedule();
    await groups.syncHints(alive);
  });
}

// Listeners are registered synchronously so Chrome can wake the worker for them.
chrome.tabs.onCreated.addListener((tab) =>
  run(async () => {
    if (tab.id !== undefined) {
      const change = await registry.observe(tab.id, tab.url);
      if (change) await applyChanges([change]);
    }
    hub.schedule();
  }),
);
chrome.tabs.onUpdated.addListener((tabId, info, tab) =>
  run(async () => {
    if (info.url !== undefined || info.status !== undefined) {
      const change = await registry.observe(tabId, tab.url);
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
    const change = await registry.remove(tabId);
    if (change) await applyChanges([change]);
    hub.schedule();
  }),
);
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) =>
  run(async () => {
    hub.forgetTab(removedTabId);
    const tab = await chrome.tabs.get(addedTabId).catch(() => null);
    await applyChanges(await registry.replace(addedTabId, removedTabId, tab?.url));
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
    await groups.remove(group.id);
    hub.schedule();
  }),
);
chrome.permissions.onAdded.addListener(() => run(async () => (await refreshAccess(), hub.schedule(0))));
chrome.permissions.onRemoved.addListener(() => run(async () => (await refreshAccess(), hub.schedule(0))));

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== BRIDGE_PORT || !isBridgeSender(port.sender ?? {}, chrome.runtime.id, LINKLOG_ORIGINS)) {
    port.disconnect();
    return;
  }
  const c: Connection = {
    id: crypto.randomUUID(),
    port,
    tabId: port.sender!.tab!.id!,
    windowId: null,
    scope: null,
    last: null,
  };
  hub.connections.set(c.id, c);
  // This tab is Linklog: drop it from every list right away, and remember its origin
  // (once consent is given, also for a page that connected before it).
  void accepted
    .then(() => start.get())
    .then(async () => {
      await hub.learnOrigin(port.sender?.tab?.url);
      hub.schedule(0);
    })
    .catch((error) => console.warn("Linklog:", error));
  port.onDisconnect.addListener(() => {
    hub.connections.delete(c.id);
    run(async () => hub.schedule());
  });
  port.onMessage.addListener((raw) => {
    if (raw && typeof raw === "object" && (raw as { heartbeat?: unknown }).heartbeat === true) return;
    const request = parsePageRequest(raw);
    if (!request) {
      const id = (raw as { id?: unknown })?.id;
      if (typeof id === "string") hub.send(c, { id, ok: false, error: "Invalid request." });
      return;
    }
    void consentKnown.then(async () => {
      if (consented) return answerRequest(request, c, start, hub);
      // Before consent the page can only open the Connect page; it learns nothing about tabs.
      if (request.command !== "openPermissions") return hub.send(c, { id: request.id, ok: false, error: CONSENT_REQUIRED });
      await openConnectPage(port.sender?.tab).catch(() => {});
      hub.send(c, { id: request.id, ok: true, result: {} });
    });
  });
});

// Popup and connect page status. Content scripts can't use this channel.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!isExtensionPage(sender, chrome.runtime.id, chrome.runtime.getURL(""))) return false;
  if (message?.type !== "status") return false;
  consentKnown
    .then(async () => {
      // Connect asks right after writing the key, possibly before onChanged reaches this worker.
      if (!consented && (await local.get<boolean>(CONSENT_KEY)) === true) grant();
      reply(await statusReply(consented ? start : null, hub, cache));
    })
    .catch(() => reply(null));
  return true;
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("connect.html") });
});
