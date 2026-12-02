// virtual-list-browser: the Browser view's selection works as before FAC-599 moved the library list to a virtual list.
// Both lists share usePaintSelection; the Browser view hands it its visible tab ids as the order and draws every tab.
// A scripted stand-in for the extension bridge lists 60 tabs; the journey clicks, Shift-clicks, paints, ⌘A's and uses the
// arrow keys. Runs on `main` too (it reads `[data-pick-id]`, `role=checkbox` and the bar), so a before/after is possible.
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import { connectExtension, installExtensionBridge, settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const TABS = 60;

function fakeBridge() {
  const raw = sessionStorage.getItem("fakeBridge");
  if (!raw) return;
  const mode: { protocol: number; caps: string[]; tabs: number } = JSON.parse(raw);
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  const tabs = Array.from({ length: mode.tabs }, (_, i) => ({
    tabId: 100 + i,
    tabInstanceId: `fake-tab-${i}`,
    documentRevision: 1,
    windowId: 1,
    index: i,
    groupId: null,
    title: `Fake tab ${String(i + 1).padStart(2, "0")}`,
    url: `https://tab${i}.qa.example/page`,
    favIconUrl: null,
    status: "complete",
    active: i === 0,
    pinned: false,
    audible: false,
    discarded: false,
    frozen: false,
    content: "available",
    sleep: null,
    capturedAt: null,
    load: null,
    firstSeenAt: 1,
  }));
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command } = data.request;
    if (command === "hello")
      return reply(id, { protocol: mode.protocol, extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: mode.caps, contentAccess: true });
    if (command === "snapshot") return reply(id, { revision: 1, windowId: 1, tabs, groups: [], linklogTabs: 1, loadRun: null });
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    return reply(id, {});
  });
}

export default (async ({ page, step, check, shot, note }) => {
  await installExtensionBridge(page, fakeBridge);
  // Nothing here may reach the internet: the fake tabs' hosts answer nothing.
  await page.route(/https:\/\/tab\d+\.qa\.example\/.*/, (route) => route.abort());
  await step("Open the Browser view with the stand-in extension (60 tabs)");
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], tabs: TABS } as never, { openBrowser: true });
  const rows = page.locator("[data-tab-id]");
  await check(`The Browser view lists ${TABS} tabs`, async () => (await rows.count()) === TABS, { timeout: 20_000 });
  await settle(page);
  await note("view", await page.evaluate(() => ({ bridge: document.documentElement.dataset.linklogBridge ?? null, rows: document.querySelectorAll("[data-tab-id]").length, nodes: document.querySelectorAll("*").length })));
  await shot("browser-view");
  const box = (n: number) => page.getByRole("checkbox", { name: `Select Fake tab ${String(n).padStart(2, "0")}` });
  const selectedBar = (n: number) => page.getByText(new RegExp(`^${n} selected$`)).first();
  const checkedCount = () => page.locator('[data-tab-id] [role=checkbox][aria-checked="true"]').count();
  const clear = async () => {
    await page.keyboard.press("Escape");
    await check("Escape clears", async () => (await checkedCount()) === 0, { timeout: 5000 });
  };

  await step("Click selects one tab; Shift+click selects the range");
  await box(3).click();
  await check("1 tab is checked", async () => (await checkedCount()) === 1 && (await box(3).isChecked()));
  await box(40).scrollIntoViewIfNeeded();
  await box(40).click({ modifiers: ["Shift"] });
  await check("Shift+click to tab 40 checks tabs 3 to 40 (38)", async () => (await checkedCount()) === 38);
  await check("…and the ends are checked, tab 2 and tab 41 are not", async () => (await box(3).isChecked()) && (await box(40).isChecked()) && !(await box(2).isChecked()) && !(await box(41).isChecked()));
  await shot("browser-shift-range");
  await clear();

  await step("A paint stroke down the checkbox column selects every tab it crosses");
  await rows.first().scrollIntoViewIfNeeded();
  await page.evaluate(() => document.querySelector("[data-tab-id]")!.scrollIntoView({ block: "start" }));
  const from = (await box(2).boundingBox())!;
  const x = from.x + from.width / 2;
  await page.mouse.move(x, from.y + from.height / 2);
  await page.mouse.down();
  const to = (await box(9).boundingBox())!;
  await page.mouse.move(x, to.y + to.height / 2, { steps: 12 });
  await check("Tabs 2 to 9 are checked mid-stroke (8)", async () => (await checkedCount()) === 8);
  await page.mouse.up();
  await check("…and stay checked after the release", async () => (await checkedCount()) === 8 && (await box(2).isChecked()) && (await box(9).isChecked()));
  await shot("browser-paint");
  await clear();

  await step("A stroke that runs to the bottom edge autoscrolls and selects up to the last tab it reached");
  await page.evaluate(() => document.querySelector("[data-tab-id]")!.scrollIntoView({ block: "start" }));
  const start = (await box(1).boundingBox())!;
  const sx = start.x + start.width / 2;
  await page.mouse.move(sx, start.y + start.height / 2);
  await page.mouse.down();
  const view = page.viewportSize()!;
  await page.mouse.move(sx, view.height - 6, { steps: 10 });
  await check("The list autoscrolled: a tab far below the first screen is checked", async () => (await checkedCount()) > 20, { timeout: 30_000 });
  await page.mouse.move(sx, view.height - 200, { steps: 4 });
  await page.waitForTimeout(300);
  await page.mouse.up();
  const painted = await checkedCount();
  await note("autoscroll", { painted });
  const rowsChecked = await page.evaluate(() => [...document.querySelectorAll("[data-tab-id]")].map((r, i) => (r.querySelector('[role=checkbox][aria-checked="true"]') ? i + 1 : 0)).filter(Boolean));
  await check(`Tabs 1 to ${painted} are checked, with none missing`, () => rowsChecked.length === painted && rowsChecked.every((p, i) => p === i + 1));
  await clear();

  await step("⌘A selects every tab; Escape clears");
  await page.locator("body").click({ position: { x: 2, y: 2 } }).catch(() => undefined);
  await page.keyboard.press("ControlOrMeta+A");
  await check(`The bar says ${TABS} selected`, () => selectedBar(TABS).isVisible());
  await check(`All ${TABS} tabs are checked`, async () => (await checkedCount()) === TABS);
  await shot("browser-select-all");
  await clear();

  await step("Arrow keys on a checkbox move focus row by row, Space toggles, Shift+ArrowDown extends");
  await page.evaluate(() => document.querySelector("[data-tab-id]")!.scrollIntoView({ block: "start" }));
  await box(2).focus();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(16);
  }
  await check("Focus is on tab 14's checkbox", async () => (await box(14).evaluate((el) => el === document.activeElement)));
  await page.keyboard.press("Space");
  await check("Space checked tab 14", () => box(14).isChecked());
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Shift+ArrowDown");
    await page.waitForTimeout(16);
  }
  await check("Shift+ArrowDown ×5 checks tabs 14 to 19 (6)", async () => (await checkedCount()) === 6 && (await box(19).isChecked()));
  await check("Focus follows to tab 19", async () => box(19).evaluate((el) => el === document.activeElement));
  await shot("browser-keyboard");
  await clear();
}) satisfies Journey;
