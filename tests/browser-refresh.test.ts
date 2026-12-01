import { expect, test } from "bun:test";
import { refreshOrReconnect, showsRefreshing } from "../src/browser/refresh";

test("a live handshake that answers with a snapshot does not run the handshake again", async () => {
  const log: string[] = [];
  await refreshOrReconnect(true, async () => (log.push("snapshot"), true), async () => void log.push("handshake"));
  expect(log).toEqual(["snapshot"]);
});

test("the snapshot request is rejected while the handshake still looks live: the handshake runs", async () => {
  const log: string[] = [];
  await refreshOrReconnect(
    true,
    async () => {
      log.push("snapshot");
      throw new Error("The extension disconnected.");
    },
    async () => void log.push("handshake"),
  );
  expect(log).toEqual(["snapshot", "handshake"]);
});

test("a snapshot request that fails quietly (no snapshot came back) runs the handshake", async () => {
  const log: string[] = [];
  await refreshOrReconnect(true, async () => (log.push("snapshot"), false), async () => void log.push("handshake"));
  expect(log).toEqual(["snapshot", "handshake"]);
});

test("without a live handshake the snapshot is not asked for: the handshake runs", async () => {
  const log: string[] = [];
  await refreshOrReconnect(false, async () => (log.push("snapshot"), true), async () => void log.push("handshake"));
  expect(log).toEqual(["handshake"]);
});

test("the Refreshing sign shows only over a tab list: not over the install or consent card, where no snapshot exists", () => {
  expect(showsRefreshing(true, { tabs: [] })).toBe(true);
  expect(showsRefreshing(true, null)).toBe(false);
  expect(showsRefreshing(false, { tabs: [] })).toBe(false);
});
