import { expect, mock, spyOn, test } from "bun:test";
import { CONSENT_REQUIRED } from "@linklog/browser-protocol";
import { fakeChrome } from "./fake-chrome";
import { listenForChanges } from "../src/background/events";
import type { Connection } from "../src/background/hub";
import { createLifecycle } from "../src/background/lifecycle";
import { memoryKV } from "../src/background/kv";
import { answerBridge, statusReply } from "../src/background/replies";
import { createServices } from "../src/background/services";
import { createStart } from "../src/background/start";

type Emitter = { addListener(fn: (...args: unknown[]) => void): void; fire(...args: unknown[]): void };
function emitter(): Emitter {
  const fns = new Set<(...args: unknown[]) => void>();
  return { addListener: (fn) => void fns.add(fn), fire: (...args) => fns.forEach((fn) => fn(...args)) };
}

const NAMES = ["onCreated", "onUpdated", "onRemoved", "onReplaced", "onMoved", "onAttached", "onDetached", "onActivated"];
const GROUP_NAMES = ["onMoved", "onCreated", "onUpdated", "onRemoved"];
const LINKLOG = "http://localhost:4321/";

/** One service-worker lifetime: Linklog's wiring over fake Chrome and in-memory storage. */
function boot({ consent = true, session = memoryKV(), local = memoryKV() } = {}) {
  const fake = fakeChrome();
  const events = {
    tabs: Object.fromEntries(NAMES.map((n) => [n, emitter()])),
    groups: Object.fromEntries(GROUP_NAMES.map((n) => [n, emitter()])),
    windows: { onRemoved: emitter() },
    permissions: { onAdded: emitter(), onRemoved: emitter() },
  };
  Object.assign(chrome.tabs, events.tabs);
  Object.assign(chrome.tabGroups, events.groups);
  Object.assign(chrome, {
    windows: events.windows,
    storage: { session: { setAccessLevel: async () => {} } },
    permissions: { ...events.permissions, getAll: async () => ({ origins: [] }), contains: async () => false, remove: mock(async () => true) },
  });
  fake.addTab(99, LINKLOG, 1, { active: true });
  const sessionSet = spyOn(session, "set");
  const localSet = spyOn(local, "set");
  const services = createServices(session, local, () => changes.syncGroups());
  const init = mock(services.init);
  const start = createStart(init, { now: () => 0, minGapMs: 0 });
  const lifecycle = createLifecycle({
    hub: services.hub,
    start,
    reconcile: services.reconcile,
    consentKnown: Promise.resolve(),
    stop: () => (start.reset(), services.reset()),
    wipe: async () => (session.data.clear(), local.data.clear()),
  });
  const changes = listenForChanges(lifecycle, services);
  if (consent) void lifecycle.grant();
  const query = spyOn(chrome.tabs, "query");
  const groupQuery = spyOn(chrome.tabGroups, "query");
  let n = 0;
  const open = (tabId = 99): Connection & { close(): void } => {
    const c = {
      id: `c${++n}`,
      port: { postMessage() {}, sender: { tab: { id: tabId, url: LINKLOG } } },
      tabId,
      windowId: null,
      scope: null,
      last: null,
    } as unknown as Connection;
    return Object.assign(c, { close: () => lifecycle.disconnect(c) });
  };
  return {
    fake, events, services, init, start, lifecycle, session, local, query, groupQuery,
    open,
    writes: () => sessionSet.mock.calls.length + localSet.mock.calls.length,
    reads: () => query.mock.calls.length + groupQuery.mock.calls.length,
    /** Everything the events started has finished. */
    idle: () => lifecycle.idle(),
  };
}

function fireEverything(t: ReturnType<typeof boot>) {
  t.events.tabs.onCreated!.fire({ id: 50, url: "https://new.dev/" });
  t.events.tabs.onUpdated!.fire(1, { url: "https://a.dev/next", status: "complete" }, { url: "https://a.dev/next" });
  t.events.tabs.onRemoved!.fire(2);
  t.events.tabs.onReplaced!.fire(3, 1);
  for (const name of ["onMoved", "onAttached", "onDetached", "onActivated"]) t.events.tabs[name]!.fire();
  for (const name of GROUP_NAMES) t.events.groups[name]!.fire({ id: 7 });
  t.events.windows.onRemoved.fire();
  t.events.permissions.onAdded.fire();
  t.events.permissions.onRemoved.fire();
}

