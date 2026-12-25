// autogroup-quota (FAC-176): what Autogroup uses of the plan, through the real dialog and a faked extension bridge.
// One lens evaluation per tab asked about: a tab already in a group, pinned, unreadable, failed or cancelled uses none. A
// selection that doesn't fit starts nothing and leads to Usage. When the room goes while it runs, the dialog keeps the
// answers it has and names the rest. A lost answer never makes a tab count twice.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance: it fills Demo A's month. On one with the limits off (as CI
// runs it) it checks the same Autogroup counts and refuses nothing.
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import { connectExtension, installExtensionBridge, settle, widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

type Limit = { meter: string; used: number; max: number };

/** Tabs 1 to 14 are long pages (11 fill one request), 15 can't be read, 16 is in a group, 17 is pinned, 18 to 20 are short, and Jev fails on 20. */
function fakeBridge() {
  const raw = sessionStorage.getItem("fakeBridge");
  if (!raw) return;
  const mode: { protocol: number } = JSON.parse(raw);
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const w = window as unknown as { __moved: number[]; __captureMs: number };
  w.__moved = [];
  w.__captureMs = 0;
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  const tabs = Array.from({ length: 20 }, (_, i) => i + 1).map((n) => ({
    tabId: n, tabInstanceId: `t-${n}`, documentRevision: 1, windowId: 1, index: n, groupId: n === 16 ? 7 : null, title: `Tab ${n}`, url: `https://tabs.qa.example/${n}`, favIconUrl: null,
    status: "complete", active: false, pinned: n === 17, audible: false, discarded: false, frozen: false, content: "available", sleep: null, capturedAt: null, load: null, firstSeenAt: 1,
  }));
  const groups = [{ groupId: 7, windowId: 1, title: "Research", color: "blue", collapsed: false, description: "Papers and studies", pinnedId: null, tabCount: 1 }];
  const capture = (n: number) => {
    const markdown = `# Tab ${n}\n\njev:group=Research\n${n === 20 ? "jev:fail\n" : ""}${n <= 14 ? "long page ".repeat(15_500) : ""}`;
    return { source: "dom", capturedAt: new Date().toISOString(), completeness: "complete", reasons: [], chars: markdown.length, facts: [], url: `https://tabs.qa.example/${n}`, title: `Tab ${n}`, description: "", siteName: "", markdown, extractor: "article" };
  };
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command, args } = data.request;
    const ids = (args?.tabs ?? []).map((t: { tabId: number }) => t.tabId) as number[];
    if (command === "hello") return reply(id, { protocol: mode.protocol, extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: ["tabs", "groups", "capture"], contentAccess: true });
    if (command === "snapshot") return reply(id, { revision: 1, windowId: 1, tabs, groups, linklogTabs: 1, loadRun: null });
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    if (command === "capture")
      return void setTimeout(() => reply(id, { captures: ids.map((tabId) => (tabId === 15 ? { tabId, error: "The page refused to be read." } : { tabId, capture: capture(tabId) })) }), w.__captureMs);
    if (command === "moveToGroup") {
      w.__moved.push(...ids);
      return reply(id, { items: ids.map((tabId) => ({ tabId, ok: true })), groupId: 7 });
    }
    reply(id, {});
  });
}

