import { describe, expect, test } from "bun:test";
import type { BrowserTab, Commands } from "@linklog/browser-protocol";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { planRoomQuery } from "../src/browser/api";
import { claimable, claimRounds } from "../src/browser/claimRounds";

type Result = Commands["claim"]["result"];

/** An extension that claims `limit` tabs per round and re-claims forced tabs whenever asked. */
function extension(limit: number) {
  const evaluations: string[] = [];
  const claim = async (ids: string[] | undefined): Promise<Result> => {
    const wanted = ids ?? [];
    const taken = wanted.slice(0, limit);
    evaluations.push(...taken);
    return { requestId: taken.length ? "req" : null, targets: [], skipped: wanted.length - taken.length, attempted: taken };
  };
  return { claim, evaluations };
}

test("Re-evaluate of an explicit set evaluates each tab exactly once, across rounds", async () => {
  const ext = extension(20);
  const ids = Array.from({ length: 45 }, (_, i) => `t${i}`);
  let posts = 0;
  await claimRounds(ext.claim, async () => void posts++, { tabInstanceIds: ids });
  expect(ext.evaluations.sort()).toEqual([...ids].sort());
  expect(new Set(ext.evaluations).size).toBe(45);
  expect(posts).toBe(3);
});

test("stops instead of spinning when a round takes nothing", async () => {
  let calls = 0;
  await claimRounds(
    async () => (calls++, { requestId: null, targets: [], skipped: 3, attempted: [] }),
    async () => {},
    { tabInstanceIds: ["a", "b", "c"] },
  );
  expect(calls).toBe(1);
});

// FAC-265: Cancel on a run's toast once landed between its first and second batch; the second was never cancelled.
test("a run cancelled after its first round claims nothing more", async () => {
  const ext = extension(20);
  const ids = Array.from({ length: 45 }, (_, i) => `t${i}`);
  let cancelled = false;
  let posts = 0;
  await claimRounds(ext.claim, async () => void (posts++, (cancelled = true)), { tabInstanceIds: ids, cancelled: () => cancelled });
  expect(posts).toBe(1);
  expect(ext.evaluations).toHaveLength(20);
});

// FAC-176: once a plan's limit refuses a round, a later one must not claim tabs (and lose their answers) for nothing.
test("a refused round ends the run", async () => {
  const ids = Array.from({ length: 45 }, (_, i) => `t${i}`);
  const ext = extension(20);
  await claimRounds(ext.claim, async () => false, { tabInstanceIds: ids });
  expect(ext.evaluations).toHaveLength(20);
});

describe("the check of the plan's room before a re-evaluation", () => {
  const tab = (id: string, extra: Partial<BrowserTab> = {}) => ({ tabInstanceId: id, content: "available", capturedAt: null, load: null, ...extra }) as BrowserTab;
  test("counts the tabs the extension would claim: asked for, readable and not already being evaluated", () => {
    const tabs = [tab("a"), tab("b"), tab("c", { content: "sleeping" }), tab("d", { content: "sleeping", capturedAt: "t" }), tab("e", { content: "restricted" }), tab("f"), tab("other")];
    const results = { b: { lens: { state: "queued" } }, f: { lens: { state: "done" }, another: { state: "running" } } } as unknown as Parameters<typeof claimable>[3];
    const asked = ["a", "b", "c", "d", "e", "f"];
    expect(claimable(tabs, asked, "lens", results, "dom")).toBe(3); // a, d, f
    expect(claimable(tabs, ["e", "b"], "lens", results, "metadata")).toBe(1);
  });
  test("offline it fails at once instead of waiting for the connection, so the run goes on and says so itself", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    onlineManager.setOnline(false);
    try {
      const outcome = new QueryClient().fetchQuery(planRoomQuery).then(() => "answered", () => "failed");
      expect(await Promise.race([outcome, Bun.sleep(1000).then(() => "waiting")])).toBe("failed");
    } finally {
      onlineManager.setOnline(true);
      globalThis.fetch = real;
    }
  });
});
