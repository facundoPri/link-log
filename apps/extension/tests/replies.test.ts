import { expect, test } from "bun:test";
import { START_FAILED, type PageRequest } from "@linklog/browser-protocol";
import { fakeChrome } from "./fake-chrome";
import type { Connection } from "../src/background/hub";
import { memoryKV } from "../src/background/kv";
import { answerRequest, statusReply } from "../src/background/replies";
import { createServices } from "../src/background/services";
import { createStart } from "../src/background/start";
import { view, type Status } from "../src/pages/shared";

function boot() {
  const fake = fakeChrome();
  Object.assign(chrome, {
    storage: { session: { setAccessLevel: async () => {} } },
    permissions: { getAll: async () => ({ origins: [] }), contains: async () => false },
  });
  fake.addTab(99, "http://localhost:4321/", 1, { active: true });
  const services = createServices(memoryKV(), memoryKV(), () => {});
  const sent: unknown[] = [];
  services.hub.send = ((_c: Connection, message: unknown) => void sent.push(message)) as typeof services.hub.send;
  const c = { id: "c1", port: {}, tabId: 99, windowId: null, scope: null, last: null } as unknown as Connection;
  services.hub.connections.set(c.id, c);
  return { services, sent, c };
}
const failingOnce = <T>(init: () => Promise<T>) => {
  let calls = 0;
  return (): Promise<T> => (++calls === 1 ? Promise.reject(new Error("boom")) : init());
};
const hello = { id: "r1", command: "hello", args: { libraryScope: "local:lib" } } as PageRequest;

test("a bridge request after a failed start is answered, so the page doesn't wait on a reply that never comes", async () => {
  const { services, sent, c } = boot();
  const start = createStart(failingOnce(services.init), { now: () => 0, minGapMs: 0 });
  await answerRequest(hello, c, start, services.hub);
  expect(sent).toEqual([{ id: "r1", ok: false, error: START_FAILED }]);
});

test("the next request after a failed start starts the extension and is answered", async () => {
  const { services, sent, c } = boot();
  const start = createStart(failingOnce(services.init), { now: () => 0, minGapMs: 0 });
  await answerRequest(hello, c, start, services.hub);
  await answerRequest({ ...hello, id: "r2" }, c, start, services.hub);
  expect(sent[1]).toMatchObject({ id: "r2", ok: true });
});

test("status after a failed start says so, and recovers once a request restarts it", async () => {
  const { services, c } = boot();
  const start = createStart(failingOnce(services.init), { now: () => 0, minGapMs: 0 });
  await answerRequest(hello, c, start, services.hub);
  expect(await statusReply(true, start, services.hub, services.cache)).toMatchObject({ consent: true, error: "start-failed" });
  await answerRequest({ ...hello, id: "r2" }, c, start, services.hub);
  expect(await statusReply(true, start, services.hub, services.cache)).toMatchObject({ consent: true, connectedPages: 1 });
});

test("status never starts the extension, with or without consent", async () => {
  const { services } = boot();
  const start = createStart(services.init, { now: () => 0 });
  expect(await statusReply(false, start, services.hub, services.cache)).toMatchObject({ consent: false });
  expect(await statusReply(true, start, services.hub, services.cache)).toMatchObject({ consent: true, installationId: undefined });
  expect(start.state()).toBe("idle");
});

const ok: Status = { version: "1", consent: true, contentAccess: false, connectedPages: 0, linklogTabs: [], origins: [], cache: { bytes: 0, quota: 1, captureBytes: 0 } };
test("Connect and the popup show an error, not an empty page, when the extension can't start or can't be reached", () => {
  expect(view(null)).toEqual({ consent: false, permissions: false, error: true });
  expect(view({ version: "1", consent: true, error: "start-failed" })).toEqual({ consent: false, permissions: false, error: true });
  expect(view({ ...ok, consent: false })).toEqual({ consent: true, permissions: false, error: false });
  expect(view(ok)).toEqual({ consent: false, permissions: true, error: false });
});
