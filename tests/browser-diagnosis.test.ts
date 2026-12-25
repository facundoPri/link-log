// FAC-178: a failed "Stop reading tabs" check says where it failed and in what state, in bounded time, without
// what the pages or the extension's storage hold. Synthetic values only.
import { expect, test } from "bun:test";
import { diagnosed } from "./browser/diagnosis";

const failure = (run: Promise<unknown>) => run.then(() => "passed", (error: Error) => error.message);
const SECRET = "https://private.example.test/?token=s3cr3t-synthetic";

test("a check that passes returns its own result and reads no state", async () => {
  let reads = 0;
  expect(await diagnosed(async (step, expect) => { step("one"); expect(true); return "ok"; }, { any: async () => ++reads })).toBe("ok");
  expect(reads).toBe(0);
});

test("a failure names its step, its kind and the states", async () => {
  const probes = { worker: async () => true, consent: async () => false, sessionKeys: async () => 3 };
  expect(await failure(diagnosed(async (step, expect) => { step("first"); step("storage is empty after Stop"); expect(false); }, probes)))
    .toBe('not met at "storage is empty after Stop" (worker=yes, consent=no, sessionKeys=3)');
  const kinds: [Error, string][] = [
    [Object.assign(new Error(`locator.click: Timeout 30000ms exceeded. navigated to "${SECRET}"`), { name: "TimeoutError" }), "timed out"],
    [new Error(`Timed out waiting for consent card: ${SECRET}`), "timed out"],
    [new Error("page.evaluate: Target page, context or browser has been closed"), "closed"],
    [new Error(SECRET), "error"],
  ];
  for (const [error, kind] of kinds) expect(await failure(diagnosed(async (step) => { step("one"); throw error; }, probes))).toBe(`${kind} at "one" (worker=yes, consent=no, sessionKeys=3)`);
  expect(await failure(diagnosed(async () => { throw SECRET; }, {}))).toBe('error at "start" ()');
});

test("a state that is not a number or yes/no is never copied", async () => {
  const probes = { text: async () => SECRET, storage: async () => ({ cookie: SECRET }), broken: async () => { throw new Error(SECRET); }, sync: (() => { throw new Error(SECRET); }) as () => Promise<unknown> };
  expect(await failure(diagnosed(async (_step, expect) => expect(false), probes))).toBe('not met at "start" (text=unreadable, storage=unreadable, broken=unreadable, sync=unreadable)');
});

test("states that don't answer cost one budget in all, not one each", async () => {
  const started = performance.now();
  const hang = () => new Promise(() => {});
  expect(await failure(diagnosed(async (_step, expect) => expect(false), { a: hang, b: hang, c: hang, alive: async () => true }, { stateMs: 100 }))).toBe('not met at "start" (a=no answer, b=no answer, c=no answer, alive=yes)');
  expect(performance.now() - started).toBeLessThan(290);
});

test("a step that never ends fails too", async () => {
  expect(await failure(diagnosed(async (step) => { step("storage is empty after Stop"); await new Promise(() => {}); }, { worker: async () => false }, { limitMs: 50 })))
    .toBe('timed out at "storage is empty after Stop" (worker=no)');
});
