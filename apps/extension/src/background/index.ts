import { BRIDGE_PORT, parsePageRequest } from "@linklog/browser-protocol";
import { CONSENT_KEY, LINKLOG_ORIGINS } from "../config";
import { listenForChanges } from "./events";
import type { Connection } from "./hub";
import { chromeKV } from "./kv";
import { createLifecycle } from "./lifecycle";
import { answerBridge, statusReply } from "./replies";
import { isBridgeSender, isExtensionPage } from "./sender";
import { createServices } from "./services";
import { createStart } from "./start";

// The extension is the only authority on open tabs. Everything below survives
// service-worker suspension through chrome.storage.session; a browser restart or an
// extension reload/update starts a new browserSessionId with an empty cache.

const session = chromeKV(chrome.storage.session, chrome.storage.session.QUOTA_BYTES ?? 10 * 1024 * 1024);
const local = chromeKV(chrome.storage.local, 10 * 1024 * 1024);
const services = createServices(session, local, () => changes.syncGroups());
const { hub } = services;

// Consent (FAC-305): until the user accepts on the Connect page, which stores CONSENT_KEY in
// storage.local, nothing starts, tab events do nothing and the bridge answers every request
// but openPermissions with CONSENT_REQUIRED. No tab is read, stored or sent before that.
// Reading also needs a Linklog page to be open (FAC-414), see lifecycle.ts.
// A failed start is dropped and tried again on the next connection or request (FAC-417).
const start = createStart(services.init);
const consentKnown = local.get<boolean>(CONSENT_KEY).then(
  (value) => void (value === true && lifecycle.grant()),
  (error) => console.warn("Linklog: could not read consent", error),
);
const lifecycle = createLifecycle({
  hub,
  start,
  reconcile: services.reconcile,
  consentKnown,
  // "Stop reading tabs" (FAC-361) is done in place, not with runtime.reload(), which left the extension disabled.
  stop: () => (start.reset(), services.reset()),
  wipe: async () => void (await Promise.all([chrome.storage.session.clear(), chrome.storage.local.clear()])),
});
chrome.storage.onChanged.addListener((changed, area) => {
  if (area !== "local" || changed[CONSENT_KEY]?.newValue !== true) return;
  // Read the key again: a change that reaches this worker after the user stopped must not grant.
  void local.get<boolean>(CONSENT_KEY).then((value) => value === true && lifecycle.grant());
});

// Listeners are registered synchronously so Chrome can wake the worker for them.
const changes = listenForChanges(lifecycle, services);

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
  // This tab is Linklog: drop it from every list right away. Once the user has accepted, the
  // extension starts, catches up with Chrome and remembers this origin (also for a page that
  // connected before Accept).
  lifecycle.connect(c).catch((error) => console.warn("Linklog: could not start", error));
  port.onDisconnect.addListener(() => lifecycle.disconnect(c));
  port.onMessage.addListener((raw) => {
    if (raw && typeof raw === "object" && (raw as { heartbeat?: unknown }).heartbeat === true) return;
    const request = parsePageRequest(raw);
    if (!request) {
      const id = (raw as { id?: unknown })?.id;
      if (typeof id === "string") hub.send(c, { id, ok: false, error: "Invalid request." });
      return;
    }
    void consentKnown.then(() => answerBridge(request, c, lifecycle.consented(), start, hub));
  });
});

// Popup and connect page messages. Content scripts can't use this channel.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!isExtensionPage(sender, chrome.runtime.id, chrome.runtime.getURL(""))) return false;
  if (message?.type === "withdraw") {
    // "Stop reading tabs" on the Connect page: the reply comes once storage is empty.
    consentKnown
      .then(() => lifecycle.withdraw())
      .then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  if (message?.type !== "status") return false;
  consentKnown
    .then(async () => {
      // Connect asks right after writing the key, possibly before onChanged reaches this worker.
      if (!lifecycle.consented() && (await local.get<boolean>(CONSENT_KEY)) === true) lifecycle.grant();
      reply(await statusReply(lifecycle.consented(), start, hub, services.cache));
    })
    .catch(() => reply(null));
  return true;
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("connect.html") });
});
