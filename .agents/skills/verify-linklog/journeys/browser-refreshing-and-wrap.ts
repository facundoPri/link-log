// browser-refreshing-and-wrap: two Browser view fixes against a faked extension bridge.
// FAC-571: the "Refreshing" sign shows over a tab list being refreshed, never over the install card.
// FAC-567: a 90-character token without spaces wraps inside the Content tab, with no clipping and no horizontal page scroll.
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import { connectExtension, installExtensionBridge, settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const TOKEN = "https://long.qa.example/" + "a".repeat(66); // 90 characters, no spaces

function fakeBridge() {
  // Records whether the sign ever rendered, even for one frame.
  (window as unknown as { __refreshingSeen: boolean }).__refreshingSeen = false;
  document.addEventListener("DOMContentLoaded", () => {
    const look = () => {
      if ([...document.querySelectorAll('[role="status"]')].some((e) => e.textContent?.includes("Refreshing")))
        (window as unknown as { __refreshingSeen: boolean }).__refreshingSeen = true;
    };
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const raw = sessionStorage.getItem("fakeBridge");
  if (!raw) return;
  const mode: { protocol: number } = JSON.parse(raw);
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  const capturedAt = new Date().toISOString();
  const tab = {
    tabId: 1, tabInstanceId: "t-1", documentRevision: 1, windowId: 1, index: 0, groupId: null, title: "Page with a long token", url: "https://long.qa.example/page", favIconUrl: null,
    status: "unloaded", active: false, pinned: false, audible: false, discarded: true, frozen: false, content: "sleeping", sleep: "unloaded", capturedAt, load: null, firstSeenAt: Date.now(),
  };
  const snapshot = { revision: 1, windowId: 1, tabs: [tab], groups: [], linklogTabs: 1, loadRun: null };
  const markdown = `# Page with a long token\n\nBefore the token.\n\n${"https://long.qa.example/" + "a".repeat(66)}\n\nAfter the token.`;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command, args } = data.request;
    if (command === "hello") return reply(id, { protocol: mode.protocol, extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: ["tabs", "groups", "capture"], contentAccess: true });
    if (command === "snapshot") return reply(id, snapshot);
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    if (command === "capture")
      return reply(id, {
        captures: args.tabs.map((ref: { tabId: number }) => ({
          tabId: ref.tabId,
          capture: { source: "dom", capturedAt, completeness: "complete", reasons: [], chars: markdown.length, facts: [], url: tab.url, title: tab.title, description: "", siteName: "", markdown, extractor: "article" },
        })),
      });
    reply(id, {});
  });
}

export default (async (ctx) => {
  const { page, step, check, shot, note } = ctx;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await installExtensionBridge(page, fakeBridge);
  const seen = () => page.evaluate(() => (window as unknown as { __refreshingSeen: boolean }).__refreshingSeen);

  await step("FAC-571: no extension, the install card shows and the Refreshing sign never does");
  await connectExtension(page, null, { openBrowser: true });
  await check("The install card shows", () => page.getByRole("heading", { name: "Connect the Linklog extension" }).isVisible(), { timeout: 10_000 });
  // The sign used to stay about 2.5 s after entering Browser.
  await page.waitForTimeout(3000);
  await check("The sign never rendered", async () => !(await seen()));
  await shot("01-install-card");

  await step("FAC-571: connected, the tab list shows and its refresh still shows the sign");
  await connectExtension(page, { protocol: PROTOCOL_VERSION }, { openBrowser: true });
  await check("The tab list shows", () => page.getByText("Page with a long token", { exact: true }).first().isVisible(), { timeout: 15_000 });
  await check("The sign rendered while the list was refreshed", seen);

  await step("FAC-567: a 90-character token wraps in the Content tab");
  await page.getByText("Page with a long token", { exact: true }).first().click();
  const token = page.getByText(TOKEN);
  await check("The token is shown", () => token.first().isVisible(), { timeout: 15_000 });
  await settle(page);
  const fit = () =>
    token.first().evaluate((el) => {
      const box = el.closest("[data-capture-markdown]") ?? el.parentElement!;
      const r = el.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      return { right: r.right, boxRight: b.right, boxScroll: box.scrollWidth - box.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth, lines: Math.round(r.height / parseFloat(getComputedStyle(el).lineHeight)) };
    });
  const m = await fit();
  await note("fit", m);
  await check("The token ends inside its container", () => m.right <= m.boxRight + 1);
  await check("The token takes more than one line", () => m.lines > 1);
  await check("The container does not scroll sideways", () => m.boxScroll <= 0);
  await check("The page does not scroll sideways", () => m.page <= 0);
  await shot("02-long-token");
  await check("No page errors", () => errors.length === 0, { timeout: 1000 });
}) satisfies Journey;