test("with Linklog closed, no tab, group or permission event stores or reads anything", async () => {
  const t = boot();
  t.fake.addTab(1, "https://a.dev/");
  t.fake.addTab(2, "https://b.dev/");
  const before = t.writes();
  fireEverything(t);
  await t.idle();
  expect(t.writes()).toBe(before);
  expect(t.reads()).toBe(0);
  expect(t.init).not.toHaveBeenCalled();
});

test("without consent, a Linklog page connecting reads nothing", async () => {
  const t = boot({ consent: false });
  t.fake.addTab(1, "https://a.dev/");
  await t.lifecycle.connect(t.open());
  fireEverything(t);
  await t.idle();
  expect(t.init).not.toHaveBeenCalled();
  expect(t.reads()).toBe(0);
});

test("the first Linklog page starts the extension once, with one tab read", async () => {
  const t = boot();
  t.fake.addTab(1, "https://a.dev/");
  await t.lifecycle.connect(t.open());
  expect(t.init).toHaveBeenCalledTimes(1);
  expect(t.query).toHaveBeenCalledTimes(1);
  expect(t.services.registry.get(1)).toBeDefined();
});

test("tabs changed while Linklog was closed are listed when it opens again, without a reload", async () => {
  const t = boot();
  t.fake.addTab(1, "https://a.dev/");
  t.fake.addTab(2, "https://b.dev/");
  const first = t.open();
  await t.lifecycle.connect(first);
  const kept = t.services.registry.get(2)!;
  first.close();
  await t.idle();

  // Closed: a tab opens, one closes, one navigates.
  t.fake.addTab(3, "https://c.dev/");
  t.events.tabs.onCreated!.fire({ id: 3, url: "https://c.dev/" });
  t.fake.tabs.delete(1);
  t.events.tabs.onRemoved!.fire(1);
  t.fake.tabs.get(2)!.url = "https://b.dev/other";
  t.events.tabs.onUpdated!.fire(2, { url: "https://b.dev/other" }, { url: "https://b.dev/other" });
  await t.idle();
  expect(t.services.registry.get(3)).toBeUndefined();
  expect(t.services.registry.get(1)).toBeDefined();
  expect(t.services.registry.get(2)!.documentRevision).toBe(kept.documentRevision);

  await t.lifecycle.connect(t.open());
  expect(t.init).toHaveBeenCalledTimes(1);
  expect(t.services.registry.get(3)).toBeDefined();
  expect(t.services.registry.get(1)).toBeUndefined();
  expect(t.services.registry.get(2)!.tabInstanceId).toBe(kept.tabInstanceId);
  expect(t.services.registry.get(2)!.documentRevision).toBe(kept.documentRevision + 1);
});

test("while a Linklog page is open, tab events are applied", async () => {
  const t = boot();
  await t.lifecycle.connect(t.open());
  t.fake.addTab(5, "https://e.dev/");
  t.events.tabs.onCreated!.fire({ id: 5, url: "https://e.dev/" });
  await t.idle();
  expect(t.services.registry.get(5)).toBeDefined();
});

test("a task that waited for the start is dropped if Linklog closed meanwhile", async () => {
  const t = boot({ consent: false });
  const gate = Promise.withResolvers<void>();
  const start = createStart(async () => (await gate.promise, t.services.init()), { now: () => 0 });
  const lifecycle = createLifecycle({
    hub: t.services.hub,
    start,
    reconcile: t.services.reconcile,
    consentKnown: Promise.resolve(),
    stop: () => {},
    wipe: async () => {},
  });
  const page = t.open();
  void lifecycle.grant();
  void lifecycle.connect(page);
  const ran = mock(async () => {});
  lifecycle.run(ran);
  lifecycle.disconnect(page);
  gate.resolve();
  await lifecycle.idle();
  expect(ran).not.toHaveBeenCalled();
});

test("pages that connected before Accept are started and remembered when it comes", async () => {
  const t = boot({ consent: false });
  const learn = spyOn(t.services.hub, "learnOrigin");
  const a = t.open(98);
  const b = t.open(99);
  await t.lifecycle.connect(a);
  await t.lifecycle.connect(b);
  expect(t.init).not.toHaveBeenCalled();
  await t.lifecycle.grant();
  expect(t.init).toHaveBeenCalledTimes(1);
  expect(learn).toHaveBeenCalledTimes(2);
});

