// FAC-563: turning "Show costs" on or off changes what Activity shows at once, without a reload. The setting lives in
// the query cache, which Activity, Settings and the run toast all read; a write puts the new value there before the
// server answers and takes it back if the server refuses.
import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { saveSettings, settingsKey } from "../src/entities";
import type { Settings } from "../src/types";

const cache = () => {
  const client = new QueryClient();
  client.setQueryData<Settings>(settingsKey, { showCosts: false });
  return client;
};
const shown = (client: QueryClient) => client.getQueryData<Settings>(settingsKey)?.showCosts;

describe("saveSettings", () => {
  test("the cache has the new value before the server answers", async () => {
    const client = cache();
    let answer!: () => void;
    const saved = saveSettings(client, { showCosts: true }, () => new Promise<Settings>((resolve) => (answer = () => resolve({ showCosts: true }))));
    await Bun.sleep(0);
    expect(shown(client)).toBe(true);
    answer();
    await saved;
    expect(shown(client)).toBe(true);
  });

  test("sends the value to the server", async () => {
    const sent: Settings[] = [];
    await saveSettings(cache(), { showCosts: true }, async (next) => (sent.push(next), next));
    expect(sent).toEqual([{ showCosts: true }]);
  });

  test("a refused save puts the old value back and tells the caller", async () => {
    const client = cache();
    await expect(saveSettings(client, { showCosts: true }, async () => { throw new Error("Could not save. Try again."); })).rejects.toThrow("Could not save");
    expect(shown(client)).toBe(false);
  });

  test("a refused save does not undo a newer choice", async () => {
    const client = cache();
    let fail!: () => void;
    const first = saveSettings(client, { showCosts: true }, () => new Promise<Settings>((_, reject) => (fail = () => reject(new Error("no")))));
    await Bun.sleep(0);
    const second = saveSettings(client, { showCosts: false }, async (next) => next);
    await second;
    fail();
    await expect(first).rejects.toThrow("no");
    expect(shown(client)).toBe(false);
  });
});