export default (async (ctx) => {
  const { page, api, d1, step, check, shot, aria, note } = ctx;
  const usage = async () => (await api.get("/usage/summary")).plan as { limits: Limit[] } | undefined;
  const lenses = async () => (await usage())!.limits.find((l) => l.meter === "lenses")!.used;
  const runs = () => d1("SELECT count(*) n FROM batches WHERE kind='browser-autogroup'")[0]!.n as number;
  const jobs = () => d1("SELECT count(*) n FROM jobs WHERE target_id IS NOT NULL")[0]!.n as number;
  const user = d1('SELECT id FROM "user" WHERE email=?', "demo-a@linklog.test")[0]!.id as string;
  const fill = async (n: number) => {
    const missing = n - (await lenses()), batch = `fill-${Date.now()}`, now = new Date().toISOString();
    d1("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,'lens','{}',?)", batch, user, now);
    for (let i = 0; i < missing; i++)
      d1("INSERT INTO jobs(id,batch_id,status,step,created_at,completed_at,quota_key) VALUES(?,?,'done','Done',?,?,?)", `${batch}-${i}`, batch, now, now, `${user}:lenses:${now.slice(0, 7)}-01T00:00:00.000Z`);
  };
  const dialog = page.getByRole("dialog", { name: /^Autogroup/ });
  /** Selects these tabs, and only these, and clicks Autogroup. */
  const autogroup = async (ids: number[]) => {
    // By keyboard: a toast can cover the button. The bar may be on its way out already.
    await page.getByRole("button", { name: "Clear selection" }).first().press("Enter", { timeout: 1500 }).catch(() => {});
    await check("Nothing is selected", async () => (await page.locator('[data-tab-id] button[role=checkbox][data-state="checked"]').count()) === 0);
    for (const id of ids) await page.locator(`[data-tab-id="${id}"] button[role=checkbox]`).click();
    await page.getByRole("toolbar", { name: "Selected tab actions" }).getByRole("button", { name: "Autogroup" }).click();
    await dialog.waitFor();
  };
  const answered = () => check("The suggestions are in", () => dialog.getByRole("button", { name: /^Apply \d/ }).isEnabled(), { timeout: 60_000 });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

  await installExtensionBridge(page, fakeBridge);
  await connectExtension(page, { protocol: PROTOCOL_VERSION }, { openBrowser: true });
  await check("The tabs are listed", async () => (await page.locator("[data-tab-id]").count()) === 20);
  const limited = !!(await usage());
  await note("plan-limits", { limited });

  const closing = async () => {
    await step("Closing the dialog while it reads the tabs starts nothing");
    const before = runs();
    const captureMs = (ms: number) => page.evaluate((n) => void ((window as unknown as { __captureMs: number }).__captureMs = n), ms);
    await captureMs(1500);
    await autogroup([18, 19]);
    await check("It is reading", () => dialog.getByText("Reading tabs and asking Jev…").isVisible());
    await page.keyboard.press("Escape");
    await check("The dialog closes", async () => (await dialog.count()) === 0);
    await page.waitForTimeout(3000); // past the capture, when the request would have been sent
    await check("D1: no run was created", () => runs() === before);
    await captureMs(0);

    await step("Closing it while a request is on its way cancels that request's run when it arrives");
    let arrived = false;
    const cancelled: string[] = [];
    page.on("request", (r) => void (r.method() === "DELETE" && cancelled.push(new URL(r.url()).pathname)));
    await page.route("**/api/browser/evaluations", async (route) => {
      const response = await route.fetch();
      arrived = true;
      await new Promise((r) => setTimeout(r, 1500));
      await route.fulfill({ response });
    });
    await autogroup([18]);
    await check("The server has the request", () => arrived);
    await page.keyboard.press("Escape");
    await check("The page cancels the run", () => cancelled.length === 1 && d1("SELECT id FROM batches WHERE kind='browser-autogroup' ORDER BY rowid DESC LIMIT 1")[0]!.id === cancelled[0]!.split("/").at(-1));
    await page.unroute("**/api/browser/evaluations");
    await check("No toast is left turning", async () => (await page.locator('[data-sonner-toast][data-type="loading"]').count()) === 0);
  };

  if (!limited) {
    await step("With plan limits off Autogroup counts and refuses nothing");
    await autogroup([18, 19]);
    await answered();
    await check("D1: no job carries a limit", () => d1("SELECT count(*) n FROM jobs WHERE quota_key IS NOT NULL")[0]!.n === 0);
    await dialog.getByRole("button", { name: /^Apply 2/ }).click();
    await check("The two tabs moved", async () => (await page.evaluate(() => (window as unknown as { __moved: number[] }).__moved)).join() === "18,19");
    await closing();
    return;
  }

  await step("Autogroup on six tabs: only the three it asks about use a lens evaluation, and the one that fails gives it back");
  await fill(180);
  await autogroup([15, 16, 17, 18, 19, 20]);
  await answered();
  await check("The tab that can't be read and the one that failed say so", async () => (await dialog.getByText("Couldn't read this tab").count()) === 1 && (await dialog.getByText(/match$/).count()) === 2);
  await check("API: 182 of 200: two tabs answered", async () => (await lenses()) === 182);
  await check("D1: the tabs in a group, pinned or unreadable have no job", () => jobs() === 3);
  await settle(page);
  await shot("01-suggestions");
  await dialog.getByRole("button", { name: /^Apply 2/ }).click();
  await check("The two tabs moved", async () => (await page.evaluate(() => (window as unknown as { __moved: number[] }).__moved)).join() === "18,19");

  await step("Fourteen tabs with room for twelve, in two requests: nothing starts, and the dialog says why");
  await fill(188);
  const [runsBefore, jobsBefore] = [runs(), jobs()];
  await autogroup(range(1, 14));
  const refusal = dialog.getByRole("alert");
  await check("The dialog says what it needs and what is left", () => refusal.getByText(/^Autogroup uses one lens evaluation per tab\. This needs 14 lens evaluations and your plan has 12 left until .* Nothing was started\.$/).isVisible(), { timeout: 30_000 });
  await check("API: still 188", async () => (await lenses()) === 188);
  await check("D1: no run and no job were created", () => runs() === runsBefore && jobs() === jobsBefore);
  await aria("02-refused");
  await widthSweep(ctx, "02-refused");
  await dialog.getByRole("button", { name: "See usage" }).focus();
  await page.keyboard.press("Enter");
  const settings = page.getByRole("region", { name: "Usage" });
  await check("Usage opens over Browser, says 188 of 200 and that Autogroup is in it", async () => {
    const text = (await settings.innerText()).replace(/\s+/g, " ");
    return text.includes("188 of 200") && text.includes("One per link or open tab, also with Autogroup.");
  });
  await check("The dialog is closed", async () => (await dialog.count()) === 0);
  await settle(page);
  await shot("03-usage");
  await page.keyboard.press("Escape");

  await step("Something else takes the room between the check and the requests: the answers it has stay, and the rest is named");
  // The page can't read Usage, so it learns of the limit from the second request, as when another tab got there first.
  await page.route("**/api/usage/summary", (route) => route.abort());
  await autogroup(range(1, 14));
  await answered();
  await check("The dialog names the tabs that were left out, and why", () =>
    dialog.getByRole("alert").getByText(/^3 tabs were not asked about\. Autogroup uses one lens evaluation per tab\. This needs 3 lens evaluations and your plan has 1 left until .* Nothing else was started\.$/).isVisible());
  await check("Eleven tabs have a suggestion and three say Not asked", async () => (await dialog.getByText(/match$/).count()) === 11 && (await dialog.getByText("Not asked", { exact: true }).count()) === 3);
  await check("API: 199, the eleven answered", async () => (await lenses()) === 199);
  await aria("04-left-out");
  await widthSweep(ctx, "04-left-out");
  await page.unroute("**/api/usage/summary");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await step("With Plus there is room. The answer to a request gets lost: it is sent again and counts once");
  d1("INSERT INTO user_plans(user_id,plan,started_at) VALUES(?,'plus',?)", user, Date.now() - 1000);
  const sent: string[] = [];
  await page.route("**/api/browser/evaluations", async (route) => {
    sent.push(route.request().postDataJSON().requestId);
    if (sent.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await autogroup([18, 19]);
  await answered();
  await check("The page sent the same request twice", () => sent.length === 2 && sent[0] === sent[1]);
  await check("API: two lens evaluations", async () => (await lenses()) === 2);
  await page.unroute("**/api/browser/evaluations");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await closing();
  // The one tab of the last run had started or not when it was cancelled: it counts only if it had.
  await check("API: two, or three", async () => [2, 3].includes(await lenses()));
}) satisfies Journey;