test("Accept with no Linklog page open starts nothing", async () => {
  const t = boot({ consent: false });
  await t.lifecycle.grant();
  expect(t.init).not.toHaveBeenCalled();
  expect(t.reads()).toBe(0);
});

test("pages reconnecting together share their tab reads", async () => {
  const t = boot();
  await t.lifecycle.connect(t.open());
  t.query.mockClear();
  await Promise.all([1, 2, 3, 4].map(() => t.lifecycle.connect(t.open())));
  expect(t.query.mock.calls.length).toBeGreaterThanOrEqual(1);
  expect(t.query.mock.calls.length).toBeLessThanOrEqual(2);
});

test("a failed start is retried by the next Linklog page", async () => {
  const t = boot();
  t.query.mockImplementationOnce(() => Promise.reject(new Error("boom")));
  await expect(t.lifecycle.connect(t.open())).rejects.toThrow("boom");
  await t.lifecycle.connect(t.open());
  expect(t.init).toHaveBeenCalledTimes(2);
  expect(t.services.registry.get(99)).toBeDefined();
});

test("status with consent and no Linklog page reads no tab", async () => {
  const t = boot();
  const status = await statusReply(true, t.start, t.services.hub, t.services.cache);
  expect(status).toMatchObject({ consent: true, connectedPages: 0 });
  expect(t.reads()).toBe(0);
  expect(t.init).not.toHaveBeenCalled();
});

test("a Load run continues after the last Linklog page closes", async () => {
  const t = boot();
  t.fake.addSleeping(1, "https://a.dev/", "unloaded");
  const page = t.open();
  await t.lifecycle.connect(page);
  const tab = t.services.registry.get(1)!;
  await t.services.loader.add([{ tabInstanceId: tab.tabInstanceId, windowId: 1, documentRevision: 0, url: "https://a.dev/", reason: "unloaded" }]);
  page.close();
  await t.idle();
  const start = Date.now();
  while (t.services.loader.runView(1)?.status !== "done" && Date.now() - start < 4000) await Bun.sleep(10);
  expect(t.services.loader.runView(1)).toMatchObject({ status: "done", done: 1 });
}, 6000);

test("a restored pinned group is re-bound even when Linklog first connects long after the browser started", async () => {
  const local = memoryKV();
  // Last session: group 7 was pinned and its hint saved.
  const before = boot({ local });
  before.fake.groups.set(7, { id: 7, windowId: 1, title: "Research", color: "blue", collapsed: false } as chrome.tabGroups.TabGroup);
  await before.lifecycle.connect(before.open());
  await before.services.groups.set(7, { pinnedId: "p1", description: "Papers" }, "local:lib");
  await before.idle();

  // Chrome restarted: empty session storage; the first Linklog page opens ten minutes later.
  const now = spyOn(Date, "now");
  const started = 1_000_000;
  now.mockReturnValue(started);
  const t = boot({ local });
  t.fake.groups.set(31, { id: 31, windowId: 1, title: "Research", color: "blue", collapsed: false } as chrome.tabGroups.TabGroup);
  now.mockReturnValue(started + 10 * 60_000);
  await t.lifecycle.connect(t.open());
  expect(t.services.groups.view(31, "local:lib").pinnedId).toBe("p1");
  now.mockRestore();
});

// Stop reading tabs (FAC-361): withdrawing consent returns the extension to a fresh install.

/** Linklog open with two tabs read, consent and a pinned group hint stored. */
async function accepted(t: ReturnType<typeof boot>) {
  await t.local.set({ consent: true });
  t.fake.addTab(1, "https://a.dev/");
  t.fake.addTab(2, "https://b.dev/");
  t.fake.groups.set(7, { id: 7, windowId: 1, title: "Research", color: "blue", collapsed: false } as chrome.tabGroups.TabGroup);
  const page = t.open();
  await t.lifecycle.connect(page);
  await t.services.groups.set(7, { pinnedId: "p1", description: "Papers" }, "local:lib");
  await t.idle();
  return page;
}

test("Stop empties session and local storage, like before consent", async () => {
  const t = boot();
  await accepted(t);
  expect([...(t.session as ReturnType<typeof memoryKV>).data.keys()].length).toBeGreaterThan(0);
  expect(await t.local.keys("")).toEqual(expect.arrayContaining(["consent", "installationId", "pinnedHints"]));
  await t.lifecycle.withdraw();
  expect(await t.session.keys("")).toEqual([]);
  expect(await t.local.keys("")).toEqual([]);
  expect(t.lifecycle.consented()).toBe(false);
});

