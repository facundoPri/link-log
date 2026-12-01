import { expect, spyOn, test } from "bun:test";
import { fakeChrome } from "./fake-chrome";
import { memoryKV } from "../src/background/kv";
import { createServices } from "../src/background/services";
import { createStart } from "../src/background/start";

function clock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

test("a failed start is dropped, so the next caller retries and recovers", async () => {
  const t = clock();
  let calls = 0;
  const start = createStart(
    async () => {
      if (++calls === 1) throw new Error("storage hiccup");
      return "services";
    },
    { now: t.now, minGapMs: 2000 },
  );
  await expect(start.get()).rejects.toThrow("storage hiccup");
  t.advance(2000);
  expect(await start.get()).toBe("services");
  expect(calls).toBe(2);
  expect(await start.get()).toBe("services");
  expect(calls).toBe(2);
});

test("callers during one attempt share it", async () => {
  const gate = Promise.withResolvers<string>();
  let calls = 0;
  const start = createStart(() => (calls++, gate.promise), { now: () => 0 });
  const all = Promise.all([start.get(), start.get(), start.get()]);
  gate.resolve("ok");
  expect(await all).toEqual(["ok", "ok", "ok"]);
  expect(calls).toBe(1);
});

test("an event burst after a failure reuses the failure instead of hammering storage", async () => {
  const t = clock();
  let calls = 0;
  const start = createStart(async () => (calls++, Promise.reject(new Error("down"))), { now: t.now, minGapMs: 2000 });
  await expect(start.get()).rejects.toThrow("down");
  t.advance(1999);
  await expect(start.get()).rejects.toThrow("down");
  await expect(start.get()).rejects.toThrow("down");
  expect(calls).toBe(1);
  t.advance(1);
  await expect(start.get()).rejects.toThrow("down");
  expect(calls).toBe(2);
});

test("state tells whether the extension started, without starting it", async () => {
  const gate = Promise.withResolvers<string>();
  let calls = 0;
  const start = createStart(() => (++calls === 1 ? gate.promise : Promise.resolve("ok")), { now: () => 0, minGapMs: 0 });
  expect(start.state()).toBe("idle");
  const first = start.get();
  expect(start.state()).toBe("starting");
  gate.reject(new Error("down"));
  await expect(first).rejects.toThrow("down");
  expect(start.state()).toBe("failed");
  await start.get();
  expect(start.state()).toBe("done");
  expect(calls).toBe(2);
});

/** The chrome.* calls init() makes beyond what fakeChrome covers. */
function bootChrome() {
  const fake = fakeChrome();
  Object.assign(chrome, {
    storage: { session: { setAccessLevel: async () => {} } },
    permissions: { getAll: async () => ({ origins: [] }), contains: async () => false },
  });
  return fake;
}

test("a failed init keeps the session fresh, so the retry still re-binds pinned groups", async () => {
  bootChrome();
  const session = memoryKV();
  const local = memoryKV();
  const services = createServices(session, local, () => {});
  const restore = spyOn(services.groups, "beginRestore");
  const query = spyOn(chrome.tabs, "query").mockImplementationOnce(() => Promise.reject(new Error("boom")));
  const start = createStart(services.init, { now: () => 0, minGapMs: 0 });

  await expect(start.get()).rejects.toThrow("boom");
  expect(restore).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledTimes(1);

  const ready = await start.get();
  expect(restore).toHaveBeenCalledTimes(2);
  expect(await session.get<string>("browserSessionId")).toBe(ready.ids.browserSessionId);

  // A later worker wake in the same browser session is not fresh.
  const next = createServices(session, local, () => {});
  const again = spyOn(next.groups, "beginRestore");
  await next.init();
  expect(again).not.toHaveBeenCalled();
});

test("reset drops a finished or running start, and a start running during it never counts", async () => {
  const gate = Promise.withResolvers<string>();
  let calls = 0;
  const start = createStart(() => (++calls === 1 ? gate.promise : Promise.resolve("again")), { now: () => 0 });
  const stale = start.get();
  start.reset();
  expect(start.state()).toBe("idle");
  gate.resolve("old");
  expect(await stale).toBe("old");
  expect(start.state()).toBe("idle");
  expect(await start.get()).toBe("again");
  expect(start.state()).toBe("done");
  start.reset();
  expect(start.state()).toBe("idle");
  expect(await start.get()).toBe("again");
  expect(calls).toBe(3);
});
