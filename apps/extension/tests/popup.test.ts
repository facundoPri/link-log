import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../src/pages/popup.html", import.meta.url), "utf8");
const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1] as string);

/** Renders popup.ts against a fake document built from the ids in popup.html; returns each element's hidden state. */
async function renderPopup(status: unknown) {
  const hidden = new Map<string, boolean>(ids.map((id) => [id, html.match(new RegExp(`class="[^"]*\\bhidden\\b[^"]*" id="${id}"`)) !== null]));
  const el = (id: string) => ({
    textContent: "",
    innerHTML: "",
    className: "",
    addEventListener() {},
    classList: { toggle: (_: string, on: boolean) => void hidden.set(id, on) },
  });
  const els = new Map(ids.map((id) => [id, el(id)]));
  Object.assign(globalThis, {
    document: { getElementById: (id: string) => els.get(id) },
    window: { close() {} },
    chrome: { runtime: { sendMessage: async () => status } },
  });
  await import(`../src/pages/popup?${Math.random()}`);
  await new Promise((r) => setTimeout(r, 0));
  return hidden;
}

test("a failed start shows only the error card: no status rows, no buttons", async () => {
  const hidden = await renderPopup({ version: "1", consent: true, error: "start-failed" });
  expect(hidden.get("error")).toBe(false);
  expect(hidden.get("rows")).toBe(true);
  expect(hidden.get("actions")).toBe(true);
});

test("no answer from the background is the same error card", async () => {
  const hidden = await renderPopup(null);
  expect([hidden.get("error"), hidden.get("rows"), hidden.get("actions")]).toEqual([false, true, true]);
});

test("a running extension shows the rows and buttons, not the error", async () => {
  const hidden = await renderPopup({
    version: "1", consent: true, contentAccess: true, connectedPages: 1, linklogTabs: [], origins: [],
    cache: { bytes: 2048, quota: 10240, captureBytes: 0 },
  });
  expect([hidden.get("error"), hidden.get("rows"), hidden.get("actions")]).toEqual([true, false, false]);
});