test("after Stop every bridge request but openPermissions answers CONSENT_REQUIRED", async () => {
  const t = boot();
  const page = await accepted(t);
  await t.lifecycle.withdraw();
  const sent: unknown[] = [];
  page.port.postMessage = (m: unknown) => void sent.push(m);
  const ask = (command: string) =>
    answerBridge({ id: command, command, args: {} } as never, page, t.lifecycle.consented(), t.start, t.services.hub);
  for (const command of ["hello", "snapshot", "loadContent"]) await ask(command);
  expect(sent).toEqual(["hello", "snapshot", "loadContent"].map((id) => ({ id, ok: false, error: CONSENT_REQUIRED })));
  sent.length = 0;
  await ask("openPermissions");
  expect(sent).toEqual([{ id: "openPermissions", ok: true, result: {} }]);
  expect(t.init).toHaveBeenCalledTimes(1);
});

test("Stop disconnects every bridge port", async () => {
  const t = boot();
  const page = await accepted(t);
  const other = t.open(98);
  await t.lifecycle.connect(other);
  const disconnect = mock(() => {});
  const otherDisconnect = mock(() => {});
  (page.port as { disconnect?: () => void }).disconnect = disconnect;
  (other.port as { disconnect?: () => void }).disconnect = otherDisconnect;
  await t.lifecycle.withdraw();
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(otherDisconnect).toHaveBeenCalledTimes(1);
  expect(t.services.hub.connections.size).toBe(0);
});

test("a task queued before Stop never runs, not even after Accept again", async () => {
  const t = boot();
  await accepted(t);
  const gate = Promise.withResolvers<void>();
  const queued = mock(async () => void (await t.session.set({ queued: true })));
  t.lifecycle.run(async () => void (await gate.promise));
  t.lifecycle.run(queued);
  await Bun.sleep(5);
  await t.lifecycle.withdraw();
  void t.lifecycle.grant();
  await t.lifecycle.connect(t.open());
  gate.resolve();
  await t.idle();
  expect(queued).not.toHaveBeenCalled();
  expect(await t.session.keys("queued")).toEqual([]);
});

test("a task already running when Stop comes writes nothing afterwards", async () => {
  const t = boot();
  await accepted(t);
  const gate = Promise.withResolvers<void>();
  t.lifecycle.run(async () => {
    await gate.promise;
    await t.services.registry.observe(50, "https://late.dev/");
    await t.services.groups.set(7, { pinnedId: "late", description: "" }, "local:lib");
    await t.services.hub.learnOrigin("https://late.dev/");
    t.services.hub.nextRevision();
  });
  await Bun.sleep(5);
  await t.lifecycle.withdraw();
  gate.resolve();
  await t.idle();
  expect(await t.session.keys("")).toEqual([]);
  expect(await t.local.keys("")).toEqual([]);
});

test("a write by a service built before Stop is dropped, even after the next start", async () => {
  const t = boot();
  await accepted(t);
  const old = t.services.registry;
  await t.lifecycle.withdraw();
  await old.observe(60, "https://stale.dev/");
  expect(await t.session.keys("")).toEqual([]);
  void t.lifecycle.grant();
  await t.lifecycle.connect(t.open());
  await old.observe(61, "https://stale2.dev/");
  expect(t.services.registry.get(61)).toBeUndefined();
  expect(JSON.stringify([...(t.session as ReturnType<typeof memoryKV>).data])).not.toContain("stale");
});

test("a Load run in flight stops saving and writing when Stop comes", async () => {
  const t = boot();
  t.fake.loadMs = 60;
  t.fake.addSleeping(3, "https://c.dev/", "unloaded");
  t.fake.addSleeping(4, "https://d.dev/", "unloaded");
  await t.lifecycle.connect(t.open());
  const tab = t.services.registry.get(3)!;
  const run = t.services.loader;
  await run.add([{ tabInstanceId: tab.tabInstanceId, windowId: 1, documentRevision: 0, url: "https://c.dev/", reason: "unloaded" }]);
  await Bun.sleep(10);
  await t.lifecycle.withdraw();
  await Bun.sleep(300);
  expect(await t.session.keys("")).toEqual([]);
  expect(t.services.loader.runView(1)).toBeNull();
  // Stop does not put woken tabs back; the tab Load woke stays awake.
  expect(t.fake.count("reload", 3)).toBe(1);
  expect(t.fake.count("discard", 3)).toBe(0);
});

test("Accept after Stop starts again, with a new browser session and nothing from before", async () => {
  const t = boot();
  await accepted(t);
  const before = (await t.start.get()) as { ids: { browserSessionId: string; installationId: string } };
  await t.lifecycle.withdraw();
  expect(t.start.state()).toBe("idle");
  t.fake.addTab(5, "https://e.dev/");
  void t.lifecycle.grant();
  await t.lifecycle.connect(t.open());
  expect(t.init).toHaveBeenCalledTimes(2);
  const after = (await t.start.get()) as { ids: { browserSessionId: string; installationId: string } };
  expect(after.ids.browserSessionId).not.toBe(before.ids.browserSessionId);
  expect(after.ids.installationId).not.toBe(before.ids.installationId);
  expect(t.services.registry.get(5)).toBeDefined();
  expect(t.services.groups.view(7, "local:lib").pinnedId).toBeNull();
});

test("Stop leaves content access alone and forgets the origins Linklog was seen on", async () => {
  const t = boot();
  await accepted(t);
  await t.services.hub.learnOrigin("https://elsewhere.dev/page");
  expect(t.services.hub.isLinklog({ url: "https://elsewhere.dev/x" })).toBe(true);
  await t.lifecycle.withdraw();
  expect(chrome.permissions.remove).not.toHaveBeenCalled();
  expect(t.services.hub.isLinklog({ url: "https://elsewhere.dev/x" })).toBe(false);
});

test("Stop twice, or with nothing started, is harmless", async () => {
  const t = boot({ consent: false });
  await t.lifecycle.withdraw();
  await t.lifecycle.withdraw();
  expect(t.init).not.toHaveBeenCalled();
});

// Accept with content access already granted (FAC-361 QA): the tabs a start has just found are
// "loading" for the settle window, and nothing happens at its end unless the extension re-checks.

/** A Linklog page that said hello for a library and keeps every message the extension pushes. */
function listening(t: ReturnType<typeof boot>) {
  const page = t.open();
  const events: { event: string; patch?: { tabs?: { upsert?: { tabId: number; content: string }[] } }; snapshot?: { tabs: { tabId: number; content: string }[] } }[] = [];
  const replies: Record<string, { result?: { tabs: { tabId: number; content: string }[] } }> = {};
  page.port.postMessage = ((m: { id?: string; event?: { event: string } }) => {
    if (m.event) events.push(m.event as never);
    else if (m.id) replies[m.id] = m as never;
  }) as never;
  const ask = async (command: string, args: object = {}) => {
    await answerBridge({ id: command, command, args } as never, page, t.lifecycle.consented(), t.start, t.services.hub);
    return replies[command];
  };
  return { page, events, ask };
}

/** Hello, a first snapshot, then waits for the extension to push by itself; resolves with what it pushed. */
async function afterSettle(t: ReturnType<typeof boot>, listener: ReturnType<typeof listening>) {
  await listener.ask("hello", { libraryScope: "local:lib" });
  const first = (await listener.ask("snapshot"))!.result!.tabs;
  expect(first.map((x) => x.content)).toEqual(["loading"]);
  listener.events.length = 0;
  const waited = Date.now();
  while (!listener.events.length && Date.now() - waited < 2500) await Bun.sleep(20);
  return JSON.stringify(listener.events);
}

const grantedContent = () =>
  Object.assign(chrome.permissions, { getAll: async () => ({ origins: ["http://*/*", "https://*/*"] }), contains: async () => true });

test("Accept with content access granted: tabs listed as loading are re-checked once they settle, with no other event", async () => {
  const t = boot({ consent: false });
  grantedContent();
  t.fake.addTab(1, "https://a.dev/");
  const listener = listening(t);
  await t.lifecycle.connect(listener.page);
  await t.lifecycle.grant();
  expect(await afterSettle(t, listener)).toContain('"content":"available"');
});

test("Stop, then Accept with content access granted: the same re-check happens", async () => {
  const t = boot();
  grantedContent();
  t.fake.addTab(1, "https://a.dev/");
  await t.lifecycle.connect(t.open());
  await t.lifecycle.withdraw();
  await Bun.sleep(1700);
  const listener = listening(t);
  await t.lifecycle.connect(listener.page);
  void t.lifecycle.grant();
  await t.lifecycle.idle();
  await t.start.get();
  expect(await afterSettle(t, listener)).toContain('"content":"available"');
}, 8000);
