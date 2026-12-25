/// <reference types="chrome" />
// Real-extension integration run: `bun run test:browser`.
// Isolated ports, D1/R2 state and Chromium profiles; fixture Jev provider (no paid calls).
// Writes evidence (run.json, run.md, screenshots) to .cache/browser-validation/, which is not tracked.
// To refresh the committed evidence, opt in: LINKLOG_BROWSER_EVIDENCE=docs/browser-validation bun run test:browser
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { BrowserContext, Page, Worker } from "playwright-core";
import { lensFingerprint, PROTOCOL_VERSION } from "@linklog/browser-protocol";
import { api, API, API_PORT, buildAll, createAccount, EXTENSION, jevCalls, launch, OTHER_APP_PORT, OUT, ROOT, signInRunAccount, SITE, SITE_PORT, startApi, startMarkedApp, startSite, UI, UI_PORT, waitFor } from "./env";
import { diagnosed } from "./diagnosis";
import { sleepingChecks } from "./sleeping";
import { portInUse } from "../../scripts/ports";
import { WRANGLER_OFFLINE } from "../../scripts/qa-offline";
import { EXIT_BUSY } from "../../scripts/slots";

// Heavy runs go through a slot (FAC-572): `bun run test:browser` takes one and sets LINKLOG_SLOT and this run's ports.
if (!process.env.CI && (!process.env.LINKLOG_SLOT || process.env.LINKLOG_SLOT === "force")) {
  console.error("test:browser needs a heavy-run slot. Run `bun run test:browser` (it takes one, or exits 75 when none is free); do not wait or retry, report to your coordinator.");
  process.exit(EXIT_BUSY);
}

// A run never rewrites tracked files by default. LINKLOG_BROWSER_EVIDENCE picks another directory;
// docs/browser-validation is the committed evidence and only an explicit value writes there.
const EVIDENCE = resolve(ROOT, process.env.LINKLOG_BROWSER_EVIDENCE ?? ".cache/browser-validation");
// LINKLOG_BROWSER_ONLY=sleeping runs only the native Sleeping-tab checks (FAC-163); =settings, only the check of
// Settings over the Browser view (FAC-648); =stop, only the "Stop reading tabs" check (FAC-361);
// =plan, only a lens reaching the monthly limit of a plan (FAC-176), the one lane that turns plan limits on;
// =commands, only the Commands palette and its keys (FAC-649); =queue, only the long Load content queue (FAC-329).
const LANES = ["sleeping", "settings", "stop", "plan", "commands", "queue"] as const;
const ONLY = (process.env.LINKLOG_BROWSER_ONLY || undefined) as (typeof LANES)[number] | undefined;
// Any other value would fall through to the full suite without its setup checks.
if (ONLY !== undefined && !LANES.includes(ONLY)) throw new Error(`LINKLOG_BROWSER_ONLY must be one of ${LANES.join(", ")} or unset, not "${ONLY}".`);
type Check = { area: string; name: string; ok: boolean; detail: string; ms: number };
const checks: Check[] = [];
const meta: Record<string, unknown> = { startedAt: new Date().toISOString() };
let area = "setup";

async function check(name: string, fn: () => Promise<string | void>) {
  const started = performance.now();
  try {
    const detail = (await fn()) ?? "";
    checks.push({ area, name, ok: true, detail, ms: Math.round(performance.now() - started) });
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    const detail = (error as Error).message.split("\n").filter((l) => l.trim() && !/^\s+-\s+(attempting|waiting 20|retrying)/.test(l)).slice(0, 3).join(" ").slice(0, 400);
    checks.push({ area, name, ok: false, detail, ms: Math.round(performance.now() - started) });
    console.log(`  ✗ ${name} — ${detail}`);
  }
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}
const section = (name: string) => {
  area = name;
  console.log(`\n${name}`);
};

// ---------- helpers ----------
let swRef: Worker | null = null;
async function sw(context: BrowserContext): Promise<Worker> {
  const live = context.serviceWorkers().find((w) => w.url().includes("background.js"));
  if (live) return (swRef = live);
  return (swRef = await context.waitForEvent("serviceworker", { timeout: 15000 }));
}
async function inSw<R, A>(context: BrowserContext, fn: (arg: A) => Promise<R>, arg: A): Promise<R> {
  for (let i = 0; i < 3; i++) {
    try {
      return await (await sw(context)).evaluate(fn as never, arg);
    } catch (e) {
      if (i === 2) throw e;
      await Bun.sleep(300);
    }
  }
  throw new Error("unreachable");
}
/** Opens Linklog; `windowId` pins it to a window (newPage may pick any window). */
async function openLinklog(context: BrowserContext, tag: string, windowId?: number): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${UI}/?p=${tag}`);
  if (windowId !== undefined) {
    const t = (await tabOf(context, `p=${tag}`))!;
    if (t.windowId !== windowId)
      await inSw(context, async ([id, w]: [number, number]) => void (await chrome.tabs.move(id, { windowId: w, index: -1 })), [t.id!, windowId] as [number, number]);
  }
  await page.locator("aside").getByRole("button", { name: /^Browser/ }).click();
  await waitFor("Browser view connected", async () => (await page.locator("h1", { hasText: "Browser" }).count()) > 0);
  return page;
}
async function tabOf(context: BrowserContext, urlPart: string) {
  return inSw(context, async (part: string) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => (t.url ?? "").includes(part)) ?? null;
  }, urlPart);
}
async function createTabs(context: BrowserContext, windowId: number, urls: string[]) {
  return inSw(context, async ([w, list]: [number, string[]]) => {
    const ids: number[] = [];
    for (const url of list) ids.push((await chrome.tabs.create({ windowId: w, url, active: false })).id!);
    return ids;
  }, [windowId, urls] as [number, string[]]);
}
async function rowCount(page: Page) {
  return page.locator("[data-tab-id]").count();
}
async function cacheStats(context: BrowserContext, lensId: string) {
  return inSw(context, async (id: string) => {
    const all = await chrome.storage.session.get(null);
    const s = { done: 0, failed: 0, inflight: 0, unavailable: 0 };
    for (const [k, v] of Object.entries(all))
      if (k.startsWith("res:"))
        for (const [ek, rec] of Object.entries((v as { entries: Record<string, { state: string }> }).entries))
          if (ek.includes(`~${id}~`)) {
            if (rec.state === "done") s.done++;
            else if (rec.state === "failed") s.failed++;
            else if (rec.state === "unavailable") s.unavailable++;
            else s.inflight++;
          }
    return s;
  }, lensId);
}
async function settle(context: BrowserContext, lensId: string, done: number, timeout = 60000) {
  return waitFor(`${done} done for ${lensId}`, async () => {
    const s = await cacheStats(context, lensId);
    return s.done >= done && s.inflight === 0 ? s : null;
  }, timeout);
}
/** The Linklog page the run drives; it must stay the painted tab of its window. */
let home: Page | null = null;
async function shot(page: Page, name: string) {
  // Headless Chromium doesn't repaint background tabs.
  await page.bringToFront();
  await Bun.sleep(300);
  await page.screenshot({ path: resolve(EVIDENCE, `${name}.png`) });
  if (home && page !== home && !home.isClosed()) await home.bringToFront();
}
async function toggleLens(page: Page, name: string) {
  await page.locator("aside button[aria-pressed]", { hasText: name }).first().click();
}
/** The shared selection surface (bar, chip or phone bar) of the Browser view. */
const tabBar = (page: Page) => page.getByRole("toolbar", { name: "Selected tab actions" });
/** Runs a palette-only action (e.g. Close tabs) through More ⌘K. */
async function fromMore(page: Page, option: RegExp) {
  await tabBar(page).getByRole("button", { name: /^More/ }).click();
  await page.getByRole("dialog", { name: "Commands" }).getByRole("option", { name: option }).click();
}
async function selectTabs(page: Page, tabIds: number[]) {
  for (const id of tabIds) await page.locator(`[data-tab-id="${id}"] button[role=checkbox]`).click();
}
async function createLens(body: Record<string, unknown>) {
  const lib = await api<{ lenses: { id: string; name: string }[] }>("/lenses", "POST", { scope: "browser", threshold: 0.8, ...body });
  return lib.lenses.find((l) => l.name === body.name)!;
}
const art = (i: number, marker: string) => `${SITE}/a/${i}?m=${encodeURIComponent(marker)}`;
/**
 * Samples the page every 100 ms from now on: the texts each new toast went through, and the sidebar's
 * running-work indicator. A toast updated in place (same id) stays one entry.
 */
async function recordFeedback(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __feedback?: { timer: ReturnType<typeof setInterval>; toasts: string[][]; sidebar: string[] } };
    if (w.__feedback) clearInterval(w.__feedback.timer);
    const old = new WeakSet(document.querySelectorAll("[data-sonner-toast]"));
    const index = new WeakMap<Element, number>();
    const rec = { timer: 0 as unknown as ReturnType<typeof setInterval>, sample: () => {}, toasts: [] as string[][], sidebar: [] as string[] };
    rec.sample = () => {
      for (const el of document.querySelectorAll("[data-sonner-toast]")) {
        if (old.has(el)) continue;
        if (!index.has(el)) index.set(el, rec.toasts.push([]) - 1);
        const texts = rec.toasts[index.get(el)!]!;
        const text = (el.textContent ?? "").trim();
        if (text && texts.at(-1) !== text) texts.push(text);
      }
      const indicator = (document.querySelector("aside [data-activity]")?.textContent ?? "").trim();
      if (indicator && rec.sidebar.at(-1) !== indicator) rec.sidebar.push(indicator);
    };
    rec.timer = setInterval(rec.sample, 100);
    w.__feedback = rec;
  });
  return (): Promise<Feedback> =>
    page.evaluate(() => {
      const rec = (window as unknown as { __feedback: { timer: ReturnType<typeof setInterval>; sample: () => void; toasts: string[][]; sidebar: string[] } }).__feedback;
      clearInterval(rec.timer);
      // The last change can land between two samples.
      rec.sample();
      return { toasts: rec.toasts, sidebar: rec.sidebar };
    });
}
type Feedback = { toasts: string[][]; sidebar: string[] };
/** Toasts (one per toast id) whose text ever matched. */
const toastsMatching = (toasts: string[][], pattern: RegExp) => toasts.filter((texts) => texts.some((t) => pattern.test(t)));
/** Opens Activity from the sidebar: a panel beside it at this window's width. */
async function openActivity(page: Page) {
  await page.locator("aside [data-activity]").click();
  const panel = page.getByRole("region", { name: "Activity", exact: true });
  await panel.waitFor();
  return panel;
}
async function closeActivity(page: Page) {
  const panel = page.getByRole("region", { name: "Activity", exact: true });
  await panel.getByRole("button", { name: "Close activity" }).click();
  await panel.waitFor({ state: "hidden" });
}
async function activityRows(page: Page, label: RegExp) {
  const panel = await openActivity(page);
  await Bun.sleep(1500);
  // Earlier shows the 8 newest first.
  await panel.getByRole("region", { name: "Earlier" }).locator(":scope > button", { hasText: /^Show \d+ more$/ }).click({ timeout: 500 }).catch(() => {});
  const rows = await panel.locator("button[aria-expanded]").filter({ hasText: label }).count();
  await closeActivity(page);
  return rows;
}

/** Opens Activity from the sidebar once it shows running work, and returns the text of the row for `label` while that row is still running. */
async function activeActivityRow(page: Page, label: RegExp) {
  await page.locator("aside [data-activity]").filter({ hasText: "running" }).waitFor({ timeout: 20000 });
  const panel = await openActivity(page);
  const row = panel.getByRole("region", { name: "In progress" }).locator("button[aria-expanded]").filter({ hasText: label }).last();
  const text = await waitFor("a running row in Activity", async () => (await row.count()) > 0 && (await row.innerText()), 10000);
  await closeActivity(page);
  return text;
}

/** Settings covers the Browser view: its keys must not reach the list. Opens its own two tabs when the run hasn't. */
async function settingsKeys(ctx: BrowserContext, L: Page, windowId: number) {
  await check("Settings over the Browser view keeps its keys to itself: selection, open tab and search stay; focus returns and the keys work again", async () => {
    await L.bringToFront();
    const ids: number[] = [];
    // A third one stays out of the selection, so ⌘A would have a tab to add.
    for (const i of [11, 12, 13]) ids.push((await tabOf(ctx, `/a/${i}?`))?.id ?? (await createTabs(ctx, windowId, [art(i, "jev:no")]))[0]!);
    for (const id of ids) await L.locator(`[data-tab-id="${id}"]`).waitFor({ timeout: 20000 });
    ids.pop();
    const clear = L.getByRole("button", { name: "Clear selection" });
    if (await clear.isVisible()) await clear.click();
    const picked = () => L.locator("[data-tab-id]:has(button[role=checkbox][aria-checked=true])").evaluateAll((rows) => rows.map((r) => Number((r as HTMLElement).dataset.tabId)).sort());
    const open = () => L.locator("[data-browser-inspector]").getAttribute("data-browser-inspector");
    const search = L.getByLabel("Search tabs", { exact: true });
    const focused = () => search.evaluate((el) => el === document.activeElement);
    assert((await picked()).length === 0, `${(await picked()).length} tabs still selected after clearing`);
    await selectTabs(L, ids);
    // An open tab, so the arrows would have somewhere to go.
    await L.locator(`[data-tab-id="${ids[0]}"] p`).first().click();
    const two = JSON.stringify([...ids].sort());
    const state = async () => ({ picked: JSON.stringify(await picked()), open: await open(), search: await focused() });
    const expected = JSON.stringify({ picked: two, open: String(ids[0]), search: false });
    await waitFor("two tabs selected and one open", async () => JSON.stringify(await state()) === expected);

    // Settings traps the focus and takes it back at once, maybe before any event: the call on the search is what tells.
    await search.evaluate((el: HTMLElement) => {
      el.focus = (options) => {
        el.setAttribute("data-asked-focus", "");
        HTMLElement.prototype.focus.call(el, options);
      };
    });
    const askedFocus = () => search.evaluate((el) => el.hasAttribute("data-asked-focus"));

    const account = L.locator("[data-account]");
    await account.click();
    await L.getByRole("menuitem", { name: "Settings" }).click();
    const settings = L.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("button", { name: "Usage" }).focus();
    for (const key of ["ControlOrMeta+a", "ArrowDown", "ArrowUp", "ArrowDown", "/"]) await L.keyboard.press(key);
    assert(await settings.evaluate((el) => el.contains(document.activeElement)), "a key moved the focus out of Settings");
    await shot(L, "fac648-settings-over-browser");
    await L.keyboard.press("Escape");
    await waitFor("Settings closed", async () => !(await settings.isVisible()));
    const after = JSON.stringify(await state());
    assert(after === expected, `before ${expected}, after ${after}`);
    assert(!(await askedFocus()), "a key sent the focus to the tabs' search while Settings was open");
    await waitFor("focus back on the account button", () => account.evaluate((el) => el === document.activeElement), 3000);

    // The same keys do act once Settings is gone, so the check above can't pass on a dead handler.
    // From the page, not the account button: there ↓ opens its menu.
    await account.evaluate((el) => (el as HTMLElement).blur());
    await L.keyboard.press("ArrowDown");
    await waitFor("ArrowDown opens the next tab", async () => (await open()) !== String(ids[0]), 5000);
    await L.keyboard.press("ControlOrMeta+a");
    const all = await rowCount(L);
    await waitFor("⌘A selects every row", async () => (await picked()).length === all, 5000);
    await L.keyboard.press("/");
    await waitFor("/ focuses the search", async () => (await focused()) && (await askedFocus()), 5000);
    // Leaves the two tabs selected and nothing open: in the full run, the check after this one starts from there.
    await search.evaluate((el) => (el as HTMLElement).blur());
    await L.locator("[data-browser-inspector]").getByRole("button", { name: "Close inspector" }).click();
    await clear.click();
    await selectTabs(L, ids);
    await waitFor("the two tabs selected again", async () => JSON.stringify(await picked()) === two);
    return `tabs ${ids.join(" and ")} selected and ${ids[0]} open, before and after; then ↓, ⌘A (${all} rows) and / work`;
  });
}

/** The Commands palette and the keys that act on selected tabs. Needs the tabs /a/11 and /a/12 open. */
async function commandKeys(ctx: BrowserContext, L: Page) {
  await check("⌘K opens one Commands palette with 0, 1 and 2 tabs selected; G and C run tab actions", async () => {
    await L.bringToFront();
    await L.getByRole("button", { name: "Clear selection" }).click({ timeout: 2000 }).catch(() => {});
    const palette = L.getByRole("dialog", { name: "Commands" });
    const dialogs = () => L.getByRole("dialog").count();
    const ids = [(await tabOf(ctx, "/a/11?"))!.id!, (await tabOf(ctx, "/a/12?"))!.id!];
    const picked = () => L.locator("[data-tab-id] button[role=checkbox][aria-checked=true]").count();
    const seen: string[] = [];
    for (const n of [0, 1, 2]) {
      if (n) await selectTabs(L, [ids[n - 1]!]);
      await L.keyboard.press("ControlOrMeta+k");
      await waitFor(`palette with ${n} selected`, async () => (await palette.isVisible()) && (await dialogs()) === 1);
      const open = palette.getByRole("option", { name: /^Open links…/ });
      const save = palette.getByRole("option", { name: /^Save to Library/ });
      assert(await open.isVisible(), "Open links missing");
      assert((await palette.getByRole("option", { name: /^Add links…/ }).count()) === 0, "Library's Add links offered in Browser");
      assert((await save.count()) === (n ? 1 : 0), `Save row with ${n} selected`);
      if (n === 2) assert(/2\/2/.test((await save.textContent()) ?? ""), "Save count");
      if (n !== 1) await shot(L, `fac184-palette-${n}-selected`);
      seen.push(`${n}: ${(await palette.getByRole("option").allTextContents()).length} rows`);
      await L.keyboard.press("Escape");
      await waitFor("closed", async () => !(await palette.isVisible()));
    }
    await L.keyboard.press("g");
    await waitFor("G opens the group picker", async () => (await palette.isVisible()) && (await palette.getByRole("option", { name: /New group/ }).isVisible()));
    await L.keyboard.press("Escape");
    await waitFor("closed", async () => !(await palette.isVisible()));
    await shot(L, "fac184-bar-2-selected");
    assert((await picked()) === 2, `${await picked()} of 2 tabs still selected after Escape closed the group picker`);
    const links = (await api<{ links: unknown[] }>("/library")).links.length;
    await L.keyboard.press("c");
    await waitFor("copied toast", async () => (await L.getByText("2 links copied").count()) > 0, 5000);
    assert((await api<{ links: unknown[] }>("/library")).links.length === links, "a key saved links");
    await L.keyboard.press("Escape");
    await waitFor("Escape with nothing open clears the selection", async () => (await picked()) === 0, 5000);
    return seen.join(" · ") + "; G → group picker, Escape keeps both selected; C → 2 copied, library unchanged; Escape clears the selection";
  });
}

/** Withdrawing consent on Connect. On its own profile, so it runs alone too (LINKLOG_BROWSER_ONLY=stop). */
async function stopReadingTabs() {
  await check("Stop reading tabs on Connect empties the extension's storage, Browser shows consent without a reload, and Accept connects again (FAC-361)", async () => {
    let context: BrowserContext | undefined, worker: Worker | undefined, linklog: Page | undefined, connect: Page | undefined;
    const visible = async (page: Page | undefined, selector: string) => page && page.locator(selector).isVisible();
    const listed = async (page: Page) => (await page.locator("main").innerText()).includes("/stop/0");
    const kept = (page: Page) => page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept === true);
    try {
      return await diagnosed(async (step, expect) => {
        step("Chromium starts with the extension");
        const fresh = await launch("stop", true, false);
        context = fresh.context;
        const sw = (worker = fresh.sw!);
        const stored = () =>
          sw.evaluate(async () => ({ session: await chrome.storage.session.get(null), local: await chrome.storage.local.get(null) }));
        const granted = () => sw.evaluate(async () => JSON.stringify(((await chrome.permissions.getAll()).origins ?? []).sort()));
        step("Browser asks for consent");
        await fresh.context.newPage().then((p) => p.goto(`${SITE}/stop/0`));
        const app = (linklog = await fresh.context.newPage());
        await app.goto(UI);
        await app.locator("aside").getByRole("button", { name: /^Browser/ }).click();
        await waitFor("consent card", async () => (await app.getByText("Not connected yet").count()) > 0, 15000);
        step("Connect asks for consent");
        const page = (connect = await fresh.context.newPage());
        await page.goto(new URL("/connect.html", sw.url()).href);
        await page.waitForSelector("#accept", { state: "visible" });
        step("Stop is hidden before Accept");
        expect(await page.locator("#stop").isHidden());
        step("the disclosure says Accept can be undone");
        expect((await page.locator("#consent").innerText()).includes("You can stop this any time on this page"));
        step("Accept shows the permissions card");
        await page.click("#accept");
        await page.waitForSelector("#permissions", { state: "visible" });
        step("Browser lists the tab after Accept");
        await waitFor("tabs listed after Accept", () => listed(app), 20000);
        step("Accept is stored");
        const accepted = await stored();
        expect(accepted.local.consent === true && Object.keys(accepted.session).length > 0);
        const sessionBefore = accepted.session.browserSessionId as string;
        const permissionsBefore = await granted();
        // This page must survive Stop: it is told through its bridge, not reloaded.
        await app.evaluate(() => ((window as unknown as { __kept: boolean }).__kept = true));
        await shot(page, "01i-connect-before-stop");

        step("Stop shows the consent card on Connect");
        await page.click("#stop");
        await page.waitForSelector("#consent", { state: "visible" });
        step("Stop hides the permissions card");
        expect(await page.locator("#permissions").isHidden());
        await shot(page, "01j-connect-after-stop");
        step("Browser shows consent again after Stop");
        await waitFor("Browser shows consent again", async () => (await app.getByText("Not connected yet").count()) > 0, 20000);
        step("Stop does not reload the Linklog page");
        expect(await kept(app));
        step("Browser lists no tab after Stop");
        expect((await rowCount(app)) === 0 && !(await listed(app)));
        await shot(app, "01k-browser-after-stop");
        // The bridge may reconnect and ask again; nothing is stored for it while consent is withdrawn.
        await Bun.sleep(1500);
        step("storage is empty after Stop");
        expect(JSON.stringify(await stored()) === JSON.stringify({ session: {}, local: {} }));
        step("Stop leaves the content access Chrome grants");
        expect((await granted()) === permissionsBefore);
        step("Accept again shows the permissions card");
        await page.click("#accept");
        await page.waitForSelector("#permissions", { state: "visible" });
        step("Browser lists the tab after Accept again");
        await waitFor("tabs listed after Accept again", async () => (await rowCount(app)) > 0 && (await listed(app)), 20000);
        step("Accept again is stored");
        const again = await stored();
        expect(again.local.consent === true);
        step("Accept again starts a new browser session");
        expect(typeof again.session.browserSessionId === "string" && again.session.browserSessionId !== sessionBefore);
        await shot(app, "01l-browser-after-accept-again");
        return `Stop: storage {session:{}, local:{}}, content access unchanged, Browser view back on consent without a reload; Accept again listed ${await rowCount(app)} rows in a new browser session`;
      }, {
        worker: async () => worker?.evaluate(() => true),
        consentStored: async () => worker?.evaluate(async () => (await chrome.storage.local.get("consent")).consent === true),
        localKeys: async () => worker?.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).length),
        sessionKeys: async () => worker?.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).length),
        connectedPages: async () => connect?.evaluate(async () => ((await chrome.runtime.sendMessage({ type: "status" })) as { connectedPages?: number } | null)?.connectedPages),
        connectConsent: () => visible(connect, "#consent"),
        connectPermissions: () => visible(connect, "#permissions"),
        connectError: () => visible(connect, "#error"),
        browserConsent: async () => linklog && (await linklog.getByText("Not connected yet").count()) > 0,
        browserRows: async () => linklog && rowCount(linklog),
        pageKept: async () => linklog && kept(linklog),
      });
    } finally {
      // What failed is already told; closing must not hang the run or replace it.
      await Promise.race([context?.close().catch(() => {}), Bun.sleep(10_000)]);
    }
  });
}

// ---------- run ----------
// Another worktree's run may hold the default ports. Stop before touching evidence; never kill it.
for (const [name, port, env] of [
  ["UI", UI_PORT, "TEST_UI_PORT"],
  ["API", API_PORT, "TEST_API_PORT"],
  ["fixture site", SITE_PORT, "TEST_SITE_PORT"],
  ["marked app", OTHER_APP_PORT, "TEST_OTHER_APP_PORT"],
] as const)
  if (await portInUse(port)) {
    console.error(`${name} port ${port} is already in use (another test:browser run?). Set ${env} to a free port.`);
    process.exit(1);
  }
if (!ONLY) await rm(EVIDENCE, { recursive: true, force: true });
await mkdir(EVIDENCE, { recursive: true });
section("Setup");
await buildAll();
const site = startSite();
const markedApp = startMarkedApp();

// D1 migration on existing data: apply 0001–0009, seed through the old schema, then 0010.
if (!ONLY) await check("0010 applies on a real local D1 with existing rows", async () => {
  const dir = resolve(OUT, "migration");
  await rm(dir, { recursive: true, force: true });
  await mkdir(resolve(dir, "old"), { recursive: true });
  const all = (await Array.fromAsync(new Bun.Glob("*.sql").scan(resolve(ROOT, "migrations")))).sort();
  for (const f of all.filter((f) => f < "0010")) await Bun.write(resolve(dir, "old", f), Bun.file(resolve(ROOT, "migrations", f)));
  const cfg = (migrations: string) =>
    JSON.stringify({ name: "mig", main: resolve(ROOT, "worker/index.ts"), compatibility_date: "2026-09-21", d1_databases: [{ binding: "DB", database_name: "linklog", database_id: "00000000-0000-0000-0000-000000000001", migrations_dir: migrations }] });
  await writeFile(resolve(dir, "old.jsonc"), cfg(resolve(dir, "old")));
  await writeFile(resolve(dir, "new.jsonc"), cfg(resolve(ROOT, "migrations")));
  const wr = async (args: string[]) => {
    const p = Bun.spawn(["bunx", "wrangler", ...args, "--local", "--persist-to", resolve(dir, "state")], { cwd: ROOT, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...WRANGLER_OFFLINE, CI: "1" } });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) throw new Error(out + (await new Response(p.stderr).text()));
    return out;
  };
  await wr(["d1", "migrations", "apply", "linklog", "-c", resolve(dir, "old.jsonc")]);
  await wr(["d1", "execute", "linklog", "-c", resolve(dir, "old.jsonc"), "--command",
    "INSERT INTO links(id,original_url,url,domain,title,created_at) VALUES('l1','https://a.example/','https://a.example/','a.example','A','t'); INSERT INTO batches(id,kind,config,created_at) VALUES('b1','lens','{}','t'); INSERT INTO jobs(id,batch_id,link_id,status,created_at) VALUES('j1','b1','l1','done','t'),('j2','b1','l1','running','t'); INSERT INTO usage_events(id,batch_id,job_id,link_id,provider,service,operation,status,created_at) VALUES('u1','b1','j1','l1','typesafe','jev','classify','done','t'); INSERT INTO provider_leases(job_id,expires_at,pool) VALUES('j2',1,'jev');"]);
  await wr(["d1", "migrations", "apply", "linklog", "-c", resolve(dir, "new.jsonc")]);
  const out = await wr(["d1", "execute", "linklog", "-c", resolve(dir, "new.jsonc"), "--json", "--command",
    "SELECT (SELECT count(*) FROM links) links,(SELECT count(*) FROM jobs) jobs,(SELECT job_id FROM usage_events WHERE id='u1') usage_job,(SELECT count(*) FROM provider_leases) leases,(SELECT count(*) FROM browser_targets) targets"]);
  const row = JSON.parse(out)[0].results[0];
  assert(row.links === 1 && row.jobs === 2 && row.usage_job === "j1" && row.leases === 1 && row.targets === 0, JSON.stringify(row));
  return `links 1, jobs 2, usage_events.job_id kept (${row.usage_job}), leases 1`;
});

const dev = await startApi();

/** Writes the evidence for the checks that ran and exits with their verdict. */
async function finish(name: string, close: () => Promise<unknown>) {
  meta.finishedAt = new Date().toISOString();
  try { meta.providerCalls = jevCalls(); } catch { meta.providerCalls = null; }
  await writeFile(resolve(EVIDENCE, `${name}.json`), JSON.stringify({ meta, checks }, null, 2));
  const md = [
    `# Browser integration run`,
    ``,
    `- Chromium: ${meta.browser ?? meta.sleepingBrowser}`,
    `- Extension: ${meta.extensionId ?? (meta.sleepingExtension as { id: string } | undefined)?.id} v${meta.extensionVersion ?? (meta.sleepingExtension as { version: string } | undefined)?.version}`,
    `- Build: ${meta.build}`,
    `- Started: ${meta.startedAt} · finished: ${meta.finishedAt}`,
    `- Fixture Jev calls (mock provider, not paid): ${meta.providerCalls}`,
    ...(meta.queue ? [`- ${QUEUE_LABEL}: ${JSON.stringify(meta.queue)}`] : []),
    ``,
    `| Area | Check | Result | Detail |`,
    `| --- | --- | --- | --- |`,
    ...checks.map((c) => `| ${c.area} | ${c.name} | ${c.ok ? "pass" : "**FAIL**"} | ${c.detail.replaceAll("|", "\\|")} |`),
    ``,
  ].join("\n");
  await writeFile(resolve(EVIDENCE, `${name}.md`), md);
  await close().catch(() => {});
  dev.kill();
  site.stop();
  markedApp.stop();
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed. Evidence: ${EVIDENCE}`);
  process.exit(failed.length ? 1 : 0);
}
/** A re-evaluation of more tabs than one request takes, with room for some of them: no tab runs, and Browser says why. */
async function lensOverPlan(ctx: BrowserContext, L: Page, windowId: number) {
  const used = async () => (await api<{ plan: { limits: { meter: string; used: number }[] } }>("/usage/summary")).plan.limits.find((l) => l.meter === "lenses")!.used;
  await createTabs(ctx, windowId, Array.from({ length: 25 }, (_, i) => art(i, "jev:yes")));
  await waitFor("25 tabs listed", async () => (await rowCount(L)) >= 25, 60000);
  const definition = { type: "noul", question: "Is this page relevant?", options: [], levels: [], criteria: { yes: "", no: "" } } as const;
  const lens = await createLens({ name: "Plan", type: definition.type, question: definition.question });
  // Uses most of Free's 200 evaluations through the API, as another browser of the same account would.
  const { libraryId } = await api<{ libraryId: string }>("/browser/catalog");
  for (const n of [100, 55])
    await api("/browser/evaluations", "POST", {
      requestId: crypto.randomUUID(), libraryId, sessionId: "elsewhere", kind: "lens", lens: { id: lens.id, fingerprint: lensFingerprint(definition as never) },
      targets: Array.from({ length: n }, (_, i) => ({ targetKey: `${n}-${i}`, url: `${SITE}/a/${i}`, title: "x", capture: { source: "dom", capturedAt: new Date().toISOString(), completeness: "complete", reasons: [], facts: [], markdown: "x" } })),
    });
  await L.reload();
  await L.locator("aside").getByRole("button", { name: /^Browser/ }).click();
  await waitFor("the tabs after the reload", async () => (await rowCount(L)) >= 25, 30000);
  await toggleLens(L, "Plan");
  const answered = () => L.locator(`[data-lens-cell="${lens.id}"]`, { hasText: /Yes|No|Unsure/ }).count();
  await waitFor("every tab answered", async () => (await answered()) >= 25, 60000);
  const tabs = await answered();
  await check("Re-evaluating a window that does not fit on the plan evaluates no tab, and keeps every answer, and says how many fit", async () => {
    const before = await used();
    assert(before < 200 && before + tabs > 200, `${before} used and ${tabs} tabs do not reach the limit in part`);
    await L.locator(`[data-lens-filter="${lens.id}"]`).getByRole("button", { name: /options/ }).click();
    await L.getByRole("menuitem", { name: "Re-evaluate this window" }).click();
    const banner = L.getByText(new RegExp(`This needs ${tabs} lens evaluations and your plan has ${200 - before} left until .*Nothing was started`));
    await banner.waitFor({ timeout: 20000 });
    await Bun.sleep(3000);
    assert((await used()) === before, `${before} used before, ${await used()} after`);
    assert((await answered()) === tabs, `${tabs} answers before, ${await answered()} after`);
    await shot(L, "fac176-lens-over-plan");
    return `${tabs} tabs, ${200 - before} evaluations left`;
  });
  await check("See usage on that message opens Usage, and the message is gone afterwards", async () => {
    await L.getByRole("button", { name: "See usage" }).click();
    const settings = L.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("heading", { name: "Your plan: Free" }).waitFor({ timeout: 10000 });
    await L.keyboard.press("Escape");
    await waitFor("Settings closed", async () => !(await settings.isVisible()));
    assert(!(await L.getByText(/Nothing was started/).isVisible()), "the message is still there");
  });
}
const QUEUE_LABEL = "Load content queue";
meta.build = (await Bun.$`git -C ${ROOT} rev-parse --short HEAD`.text()).trim() + ((await Bun.$`git -C ${ROOT} status --porcelain -- apps packages src`.text()).trim() ? " + uncommitted changes" : "");

/** An error thrown outside `check()` is a failed check: `finish()` must not report the run as passed. */
function crashed(what: string, error: unknown) {
  const detail = ((error as Error)?.message ?? String(error)).slice(0, 400);
  checks.push({ area, name: `${what} ran to the end`, ok: false, detail, ms: 0 });
  console.log(`  ✗ ${what} crashed — ${detail}`);
}

/** The native Sleeping-tab lane, with a live session for the run account (the full run signs it out). */
async function sleepingLane(only?: "queue") {
  try {
    await signInRunAccount();
    await sleepingChecks({ check, assert, section, evidence: EVIDENCE, meta }, only);
  } catch (error) {
    crashed("native Sleeping-tab lane", error);
  }
}

if (ONLY === "sleeping" || ONLY === "queue") {
  try {
    await sleepingLane(ONLY === "queue" ? "queue" : undefined);
  } finally {
    await finish(`${ONLY}-run`, async () => {});
  }
}

const A = await launch("A");
const ctx = A.context;
const extensionId = new URL((await sw(ctx)).url()).host;
const manifest = await Bun.file(resolve(EXTENSION, "manifest.json")).json();
Object.assign(meta, { browser: A.version, extensionId, extensionVersion: manifest.version, manifest, ui: UI, site: SITE });
console.log(`  Chromium ${A.version} · extension ${extensionId} v${manifest.version}`);

if (ONLY === "settings") {
  section("Settings over Browser");
  try {
    const L = await openLinklog(ctx, "S");
    home = L;
    await settingsKeys(ctx, L, (await tabOf(ctx, "p=S"))!.windowId);
  } catch (error) {
    crashed("Settings over Browser", error);
  } finally {
    await finish("settings-run", () => ctx.close());
  }
}

if (ONLY === "commands") {
  section("Commands and Open links");
  try {
    const L = await openLinklog(ctx, "K");
    home = L;
    for (const id of await createTabs(ctx, (await tabOf(ctx, "p=K"))!.windowId, [art(11, "jev:no"), art(12, "jev:no")]))
      await L.locator(`[data-tab-id="${id}"]`).waitFor({ timeout: 20000 });
    await commandKeys(ctx, L);
  } catch (error) {
    crashed("Commands in Browser", error);
  } finally {
    await finish("commands-run", () => ctx.close());
  }
}

if (ONLY === "plan") {
  section("Plan limits in Browser");
  try {
    const L = await openLinklog(ctx, "P");
    home = L;
    await lensOverPlan(ctx, L, (await tabOf(ctx, "p=P"))!.windowId);
  } catch (error) {
    crashed("Plan limits in Browser", error);
  } finally {
    await finish("plan-run", () => ctx.close());
  }
}

if (ONLY === "stop") {
  section("Stop reading tabs");
  await stopReadingTabs();
  await finish("stop-run", () => ctx.close());
}

try {
  section("Connection");
  await check("without the extension Browser shows connect/install steps", async () => {
    const plain = await launch("plain", false);
    try {
      const page = await plain.context.newPage();
      await page.goto(UI);
      await page.locator("aside").getByRole("button", { name: /^Browser/ }).click();
      await waitFor("connect card", async () => (await page.getByText("Connect the Linklog extension").count()) > 0, 15000);
      await shot(page, "01-no-extension");
    } finally {
      await plain.context.close();
    }
  });

  await check("before Accept on Connect the extension stores nothing; after it Browser lists the tabs without a reload", async () => {
    const fresh = await launch("consent", true, false);
    try {
      const stored = () =>
        fresh.sw!.evaluate(async () => ({ session: await chrome.storage.session.get(null), local: await chrome.storage.local.get(null) }));
      const page = await fresh.context.newPage();
      await page.goto(`${SITE}/consent/0`);
      const linklog = await fresh.context.newPage();
      await linklog.goto(UI);
      await linklog.locator("aside").getByRole("button", { name: /^Browser/ }).click();
      await waitFor("consent card", async () => (await linklog.getByText("Not connected yet").count()) > 0, 15000);
      await shot(linklog, "01b-consent-required");
      const before = await stored();
      assert(JSON.stringify(before) === JSON.stringify({ session: {}, local: {} }), `storage before Accept: ${JSON.stringify(before)}`);
      const opened = fresh.context.waitForEvent("page", { predicate: (p) => p.url().endsWith("/connect.html"), timeout: 10000 });
      await linklog.getByRole("button", { name: "Open Connect page" }).click();
      const connect = await opened;
      await connect.waitForSelector("#accept", { state: "visible" });
      await shot(connect, "01c-connect-before-accept");
      await connect.click("#accept");
      await connect.waitForSelector("#permissions", { state: "visible" });
      await shot(connect, "01d-connect-after-accept");
      await waitFor("tabs listed after Accept", async () => (await rowCount(linklog)) > 0, 20000);
      const text = await linklog.locator("main").innerText();
      assert(text.includes("/consent/0"), "the fixture tab is not listed after Accept");
      await shot(linklog, "01e-consent-accepted");
      const after = await stored();
      assert(after.local.consent === true, `consent flag after Accept: ${JSON.stringify(after.local)}`);
      return `before: ${JSON.stringify(before)}; after: ${await rowCount(linklog)} rows, local keys ${Object.keys(after.local).join(", ")}`;
    } finally {
      await fresh.context.close();
    }
  });

  await stopReadingTabs();

  await check("a start that fails shows an error on Connect instead of a blank page, and the next Linklog page recovers (FAC-417)", async () => {
    const fresh = await launch("start-failed", true, false);
    try {
      const connect = await fresh.context.newPage();
      await connect.goto(new URL("/connect.html", fresh.sw!.url()).href);
      await connect.waitForSelector("#accept", { state: "visible" });
      // The window read the start makes fails once, as a storage error would.
      await fresh.sw!.evaluate(() => {
        const query = chrome.tabs.query.bind(chrome.tabs);
        let failed = false;
        chrome.tabs.query = ((...args: Parameters<typeof query>) => (failed ? query(...args) : ((failed = true), Promise.reject(new Error("boom"))))) as typeof chrome.tabs.query;
      });
      await connect.click("#accept");
      // Accepting with no Linklog page open starts nothing, so nothing has failed yet (FAC-414).
      await connect.waitForSelector("#permissions", { state: "visible" });
      assert(await connect.locator("#error").isHidden(), "Connect shows an error before any Linklog page started the extension");
      // The first Linklog page starts it, and that start fails.
      const linklog = await fresh.context.newPage();
      await linklog.goto(UI);
      await linklog.locator("aside").getByRole("button", { name: /^Browser/ }).click();
      await waitFor("the error card", async () => {
        await connect.reload();
        await connect.waitForSelector("#error:not(.hidden), #permissions:not(.hidden)");
        return connect.locator("#error").isVisible();
      }, 20000);
      assert(await connect.locator("#consent").isHidden(), "the consent card is still shown after Accept");
      assert(await connect.locator("#permissions").isHidden(), "the permissions card is shown while the extension isn't running");
      await shot(connect, "01f-connect-start-failed");
      // The retry waits a moment after a failure so a burst of tab events doesn't hit storage each time.
      await Bun.sleep(2200);
      await linklog.reload();
      await linklog.locator("aside").getByRole("button", { name: /^Browser/ }).click();
      await waitFor("the permissions card again", async () => {
        await connect.reload();
        await connect.waitForSelector("#error:not(.hidden), #permissions:not(.hidden)");
        return connect.locator("#permissions").isVisible();
      }, 20000);
      assert(await connect.locator("#error").isHidden(), "the error is still shown after the retry succeeded");
      await shot(connect, "01g-connect-start-recovered");
      return "init failed once when the first Linklog page opened: Connect showed the error card, then the permissions card after Linklog reconnected";
    } finally {
      await fresh.context.close();
    }
  });

  await check("with Linklog closed the extension reads nothing; opening it lists the tabs again without a reload (FAC-414)", async () => {
    const fresh = await launch("closed");
    try {
      const sw = fresh.sw!;
      await fresh.context.newPage().then((p) => p.goto(`${SITE}/closed/0`));
      const linklog = await fresh.context.newPage();
      await linklog.goto(UI);
      await linklog.locator("aside").getByRole("button", { name: /^Browser/ }).click();
      await waitFor("the fixture tab", async () => (await linklog.locator("main").innerText()).includes("/closed/0"), 20000);
      await linklog.close();
      // Connect asks the background how many Linklog pages are connected.
      const connect = await fresh.context.newPage();
      await connect.goto(new URL("/connect.html", sw.url()).href);
      const connected = () => connect.evaluate(async () => ((await chrome.runtime.sendMessage({ type: "status" })) as { connectedPages: number }).connectedPages);
      await waitFor("the bridge closed", async () => (await connected()) === 0, 10000);
      const stored = () => sw.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)));
      const before = await stored();
      await sw.evaluate(() => {
        const g = globalThis as unknown as { __reads: number };
        g.__reads = 0;
        for (const area of [chrome.tabs, chrome.tabGroups]) {
          const query = area.query.bind(area) as (q: object) => Promise<unknown>;
          (area as { query: unknown }).query = (q: object) => (g.__reads++, query(q));
        }
      });
      // Tabs open, navigate, group and close while no Linklog page is open.
      await sw.evaluate(async (site: string) => {
        const open = await chrome.tabs.create({ url: `${site}/closed/1`, active: false });
        await new Promise((done) => setTimeout(done, 1000));
        await chrome.tabs.update(open.id!, { url: `${site}/closed/2` });
        await new Promise((done) => setTimeout(done, 1000));
        const group = await chrome.tabs.group({ tabIds: [open.id!] });
        await chrome.tabGroups.update(group, { title: "closed" });
        await new Promise((done) => setTimeout(done, 1000));
      }, SITE);
      const reads = await sw.evaluate(() => (globalThis as unknown as { __reads?: number }).__reads);
      assert(reads === 0, `${reads} tab or group reads while Linklog was closed (undefined means the worker restarted)`);
      assert((await stored()) === before, "session storage changed while Linklog was closed");
      const again = await fresh.context.newPage();
      await again.goto(UI);
      await again.locator("aside").getByRole("button", { name: /^Browser/ }).click();
      await waitFor("the tab opened while closed", async () => (await again.locator("main").innerText()).includes("/closed/2"), 20000);
      const text = await again.locator("main").innerText();
      assert(text.includes("/closed/0") && !text.includes("/closed/1"), "the list doesn't match the open tabs");
      await shot(again, "01h-reopened-after-closed");
      return "0 tab or group reads and no storage write while closed; reopening listed the new tab without a reload";
    } finally {
      await fresh.context.close();
    }
  });

  const L1 = await openLinklog(ctx, "L1");
  home = L1;
  const l1Tab = (await tabOf(ctx, "p=L1"))!;
  const W1 = l1Tab.windowId;
  // Start from a clean window: close the initial blank tab and the welcome page.
  await inSw(ctx, async (keep: number) => {
    for (const t of await chrome.tabs.query({})) if (t.id !== keep) await chrome.tabs.remove(t.id!);
  }, l1Tab.id!);
  const W2 = await inSw(ctx, async (urls: string[]) => (await chrome.windows.create({ url: urls, focused: false }))!.id!, [0, 1, 2].map((i) => `${SITE}/w2/${i}`));
  // Tab 0 answers slowly, so a run over the window stays active long enough to watch it in Activity.
  const w1Ids = await createTabs(ctx, W1, Array.from({ length: 20 }, (_, i) => art(i, i === 0 ? "jev:slow=3000 jev:yes" : i % 2 ? "jev:no" : "jev:yes")));
  await check("lists only the tabs of Linklog's window (20 here, 3 in the other window)", async () => {
    await waitFor("20 rows", async () => (await rowCount(L1)) === 20, 20000);
    const text = await L1.locator("main").innerText();
    assert(!text.includes("/w2/"), "window 2 tabs leaked into window 1");
    return `window ${W1}: 20 rows; window ${W2} tabs hidden`;
  });

  section("Lenses and cache");
  const linksBefore = (await api<{ links: unknown[] }>("/library")).links.length;
  const lensA = await createLens({ name: "Relevant", type: "noul", question: "Is this page relevant to my research?" });
  const lensB = await createLens({
    name: "Kind",
    type: "choice",
    question: "What kind of page is this?",
    options: [
      { key: "article", label: "Article", description: "" },
      { key: "reference", label: "Reference", description: "" },
    ],
  });
  await L1.reload();
  await L1.locator("aside").getByRole("button", { name: /^Browser/ }).click();
  let activation: Feedback | null = null;
  let live = "";
  await check("activating lens A evaluates all 20 tabs once", async () => {
    // An activation covers the tabs that are readable when it happens: wait until every row shows its preview.
    await waitFor("20 readable rows", async () => (await L1.locator("[data-tab-id]", { hasText: "Fixture page" }).count()) === 20, 20000);
    const feedback = await recordFeedback(L1);
    await toggleLens(L1, "Relevant");
    live = await activeActivityRow(L1, /^Browser lens: Relevant/);
    await settle(ctx, lensA.id, 20);
    const n = jevCalls();
    assert(n === 20, `expected 20 provider calls, got ${n}`);
    await waitFor("verdicts in rows", async () => (await L1.locator("[data-tab-id]", { hasText: /Yes|No/ }).count()) === 20);
    await shot(L1, "02-lens-active");
    await waitFor("completion toast", async () => (await L1.locator("[data-sonner-toast]", { hasText: "Lens applied to 20 tabs" }).count()) > 0, 10000);
    activation = await feedback();
    return "20 Jev calls (fixture provider)";
  });
  await check("activating lens A shows its run live: sidebar indicator, one progress toast, Activity row (no reload)", async () => {
    assert(activation, "activation not recorded");
    const running = activation.sidebar.filter((t) => /^Activity: running/.test(t));
    assert(running.length > 0, `sidebar never showed running work: ${JSON.stringify(activation.sidebar)}`);
    const progress = toastsMatching(activation.toasts, /Applying lens to 20 tabs/);
    assert(progress.length === 1, `expected 1 progress toast, got ${progress.length}: ${JSON.stringify(activation.toasts)}`);
    const done = toastsMatching(activation.toasts, /Lens applied to 20 tabs/);
    assert(done.length === 1, `expected 1 completion toast, got ${done.length}: ${JSON.stringify(activation.toasts)}`);
    // The toast and Activity's run count; the sidebar says only that something runs.
    const progressed = progress[0]!.map((t) => /(\d+) of 20/.exec(t)).find((m) => m && Number(m[1]) < 20);
    assert(progressed, `the progress toast never showed "N of 20": ${JSON.stringify(progress[0])}`);
    assert(running.every((t) => !/\d/.test(t)), `the sidebar counts: ${JSON.stringify(running)}`);
    assert(/\d+ of 20/.test(live), `Activity's run doesn't say how much is done: ${JSON.stringify(live)}`);
    const rows = await activityRows(L1, /^Browser lens: Relevant/);
    assert(rows === 1, `expected 1 "Browser lens: Relevant" row in Activity, got ${rows}`);
    return `sidebar ${running[0]}; toast ${progress[0]!.join(" → ")}; toast progress while running: ${progressed[0]}`;
  });
  await check("toggling lens A off and on reuses results (0 new calls)", async () => {
    await toggleLens(L1, "Relevant");
    await Bun.sleep(800);
    await toggleLens(L1, "Relevant");
    await Bun.sleep(3000);
    const n = jevCalls();
    assert(n === 20, `calls changed to ${n}`);
    assert((await cacheStats(ctx, lensA.id)).done === 20, "results lost");
  });
  const automatic = await recordFeedback(L1);
  const extraIds = await createTabs(ctx, W1, [art(20, "jev:yes"), art(21, "jev:no"), art(22, "jev:yes")]);
  await check("3 new tabs with A active: only the 3 missing are evaluated; inactive B waits", async () => {
    await settle(ctx, lensA.id, 23);
    await Bun.sleep(1500);
    const n = jevCalls();
    assert(n === 23, `expected 23 calls, got ${n}`);
    assert((await cacheStats(ctx, lensB.id)).done === 0, "lens B ran while inactive");
    return "20 reused + 3 new = 23 calls";
  });
  await check("automatic evaluation of new tabs shows no toast, but its batch appears in Activity", async () => {
    const { toasts } = await automatic();
    const lensToasts = toastsMatching(toasts, /Applying lens|Lens applied/);
    assert(lensToasts.length === 0, `automatic run toasted: ${JSON.stringify(lensToasts)}`);
    const rows = await activityRows(L1, /^Browser lens: Relevant/);
    assert(rows === 2, `expected 2 "Browser lens: Relevant" rows (activation + new tabs), got ${rows}`);
    return "0 toasts; Activity lists the automatic batch";
  });
  await check("filters narrow the list, never the evaluation scope", async () => {
    await L1.locator(`[data-lens-filter="${lensA.id}"] button[aria-pressed]`, { hasText: "Yes" }).click();
    await waitFor("12 yes rows", async () => (await rowCount(L1)) === 12);
    await createTabs(ctx, W1, [art(23, "jev:no")]);
    await settle(ctx, lensA.id, 24);
    assert((await rowCount(L1)) === 12, "filtered list changed for a No tab");
    await L1.locator(`[data-lens-filter="${lensA.id}"] button[aria-pressed]`, { hasText: "No" }).click();
    await waitFor("24 rows (Yes OR No)", async () => (await rowCount(L1)) === 24);
    await L1.locator(`[data-lens-filter="${lensA.id}"] button[aria-pressed]`, { hasText: "Yes" }).click();
    await waitFor("12 No rows", async () => (await rowCount(L1)) === 12);
    await shot(L1, "03-filter-no");
    await L1.locator(`[data-lens-filter="${lensA.id}"] button[aria-pressed]`, { hasText: "No" }).click();
    return "Yes → 12 rows; new No tab still evaluated (24 done); inverse No filter → 12";
  });
  await check("two active lenses: AND across lenses, OR within a lens", async () => {
    await toggleLens(L1, "Kind");
    await settle(ctx, lensB.id, 24);
    const n = jevCalls();
    assert(n === 48, `expected 48 calls, got ${n}`);
    await L1.locator(`[data-lens-filter="${lensA.id}"] button[aria-pressed]`, { hasText: "Yes" }).click();
    await L1.locator(`[data-lens-filter="${lensB.id}"] button[aria-pressed]`, { hasText: "Article" }).click();
    const expected = await L1.evaluate(() => document.querySelectorAll("[data-tab-id]").length);
    const combined = await rowCount(L1);
    await L1.locator(`[data-lens-filter="${lensB.id}"] button[aria-pressed]`, { hasText: "Reference" }).click();
    const either = await rowCount(L1);
    await shot(L1, "04-two-lenses-filters");
    // "Pick one" always includes the automatic "Other" option; all three together = every Yes row.
    await L1.locator(`[data-lens-filter="${lensB.id}"] button[aria-pressed]`, { hasText: "Other" }).click();
    const all = await rowCount(L1);
    assert(all === 12, `Yes AND (Article OR Reference OR Other) should be 12, got ${all}`);
    assert(combined <= either && either <= all && expected === combined, "AND/OR filter mismatch");
    await L1.getByRole("button", { name: "Clear", exact: true }).click();
    return `Yes∧Article = ${combined}; Yes∧(Article∨Reference) = ${either}; Yes∧(any option) = 12`;
  });
  await check("classifying tabs never creates saved links", async () => {
    const after = (await api<{ links: unknown[] }>("/library")).links.length;
    assert(after === linksBefore, `links changed ${linksBefore} → ${after}`);
    return `${after} links before and after 48 evaluations`;
  });

  section("Lifecycle and recovery");
  await check("closing and reopening Linklog keeps done results (0 new calls)", async () => {
    await L1.close();
    const again = await openLinklog(ctx, "L1", W1);
    home = again;
    await waitFor("verdicts back", async () => (await again.locator("[data-tab-id]", { hasText: /Yes|No/ }).count()) === 24);
    assert(jevCalls() === 48, "calls changed");
  });
  let L = ctx.pages().find((p) => p.url().includes("p=L1"))!;
  home = L;
  await check("real service-worker suspension keeps session and results", async () => {
    const before = await inSw(ctx, async () => (await chrome.storage.session.get("browserSessionId")).browserSessionId as string, 0);
    await L.close();
    // An in-memory marker proves the worker really restarts (only storage.session survives).
    await inSw(ctx, async () => void ((globalThis as { __probe?: string }).__probe = "before-stop"), 0);
    const cdp = await ctx.newCDPSession(ctx.pages()[0]!);
    const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos: { type: string; url: string; targetId: string }[] };
    const target = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extensionId))!;
    await cdp.send("Target.closeTarget", { targetId: target.targetId });
    await Bun.sleep(1000);
    L = await openLinklog(ctx, "L1", W1);
    home = L;
    await waitFor("verdicts back", async () => (await L.locator("[data-tab-id]", { hasText: /Yes|No/ }).count()) === 24, 20000);
    const after = await inSw(ctx, async () => (await chrome.storage.session.get("browserSessionId")).browserSessionId as string, 0);
    const probe = await inSw(ctx, async () => (globalThis as { __probe?: string }).__probe ?? "fresh", 0);
    assert(probe === "fresh", "the service worker was not restarted");
    assert(before === after, "browserSessionId changed");
    assert(jevCalls() === 48, "calls changed");
    return `worker stopped and restarted; session ${after.slice(0, 8)}… unchanged; 0 new calls`;
  });
  await check("API outage: stored answers stay visible, nothing is emptied", async () => {
    await L.route("**/api/**", (route) => route.abort());
    await createTabs(ctx, W1, [art(30, "jev:yes")]);
    await waitFor("offline banner", async () => (await L.getByText(/local API is unavailable/).count()) > 0, 20000);
    assert((await L.locator("[data-tab-id]", { hasText: /Yes|No/ }).count()) >= 24, "results disappeared");
    await shot(L, "05-api-offline");
    await L.unroute("**/api/**");
    await settle(ctx, lensA.id, 25, 60000);
    await settle(ctx, lensB.id, 25, 60000);
    const n = jevCalls();
    assert(n === 50, `expected 50 calls after recovery, got ${n}`);
    return "banner shown; recovered by request id; 2 new calls (A, B) for the new tab";
  });
  await check("response lost after the POST was accepted: same job, no duplicate", async () => {
    let dropped = 0;
    await L.route("**/api/browser/evaluations", async (route) => {
      if (route.request().method() === "POST" && dropped < 2) {
        dropped++;
        await route.fetch(); // the backend accepts it…
        await route.abort(); // …but the page never sees the answer
      } else await route.continue();
    });
    const batchesBefore = (await api<{ batches: { kind: string }[] }>("/library")).batches.filter((b) => b.kind === "browser-lens").length;
    await createTabs(ctx, W1, [art(31, "jev:no")]);
    await settle(ctx, lensA.id, 26, 60000);
    await settle(ctx, lensB.id, 26, 60000);
    await L.unroute("**/api/browser/evaluations");
    const batchesAfter = (await api<{ batches: { kind: string }[] }>("/library")).batches.filter((b) => b.kind === "browser-lens").length;
    const n = jevCalls();
    assert(dropped === 2, `dropped ${dropped}`);
    assert(n === 52, `expected 52 calls, got ${n}`);
    assert(batchesAfter - batchesBefore === 2, `expected 2 new batches, got ${batchesAfter - batchesBefore}`);
    return "2 responses dropped; reconciled by GET; 2 batches, 2 calls";
  });
  await check("queue redelivery / recovery sweeps don't repeat evaluations; polling stays calm", async () => {
    // Status polls while jobs are queued/running: one per pending request every ~1.5 s,
    // not a tight loop driven by "results changed" echoes.
    let polls = 0;
    const count = (r: { method: () => string; url: () => string }) => {
      if (r.method() === "GET" && /\/api\/browser\/evaluations\/[^/]+$/.test(r.url())) polls++;
    };
    L.on("request", count);
    const started = Date.now();
    await createTabs(ctx, W1, [art(32, "jev:slow=2500 jev:yes"), art(33, "jev:slow=2500 jev:no")]);
    for (let i = 0; i < 4; i++) {
      await fetch(`http://127.0.0.1:${API_PORT}/cdn-cgi/local/scheduled`).catch(() => {});
      await Bun.sleep(700);
    }
    await settle(ctx, lensA.id, 28, 60000);
    await settle(ctx, lensB.id, 28, 60000);
    L.off("request", count);
    const seconds = (Date.now() - started) / 1000;
    const n = jevCalls();
    assert(n === 56, `expected 56, got ${n}`);
    // At most 2 requests (one per lens) polled every 1.5 s, plus the immediate polls after each submit.
    assert(polls / seconds < 4, `${polls} status polls in ${seconds.toFixed(1)} s`);
    return `4 recovery sweeps during running jobs; 4 calls for 2 tabs × 2 lenses; ${polls} status polls in ${seconds.toFixed(1)} s`;
  });

  section("Identity and invalidation");
  await check("closing and reopening the same URL is a new tab instance", async () => {
    const t = (await tabOf(ctx, "/a/0?"))!;
    const before = await L.locator(`[data-tab-id="${t.id}"]`).count();
    const oldInstance = await inSw(ctx, async () => (await chrome.storage.session.get("instances")).instances as Record<string, any>, 0);
    await inSw(ctx, async (id: number) => chrome.tabs.remove(id), t.id!);
    const [newId] = await createTabs(ctx, W1, [t.url!]);
    // The background applies tab events one at a time (FAC-414), so the new tab's instance appears a moment later.
    const inst = await waitFor("the new tab's instance", async () => {
      const all = await inSw(ctx, async () => (await chrome.storage.session.get("instances")).instances as Record<string, any>, 0);
      return all[String(newId)] ? all : null;
    });
    assert(before === 1, "row missing");
    assert(inst[String(newId)].tabInstanceId !== oldInstance[String(t.id)].tabInstanceId, "instance reused");
    await settle(ctx, lensA.id, 28);
    await settle(ctx, lensB.id, 28);
    const n = jevCalls();
    assert(n === 58, `expected 58, got ${n}`);
    return "new tabInstanceId; re-evaluated (2 calls)";
  });
  await check("navigation invalidates; hash change doesn't; SPA pushState does", async () => {
    const t = (await tabOf(ctx, "/a/1?"))!;
    const page = ctx.pages().find((p) => p.url().includes("/a/1?"))!;
    await page.evaluate(() => (location.hash = "#section"));
    await Bun.sleep(2500);
    assert(jevCalls() === 58, "hash change re-evaluated");
    await page.evaluate(() => history.pushState({}, "", "/spa/next?m=jev:yes"));
    await waitFor("revision bump", async () => {
      const i = await inSw(ctx, async () => (await chrome.storage.session.get("instances")).instances as Record<string, any>, 0);
      return i[String(t.id)].documentRevision === 1;
    });
    await settle(ctx, lensA.id, 28);
    await settle(ctx, lensB.id, 28);
    await waitFor("2 calls", async () => jevCalls() === 60);
    await inSw(ctx, async ({ id, url }: { id: number; url: string }) => chrome.tabs.update(id, { url }), { id: t.id!, url: `${SITE}/a/99?m=jev:no` });
    await waitFor("2 more calls", async () => jevCalls() === 62, 30000);
    return "hash: 0 calls; pushState: 2; full navigation: 2";
  });
  await check("editing a lens: threshold reuses answers, a new question re-evaluates", async () => {
    const full = (await api<{ lenses: any[] }>("/library")).lenses.find((l) => l.id === lensA.id);
    await api(`/lenses/${lensA.id}`, "PATCH", { ...full, threshold: 0.6 });
    await L.reload();
    await L.locator("aside").getByRole("button", { name: /^Browser/ }).click();
    await Bun.sleep(3000);
    assert(jevCalls() === 62, "threshold change re-evaluated");
    await api(`/lenses/${lensA.id}`, "PATCH", { ...full, question: "Is this page relevant to my thesis?" });
    await L.reload();
    await L.locator("aside").getByRole("button", { name: /^Browser/ }).click();
    const tabs = await rowCount(L);
    await waitFor("re-evaluated", async () => jevCalls() === 62 + tabs, 60000);
    return `threshold: 0 calls; question: ${tabs} calls (one per tab)`;
  });
  await check("Re-evaluate this window runs every readable tab exactly once", async () => {
    // Tabs with a current answer for lens A (the cache also keeps answers of its old question).
    const answered = () => L.locator(`[data-lens-cell="${lensA.id}"]`, { hasText: /Yes|No|Unsure/ }).count();
    // Results reload after the question edit: wait until every lens-A cell settled.
    const pending = () => L.locator(`[data-lens-cell="${lensA.id}"]`, { hasText: /Waiting|Queued|Evaluating/ }).count();
    await waitFor("lens A settled", async () => (await pending()) === 0 && (await answered()) > 0, 30000);
    const readable = await answered();
    const n = jevCalls();
    const feedback = await recordFeedback(L);
    await L.locator(`[data-lens-filter="${lensA.id}"]`).getByRole("button", { name: /options/ }).click();
    await L.getByRole("menuitem", { name: "Re-evaluate this window" }).click();
    await waitFor("re-evaluated", async () => jevCalls() >= n + readable, 60000);
    await waitFor("answers back", async () => (await answered()) === readable, 30000);
    await Bun.sleep(3000);
    const added = jevCalls() - n;
    assert(added === readable, `expected ${readable} calls (one per tab), got ${added}`);
    assert(readable > 20, `expected more than 20 readable tabs, got ${readable}`);
    const { toasts } = await feedback();
    const progress = toastsMatching(toasts, new RegExp(`Applying lens to ${readable} tabs`));
    const done = toastsMatching(toasts, new RegExp(`Lens applied to ${readable} tabs`));
    const lensToasts = toastsMatching(toasts, /Applying lens|Lens applied/);
    assert(lensToasts.length === 1 && progress.length === 1 && done.length === 1, `expected one progress and one completion toast (one toast), got ${JSON.stringify(lensToasts)}`);
    return `${readable} tabs → ${added} calls, even across claim rounds of 20; one toast: ${progress[0]!.at(0)} → ${done[0]!.at(-1)}`;
  });
  await check("Clean drops results, turns the lens off and doesn't re-evaluate", async () => {
    await L.locator(`[data-lens-filter="${lensA.id}"]`).getByRole("button", { name: /options/ }).click();
    await L.getByRole("menuitem", { name: "Clean results…" }).click();
    await L.getByRole("button", { name: "Clean results" }).click();
    const n = jevCalls();
    await Bun.sleep(3000);
    assert(jevCalls() === n, "Clean triggered evaluations");
    assert((await cacheStats(ctx, lensA.id)).done === 0, "results remain");
    assert((await L.locator("aside button[aria-pressed=true]", { hasText: "Relevant" }).count()) === 0, "lens still active");
    return "0 results for A, A off, lens definition kept";
  });

  await check("activating a lens while another lens's run is in flight runs it at once with its toast; the next automatic run stays quiet", async () => {
    const answered = () => L.locator(`[data-lens-cell="${lensA.id}"]`, { hasText: /Yes|No|Unsure/ }).count();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    await L.route("**/api/browser/evaluations", async (route) => {
      if (route.request().method() === "POST" && !held) {
        held = true;
        await gate;
      }
      await route.continue();
    });
    const activation = await recordFeedback(L);
    await createTabs(ctx, W1, [art(34, "jev:yes")]);
    await waitFor("lens B's automatic run held at its POST", async () => held, 20000);
    await toggleLens(L, "Relevant");
    await Bun.sleep(1500);
    release();
    const tabs = await rowCount(L);
    const ranAtOnce = await waitFor("lens A answered every tab", async () => (await answered()) === tabs, 30000).then(() => true, () => false);
    const first = toastsMatching((await activation()).toasts, /Applying lens|Lens applied/);
    const automatic = await recordFeedback(L);
    await createTabs(ctx, W1, [art(35, "jev:no")]);
    await waitFor("lens A answered the new tab too", async () => (await answered()) === tabs + 1, 30000);
    await waitFor("lens B settled", async () => (await cacheStats(ctx, lensB.id)).inflight === 0, 30000);
    await Bun.sleep(1500);
    const later = toastsMatching((await automatic()).toasts, /Applying lens|Lens applied/);
    await L.unroute("**/api/browser/evaluations");
    assert(ranAtOnce && first.length === 1 && later.length === 0, `ran at once: ${ranAtOnce}; activation toasts ${JSON.stringify(first)}; automatic run toasts ${JSON.stringify(later)}`);
    return `lens A ran over ${tabs} tabs right after lens B's run, one toast (${first[0]!.at(-1)}); the next automatic run: 0 toasts`;
  });

  section("States that are not answers");
  await check("provider failure is Failed with explicit retry, never No", async () => {
    const [id] = await createTabs(ctx, W1, [art(40, "jev:fail")]);
    await waitFor("failed", async () => (await cacheStats(ctx, lensB.id)).failed === 1, 30000);
    await waitFor("row shows Failed", async () => (await L.locator(`[data-tab-id="${id}"]`, { hasText: "Failed" }).count()) === 1);
    const n = jevCalls();
    await Bun.sleep(3000);
    assert(jevCalls() === n, "failure retried automatically");
    await L.locator(`[data-tab-id="${id}"]`).getByRole("button", { name: "Retry Kind" }).click();
    await waitFor("explicit retry ran", async () => jevCalls() === n + 1, 20000);
    await shot(L, "06-failed-retry");
    return "no automatic retry; explicit retry = 1 call";
  });
  await check("an explicit run that fails ends in an error toast that points to Activity", async () => {
    const id = (await L.locator("[data-tab-id]", { hasText: "Failed" }).first().getAttribute("data-tab-id"))!;
    await L.locator(`[data-tab-id="${id}"]`).getByRole("button", { name: "Retry Kind" }).click();
    const toast = L.locator("[data-sonner-toast]", { hasText: "Lens applied to 1 tab" });
    await toast.waitFor({ timeout: 20000 });
    assert((await toast.innerText()).includes("1 failed — see Activity"), `unexpected toast: ${await toast.innerText()}`);
    assert((await toast.getAttribute("data-type")) === "error", `expected an error toast, got ${await toast.getAttribute("data-type")}`);
    await toast.getByRole("button", { name: "Activity" }).click();
    await L.getByRole("region", { name: "Activity", exact: true }).waitFor();
    await shot(L, "06b-failed-toast-activity");
    await closeActivity(L);
    return "error toast “Lens applied to 1 tab · 1 failed — see Activity”; its Activity action opens Activity";
  });
  await check("an explicit run with some tabs failed ends in a toast that counts the failures and points to Activity", async () => {
    // The failed tab is re-evaluated only once the extension has recorded its previous result.
    await waitFor("no lens B work in flight", async () => (await cacheStats(ctx, lensB.id)).inflight === 0, 20000);
    await L.locator(`[data-lens-filter="${lensB.id}"]`).getByRole("button", { name: /options/ }).click();
    await L.getByRole("menuitem", { name: "Re-evaluate this window" }).click();
    const toast = L.locator("[data-sonner-toast]", { hasText: /Lens applied to \d+ tabs/ });
    await toast.waitFor({ timeout: 60000 });
    const text = (await toast.innerText()).replace(/\s+/g, " ");
    const [, total] = /Lens applied to (\d+) tabs/.exec(text) ?? [];
    const [, failed] = /(\d+) failed — see Activity/.exec(text) ?? [];
    assert(total && failed && Number(failed) >= 1 && Number(failed) < Number(total), `expected some, not all, tabs failed: ${text}`);
    assert((await toast.getAttribute("data-type")) === "success", `a partial failure is not an error toast: ${await toast.getAttribute("data-type")}`);
    assert((await toast.getByRole("button", { name: "Activity" }).count()) === 1, "no Activity action");
    return `${failed} of ${total} tabs failed: ${text}`;
  });
  await check("Cancel on a run's progress toast cancels every batch of the run", async () => {
    const rowsBefore = await rowCount(L);
    // FAC-265: this setup once timed out. Its 21 slow evaluations queued behind the Jev work earlier checks left
    // draining (the local queue runs one consumer batch at a time), all inside one fixed 90 s. Drain that work
    // first, then give the 21 × 4 s evaluations (and a retry each) their own budget.
    await waitFor("earlier runs drained", async () =>
      (await api<{ batches: { active: number }[] }>("/library")).batches.every((b) => b.active === 0), 90000);
    const slow = await createTabs(ctx, W1, Array.from({ length: 21 }, (_, i) => art(300 + i, "jev:slow=4000 jev:fail")));
    const failedBefore = (await cacheStats(ctx, lensB.id)).failed;
    // The 21 new tabs are evaluated automatically and fail after 4 s.
    await waitFor("the slow tabs failed", async () => {
      const s = await cacheStats(ctx, lensB.id);
      return s.failed >= failedBefore + 21 && s.inflight === 0;
    }, 21 * 4000 * 2 + 30000).catch(async (e: Error) => {
      // Slow or stuck: the counters tell them apart.
      throw new Error(`${e.message}: lens B ${JSON.stringify(await cacheStats(ctx, lensB.id))}, failed before ${failedBefore}`);
    });
    const batchIds = async () => (await api<{ batches: { id: string; kind: string }[] }>("/library")).batches.filter((b) => b.kind === "browser-lens").map((b) => b.id);
    const before = await batchIds();
    const cancelled: string[] = [];
    L.on("request", (r) => {
      if (r.method() === "DELETE" && /\/api\/batches\/[^/]+$/.test(r.url())) cancelled.push(r.url().split("/").at(-1)!);
    });
    // Retrying the failed tabs is an explicit run over more than 20 tabs: two batches, one toast.
    await L.locator(`[data-lens-filter="${lensB.id}"]`).getByRole("button", { name: /^Retry \d+ failed/ }).click();
    const progress = L.locator("[data-sonner-toast]", { hasText: /Applying lens to \d+ tabs/ });
    await progress.waitFor({ timeout: 20000 });
    // Cancel once both batches exist, so the check covers a multi-batch run. A Cancel that lands before the second
    // batch (once this check's flake) stops the run from claiming more, covered in claim-rounds and
    // session-run-cancel tests.
    await waitFor("both batches of the run created", async () => (await batchIds()).filter((id) => !before.includes(id)).length >= 2, 30000);
    await progress.getByRole("button", { name: "Cancel" }).click();
    const answer = L.locator("[data-sonner-toast]", { hasText: /Cancelled \d+ queued jobs?|Nothing left to cancel/ });
    await answer.waitFor({ timeout: 20000 });
    const answered = (await answer.innerText()).replace(/\s+/g, " ");
    const run = (await batchIds()).filter((id) => !before.includes(id));
    assert(run.length >= 2, `expected the run to have 2 batches, got ${run.length}`);
    await waitFor("every batch of the run cancelled", async () => run.every((id) => cancelled.includes(id)), 10000).catch(() => {
      throw new Error(`cancelled ${JSON.stringify(cancelled)} of the run's batches ${JSON.stringify(run)}`);
    });
    await waitFor("the run's work ended", async () => {
      const batches = (await api<{ batches: { id: string; active: number }[] }>("/library")).batches.filter((b) => run.includes(b.id));
      return batches.every((b) => b.active === 0) && batches;
    }, 60000);
    L.removeAllListeners("request");
    await inSw(ctx, async (ids: number[]) => void (await chrome.tabs.remove(ids)), slow);
    await waitFor("the slow tabs closed", async () => (await rowCount(L)) === rowsBefore, 20000);
    return `${run.length} batches, all cancelled from one toast (“${answered}”)`;
  });
  await check("no permission and internal pages stay manageable with honest states", async () => {
    // Earlier checks leave Jev work draining for tabs they closed (the local queue runs one consumer batch at a
    // time), so count calls only once the server has none left.
    await waitFor("earlier runs drained", async () =>
      (await api<{ batches: { active: number }[] }>("/library")).batches.every((b) => b.active === 0), 90000);
    const [noAccess] = await createTabs(ctx, W1, [`http://localhost:${SITE_PORT}/private`]);
    // chrome:// pages and tabs.discard() close the Playwright context in headless Chromium
    // (reproduced with an empty extension); an extension page is equally unreadable, and the
    // discarded/frozen states are covered by apps/extension/tests (contentAccess).
    const [restricted] = await createTabs(ctx, W1, [`chrome-extension://${extensionId}/popup.html`]);
    await waitFor("states", async () =>
      (await L.locator(`[data-tab-id="${noAccess}"]`, { hasText: "No access" }).count()) === 1 &&
      (await L.locator(`[data-tab-id="${restricted}"]`, { hasText: "Can't read" }).count()) === 1,
    );
    const n = jevCalls();
    await Bun.sleep(2500);
    assert(jevCalls() === n, "an unreadable tab was sent to Jev");
    await shot(L, "07-access-states");
    return "No access / Can't read shown; neither evaluated nor activated";
  });
  await check("application pages keep deterministic evidence (GitHub PR state)", async () => {
    await ctx.route("https://github.com/**", (route) =>
      route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html><head><meta charset="utf-8"><title>Fix sync race by ada · Pull Request #7 · acme/app</title></head><body>
<div class="gh-header-meta"><span class="State State--merged" title="Status: Merged">Merged</span></div>
<main><h1><bdi class="js-issue-title markdown-title">Fix sync race</bdi></h1>
<div class="timeline-comment"><p>Looks good, merging.</p></div><div class="timeline-comment"><p>Thanks!</p></div></main></body></html>`,
      }),
    );
    // Playwright routes apply to pages it opens, so open it here and move it into window 1.
    const gh = await ctx.newPage();
    await gh.goto("https://github.com/acme/app/pull/7");
    const id = (await tabOf(ctx, "github.com/acme/app/pull/7"))!.id!;
    await inSw(ctx, async ([tab, w]: [number, number]) => void (await chrome.tabs.move(tab, { windowId: w, index: -1 })), [id, W1] as [number, number]);
    await waitFor("Merged badge", async () => (await L.locator(`[data-tab-id="${id}"]`, { hasText: "Merged" }).count()) === 1, 30000);
    const capture = await inSw(ctx, async () => JSON.stringify(Object.entries(await chrome.storage.session.get(null)).filter(([k]) => k.startsWith("cap:")).map(([, v]) => v)), 0);
    assert(capture.includes("Pull request state: Merged") && capture.includes("Comments loaded: 2"), "PR facts missing from capture");
    await L.locator(`[data-tab-id="${id}"]`).scrollIntoViewIfNeeded();
    await shot(L, "07b-github-pr-facts");
    await L.bringToFront(); // keep Linklog the painted tab of window 1
    return "facts: state Merged, 2 comments; sent to Jev as evidence and shown as a badge";
  });
  await check("page capture excludes form values and passwords", async () => {
    const all = await inSw(ctx, async () => JSON.stringify(await chrome.storage.session.get(null)), 0);
    assert(all.includes("Second paragraph"), "no capture found");
    assert(!all.includes("hunter2") && !all.includes("do-not-read-me"), "form values captured");
  });

  section("Content, previews and domains");
  await check("rows show the page's own preview (description and image), read locally", async () => {
    const id = (await tabOf(ctx, "/a/3?"))!.id!;
    const row = L.locator(`[data-tab-id="${id}"]`);
    await waitFor("preview", async () => (await row.getByText("Fixture page /a/3").count()) === 1 && (await row.locator("img[src*='/img/cover-a-3']").count()) === 1, 20000);
    return "description and og:image from the page's metadata; nothing sent to the API";
  });
  await check("clicking a tab opens the inspector with the page as Markdown and its links", async () => {
    const id = (await tabOf(ctx, "/a/3?"))!.id!;
    await L.locator(`[data-tab-id="${id}"] p`).first().click();
    const panel = L.locator(`[data-browser-inspector="${id}"]`);
    await waitFor("content", async () => (await panel.locator("[data-capture-markdown]", { hasText: "Second paragraph" }).count()) === 1, 20000);
    await panel.getByRole("radio", { name: "Markdown" }).click();
    const md = (await panel.locator("[data-capture-markdown] pre").textContent()) ?? "";
    assert(md.includes("| Metric | Value |") && md.includes("```ts") && md.includes("[Related reading](https://example.com/related)"), `markdown lacks table/code/link: ${md.slice(0, 400)}`);
    assert(!md.includes("hunter2") && !md.includes("do-not-read-me"), "form values in content");
    await panel.getByRole("radio", { name: "Preview" }).click();
    await shot(L, "15-inspector");
    await panel.getByRole("tab", { name: /^Links/ }).click();
    await waitFor("links tab", async () => (await panel.getByText("Related reading").count()) > 0);
    await panel.getByRole("button", { name: "Close inspector" }).click();
    return `Markdown with GFM table, fenced code and absolute links (${md.length} chars)`;
  });
  await check("domain filter: pick several (OR), remove one, clear", async () => {
    const gh = (await tabOf(ctx, "github.com/acme/app/pull/7"))!.id!;
    const total = await rowCount(L);
    await L.getByRole("button", { name: "Filter", exact: true }).click();
    await L.getByRole("option", { name: /^github\.com/ }).click();
    await waitFor("only github", async () => (await rowCount(L)) === 1 && (await L.locator(`[data-tab-id="${gh}"]`).count()) === 1);
    await L.getByRole("option", { name: /^127\.0\.0\.1/ }).click();
    const both = await waitFor("github + 127.0.0.1", async () => {
      const n = await rowCount(L);
      return n > 1 && n < total ? n : null;
    });
    await shot(L, "16-domain-filter");
    await L.keyboard.press("Escape");
    await L.getByRole("button", { name: "Remove domain filter github.com" }).click();
    await waitFor("github removed", async () => (await L.locator(`[data-tab-id="${gh}"]`).count()) === 0);
    await L.getByRole("button", { name: "Clear", exact: true }).click();
    await waitFor("cleared", async () => (await rowCount(L)) === total);
    return `${total} tabs → 1 (github.com) → ${both} (+127.0.0.1) → cleared`;
  });

  section("Bridge security");
  await check("non-Linklog pages get no bridge and can't reach the extension", async () => {
    const page = ctx.pages().find((p) => p.url().startsWith(SITE))!;
    const res = await page.evaluate(async (ext) => {
      const bridge = document.documentElement.dataset.linklogBridge ?? null;
      const runtime = (window as any).chrome?.runtime;
      let connect = runtime?.connect ? "runtime exposed" : "no chrome.runtime on the page";
      if (runtime?.connect)
        try {
          runtime.connect(ext, { name: "linklog-bridge" });
          connect = "connected?";
        } catch (e) {
          connect = String(e).slice(0, 60);
        }
      const reply = await new Promise((r) => {
        addEventListener("message", (e) => e.data?.from === "extension" && r("answered"));
        postMessage({ channel: "linklog-bridge", from: "page", request: { id: "x1", command: "closeTabs", args: { tabs: [] } } }, "*");
        setTimeout(() => r("no answer"), 1500);
      });
      return { bridge, connect, reply };
    }, extensionId);
    assert(res.bridge === null && res.reply === "no answer" && res.connect !== "connected?", JSON.stringify(res));
    return JSON.stringify(res);
  });
  await check(`bridge finds Linklog on a non-default port (${UI_PORT}) with no configured origin`, async () => {
    const matches: string[] = manifest.content_scripts[0].matches;
    assert(!matches.some((m) => m.includes(String(UI_PORT))), `manifest names the port: ${matches.join(", ")}`);
    assert(await L.evaluate((v) => document.documentElement.dataset.linklogBridge === v, String(PROTOCOL_VERSION)), "no bridge on Linklog");
    return `content script matches ${matches.join(", ")}; Linklog connected on :${UI_PORT}`;
  });
  await check("a local page with the marker gets the bridge, but nothing before a handshake", async () => {
    const page = await ctx.newPage();
    try {
      await page.goto(`http://127.0.0.1:${OTHER_APP_PORT}/`);
      const res = await page.evaluate(async () => {
        await new Promise((r) => setTimeout(r, 500));
        const bridge = document.documentElement.dataset.linklogBridge ?? null;
        const reply = await new Promise((r) => {
          addEventListener("message", (e) => e.data?.from === "extension" && e.data.response?.id === "s1" && r(e.data.response));
          postMessage({ channel: "linklog-bridge", from: "page", request: { id: "s1", command: "snapshot", args: {} } }, location.origin);
          setTimeout(() => r("no answer"), 3000);
        });
        return { bridge, reply };
      });
      assert(res.bridge === String(PROTOCOL_VERSION), `bridge missing: ${JSON.stringify(res)}`);
      assert(JSON.stringify(res.reply).includes("Connect first"), `snapshot without hello: ${JSON.stringify(res.reply)}`);
      return "bridge attached; snapshot before hello → “Connect first.”";
    } finally {
      await page.close();
      await L.bringToFront();
    }
  });
  await check("bridge rejects malformed commands and ids from another window", async () => {
    const other = (await tabOf(ctx, "/w2/0"))!;
    const inst = await inSw(ctx, async () => (await chrome.storage.session.get("instances")).instances as Record<string, any>, 0);
    const res = await L.evaluate(async ([tabId, tabInstanceId, url]) => {
      const ask = (request: unknown) =>
        new Promise((r) => {
          const on = (e: MessageEvent) => {
            if (e.data?.from === "extension" && e.data.response?.id === (request as { id: string }).id) {
              removeEventListener("message", on);
              r(e.data.response);
            }
          };
          addEventListener("message", on);
          postMessage({ channel: "linklog-bridge", from: "page", request }, location.origin);
          setTimeout(() => r("timeout"), 3000);
        });
      const bad = await ask({ id: "bad1", command: "eval", args: { code: "1" } });
      const foreign = await ask({ id: "far1", command: "closeTabs", args: { tabs: [{ tabId, tabInstanceId, url }] } });
      return { bad, foreign };
    }, [other.id!, inst[String(other.id)].tabInstanceId, `${SITE}/w2/0`] as [number, string, string]);
    const stillOpen = await tabOf(ctx, "/w2/0");
    assert(res.bad === "timeout", `malformed command was answered: ${JSON.stringify(res.bad)}`);
    assert(JSON.stringify(res.foreign).includes("no longer in this window") && stillOpen, JSON.stringify(res.foreign));
    return "unknown command dropped by the bridge; other-window tab refused and still open";
  });

  section("Save and Close");
  await check("Save adds links through the normal library pipeline (extraction queued)", async () => {
    const ids = [(await tabOf(ctx, "/a/3?"))!.id!, (await tabOf(ctx, "/a/4?"))!.id!];
    const before = await api<{ links: any[]; batches: any[] }>("/library");
    let saveBody = "";
    const spy = (r: { method: () => string; url: () => string; postData: () => string | null }) => {
      if (r.method() === "POST" && r.url().endsWith("/api/browser/save")) saveBody = r.postData() ?? "";
    };
    L.on("request", spy);
    await selectTabs(L, ids);
    await tabBar(L).getByRole("button", { name: "Save to Library" }).click();
    await waitFor("2 links", async () => (await api<{ links: any[] }>("/library")).links.length === before.links.length + 2, 20000);
    L.off("request", spy);
    const after = await api<{ links: any[]; batches: any[] }>("/library");
    const saved = after.links.filter((l) => !before.links.some((b) => b.id === l.id));
    // Only URLs travel; the server fetches them like any added link. The fixture host is
    // 127.0.0.1 (SSRF-blocked) and there are no remote bindings, so extraction won't succeed
    // here — what matters is that the normal extract batch was queued for both links.
    assert(saveBody && !saveBody.includes("markdown") && JSON.parse(saveBody).urls?.length === 2, `save body: ${saveBody.slice(0, 200)}`);
    assert(saved.every((l) => l.content_source !== "browser"), "content stored from the local capture");
    const extract = after.batches.filter((b) => b.kind === "extract").length - before.batches.filter((b) => b.kind === "extract").length;
    assert(extract === 1, `expected 1 new extract batch, got ${extract}`);
    await waitFor("Saved badge", async () => (await L.locator("[data-tab-id]", { hasText: "Saved" }).count()) === 2);
    // Tag one (once its extraction job ends, as in All links), save again: duplicate, tags untouched.
    await waitFor("tagged", async () => !(await api(`/links/${saved[0].id}`, "PATCH", { tags: ["keep-me"] })).error, 30000);
    await tabBar(L).getByRole("button", { name: "Save to Library" }).click();
    await Bun.sleep(1500);
    const again = await api<{ links: any[] }>("/library");
    assert(again.links.length === after.links.length, "duplicate created");
    assert(again.links.find((l) => l.id === saved[0].id).tags.map((t: any) => t.name).includes("keep-me"), "tags changed");
    await shot(L, "08-saved");
    await L.getByRole("button", { name: "Clear selection" }).click();
    return "2 links from URLs only; 1 normal extract batch queued; re-save = duplicate, tags kept";
  });
  await check("Close closes only the selected tabs, after revalidation", async () => {
    const ids = [(await tabOf(ctx, "/a/5?"))!.id!, (await tabOf(ctx, "/a/6?"))!.id!];
    const total = await inSw(ctx, async () => (await chrome.tabs.query({})).length, 0);
    await selectTabs(L, ids);
    await fromMore(L, /^Close tabs/);
    await L.getByRole("button", { name: "Close tabs" }).click();
    await waitFor("closed", async () => (await inSw(ctx, async () => (await chrome.tabs.query({})).length, 0)) === total - 2);
    await waitFor("rows removed", async () => (await L.locator(`[data-tab-id="${ids[0]}"], [data-tab-id="${ids[1]}"]`).count()) === 0, 10000);
    const links = (await api<{ links: any[] }>("/library")).links.length;
    return `2 closed; ${links} saved links untouched`;
  });

  await check("Open creates background tabs once per operation, even when the request is repeated", async () => {
    const urls = [`${SITE}/open/1`, `${SITE}/open/2`];
    const operationId = "open-op-1";
    const send = () =>
      L.evaluate(async ([id, list]) => {
        const requestId = `open-${Math.random().toString(36).slice(2)}`;
        return new Promise<{ ok: boolean; result?: { items: { outcome: string }[] }; error?: string }>((resolve) => {
          const on = (e: MessageEvent) => {
            if (e.data?.from === "extension" && e.data.response?.id === requestId) {
              removeEventListener("message", on);
              resolve(e.data.response);
            }
          };
          addEventListener("message", on);
          postMessage({ channel: "linklog-bridge", from: "page", request: { id: requestId, command: "openTabs", args: { operationId: id, urls: list } } }, location.origin);
        });
      }, [operationId, urls] as [string, string[]]);
    const inWindow = () => inSw(ctx, async (w: number) => (await chrome.tabs.query({ windowId: w })).map((t) => t.url || t.pendingUrl || ""), W1);
    const before = (await inWindow()).length;
    const first = await send();
    assert(first.ok && first.result!.items.every((i) => i.outcome === "opened"), JSON.stringify(first));
    await waitFor("both tabs in the window", async () => {
      const now = await inWindow();
      return urls.every((u) => now.includes(u)) ? now : null;
    });
    const after = (await inWindow()).length;
    assert(after === before + 2, `expected ${before + 2} tabs, got ${after}`);
    const again = await send();
    assert(again.ok && again.result!.items.every((i) => i.outcome === "opened"), JSON.stringify(again));
    assert((await inWindow()).length === after, "the repeated operation opened more tabs");
    const other = await inSw(ctx, async (w: number) => (await chrome.tabs.query({})).filter((t) => t.windowId !== w && (t.url ?? "").includes("/open/")).length, W1);
    assert(other === 0, "tabs opened in another window");
    await inSw(ctx, async (list: string[]) => {
      for (const t of await chrome.tabs.query({})) if (list.includes(t.url || t.pendingUrl || "")) await chrome.tabs.remove(t.id!);
    }, urls);
    return `2 background tabs in window ${W1}; repeating the operation opened none`;
  });

  section("Groups");
  let pinnedId = "";
  await check("create a pinned group from the selection", async () => {
    const ids = [(await tabOf(ctx, "/a/7?"))!.id!, (await tabOf(ctx, "/a/8?"))!.id!];
    await selectTabs(L, ids);
    await tabBar(L).getByRole("button", { name: "Move to group" }).click();
    await L.getByRole("option", { name: /New group/ }).click();
    await L.locator("#group-name").fill("Research");
    await L.locator("#group-description").fill("Papers and articles for the thesis");
    await L.getByText("Pin to library").click();
    await L.getByRole("button", { name: "Create group" }).click();
    // The group, its title and the pinned entry land in separate steps: wait for all three.
    let catalog: { groups: any[] } = { groups: [] };
    const groups = await waitFor("native group, titled and pinned", async () => {
      const g = await inSw(ctx, async (w: number) => chrome.tabGroups.query({ windowId: w }), W1);
      if (g.length !== 1 || g[0]!.title !== "Research") return null;
      catalog = await api<{ groups: any[] }>("/browser/catalog");
      return catalog.groups.length === 1 ? g : null;
    }).catch(async (error: Error) => {
      const g = await inSw(ctx, async (w: number) => chrome.tabGroups.query({ windowId: w }), W1).catch(() => null);
      throw new Error(`${error.message}; groups ${JSON.stringify(g?.map((x: any) => x.title))}, catalog ${catalog.groups.length}`);
    });
    pinnedId = catalog.groups[0]?.id;
    assert(groups[0]!.title === "Research" && catalog.groups.length === 1, "group/pin missing");
    await shot(L, "09-groups");
    return `native group ${groups[0]!.id} bound to pinned ${pinnedId.slice(0, 8)}…`;
  });
  let L2: Page;
  await check("pinned group appears in another window without tabs and materializes on use", async () => {
    L2 = await (async () => {
      const page = await ctx.newPage();
      await page.goto(`${UI}/?p=L2`);
      const t = (await tabOf(ctx, "p=L2"))!;
      await inSw(ctx, async ([id, w]: [number, number]) => void (await chrome.tabs.move(id, { windowId: w, index: -1 })), [t.id!, W2] as [number, number]);
      await page.locator("aside").getByRole("button", { name: /^Browser/ }).click();
      return page;
    })();
    await waitFor("W2 rows", async () => (await rowCount(L2)) === 3, 20000);
    assert((await inSw(ctx, async (w: number) => chrome.tabGroups.query({ windowId: w }), W2)).length === 0, "empty group created");
    await waitFor("pinned destination", async () => (await L2.locator("aside", { hasText: "Research" }).count()) > 0);
    const w2Tab = (await tabOf(ctx, "/w2/1"))!;
    await selectTabs(L2, [w2Tab.id!]);
    await tabBar(L2).getByRole("button", { name: "Move to group" }).click();
    await L2.getByRole("option", { name: /Research/ }).click();
    const g = await waitFor("group in W2", async () => {
      const list = await inSw(ctx, async (w: number) => chrome.tabGroups.query({ windowId: w }), W2);
      return list.length === 1 ? list[0] : null;
    });
    // The binding is written right after Chrome creates the group: wait for it, don't race it.
    await waitFor("binding stored", async () => {
      const meta = await inSw(ctx, async () => (await chrome.storage.session.get("groups")).groups as Record<string, any>, 0);
      return meta?.[String(g!.id)]?.pinnedId === pinnedId;
    }, 5000);
    await shot(L2, "10-pinned-other-window");
    return `created group ${g!.id} in window ${W2} bound to the same definition`;
  });
  await check("same name never merges groups", async () => {
    const [fresh] = await createTabs(ctx, W1, [art(60, "same-name")]);
    const t = { id: fresh! };
    await inSw(ctx, async ([id, w]: [number, number]) => {
      // Without windowId Chrome uses the focused window and would move the tab there.
      const g = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId: w } });
      await chrome.tabGroups.update(g, { title: "Research", color: "red" });
    }, [t.id!, W1] as [number, number]);
    await waitFor("two groups", async () => {
      const groups = await inSw(ctx, async (w: number) => chrome.tabGroups.query({ windowId: w, title: "Research" }), W1);
      return groups.length === 2;
    }).catch(async (e) => {
      const all = await inSw(ctx, async () => (await chrome.tabGroups.query({})).map((g) => `${g.windowId}:${g.title}:${g.color}`), 0);
      const tab = await inSw(ctx, async (id: number) => chrome.tabs.get(id).then((x) => `${x.windowId}/${x.groupId}`).catch(() => "gone"), t.id!);
      throw new Error(`${(e as Error).message} — groups ${all.join(", ")}; tab ${tab}; W1 ${W1}`);
    });
    const pinned = (await api<{ groups: any[] }>("/browser/catalog")).groups.length;
    assert(pinned === 1, "a second definition appeared");
    return "two native 'Research' groups in window 1, one pinned definition";
  });
  await check("Autogroup keeps tabs grouped meanwhile and moves the rest after review", async () => {
    const a = (await createTabs(ctx, W1, [art(50, "jev:slow=1500 jev:group=Research"), art(51, "jev:slow=1500 jev:group=Research")]));
    await waitFor("rows", async () => (await L.locator(`[data-tab-id="${a[1]}"]`).count()) === 1);
    await L.getByRole("button", { name: "Clear selection" }).click({ timeout: 2000 }).catch(() => {});
    const rowsBefore = await activityRows(L, /^Autogroup · open tabs/);
    await selectTabs(L, a);
    const batches = async () => (await api<{ batches: { id: string; kind: string }[] }>("/library")).batches.filter((b) => b.kind === "browser-autogroup").map((b) => b.id);
    const batchesBefore = await batches();
    const feedback = await recordFeedback(L);
    await tabBar(L).getByRole("button", { name: "Autogroup" }).click();
    await waitFor("suggestions", async () => (await L.getByRole("button", { name: /^Apply/ }).isEnabled().catch(() => false)), 40000);
    await Bun.sleep(1500);
    // One click = one run: one Activity batch and one Jev call per tab (dev StrictMode included).
    const runs = (await batches()).filter((id) => !batchesBefore.includes(id));
    assert(runs.length === 1, `expected 1 Autogroup batch in Activity, got ${runs.length}`);
    const autogroupCalls = jevCalls(runs[0]);
    assert(autogroupCalls === 2, `expected 2 calls in the Autogroup batch, got ${autogroupCalls}`);
    await shot(L, "11-autogroup-review");
    // The user groups one tab while the suggestion is on screen.
    await inSw(ctx, async ([id, w]: [number, number]) => {
      const g = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId: w } });
      await chrome.tabGroups.update(g, { title: "Manual", color: "yellow" });
    }, [a[0]!, W1] as [number, number]);
    await L.getByRole("button", { name: /^Apply/ }).click();
    const [g0, g1, research] = await waitFor("applied", async () => {
      const tabs = await inSw(ctx, async (ids: number[]) => Promise.all(ids.map((id) => chrome.tabs.get(id))), a);
      const groups = await inSw(ctx, async (w: number) => chrome.tabGroups.query({ windowId: w }), W1);
      const r = groups.find((g) => g.title === "Research" && g.color !== "red");
      return tabs[1]!.groupId === r?.id ? [tabs[0]!.groupId, tabs[1]!.groupId, r!.id] : null;
    }, 20000);
    const manual = (await inSw(ctx, async (id: number) => chrome.tabGroups.get(id), g0!)).title;
    assert(manual === "Manual", "grouped-meanwhile tab was moved");
    const { toasts, sidebar } = await feedback();
    assert(sidebar.some((t) => /^Activity: running/.test(t)), `sidebar never showed the autogroup running: ${JSON.stringify(sidebar)}`);
    const progress = toastsMatching(toasts, /Autogrouping 2 tabs/);
    assert(progress.length === 1, `expected 1 autogroup progress toast, got ${JSON.stringify(toasts)}`);
    const completion = toastsMatching(toasts, /Suggested groups for 2 tabs/);
    assert(completion.length === 1 && completion[0] === progress[0], `expected the progress toast to end as "Suggested groups for 2 tabs", got ${JSON.stringify(toasts)}`);
    const rowsAfter = await activityRows(L, /^Autogroup · open tabs/);
    assert(rowsAfter === rowsBefore + 1, `Activity rows for Autogroup: ${rowsBefore} → ${rowsAfter}`);
    return `1 Activity batch, 2 calls; tab kept in “Manual”; other moved to pinned Research (${g1} = ${research}); live in the sidebar and Activity, one toast, then “${completion[0]!.at(-1)}”`;
  });
  await check("Move to group changes a grouped tab; Ungroup keeps it open", async () => {
    const t = (await tabOf(ctx, "/a/7?"))!;
    await L.getByRole("button", { name: "Clear selection" }).click({ timeout: 2000 }).catch(() => {});
    await selectTabs(L, [t.id!]);
    await tabBar(L).getByRole("button", { name: "Move to group" }).click();
    await L.getByRole("option", { name: /Manual/ }).click();
    await waitFor("moved", async () => {
      const tab = await inSw(ctx, async (id: number) => chrome.tabs.get(id), t.id!);
      return tab.groupId !== t.groupId && tab.groupId >= 0;
    });
    await fromMore(L, /^Remove from group/);
    const tab = await waitFor("ungrouped", async () => {
      const x = await inSw(ctx, async (id: number) => chrome.tabs.get(id).catch(() => null), t.id!);
      return x && x.groupId === -1 ? x : null;
    });
    await L.getByRole("button", { name: "Clear selection" }).click({ timeout: 2000 }).catch(() => {});
    return `tab ${tab.id} open and ungrouped`;
  });
  await check("group filters: one group, several groups (union), ungrouped", async () => {
    const counts = await inSw(ctx, async ({ w, ui }: { w: number; ui: string }) => {
      const tabs = await chrome.tabs.query({ windowId: w });
      return tabs.filter((t) => !t.url?.startsWith(ui)).reduce<Record<string, number>>((m, t) => ((m[t.groupId] = (m[t.groupId] ?? 0) + 1), m), {});
    }, { w: W1, ui: UI });
    await L.locator("aside").getByRole("button", { name: /^Ungrouped/ }).click();
    await waitFor("ungrouped rows", async () => (await rowCount(L)) === counts["-1"]);
    await L.locator("aside").getByRole("button", { name: /^Manual/ }).click();
    const manualId = Object.keys(counts).find((k) => k !== "-1" && counts[k] === 1) ?? "";
    await waitFor("union", async () => (await rowCount(L)) === counts["-1"]! + (await inSw(ctx, async () => {
      const g = (await chrome.tabGroups.query({ title: "Manual" }))[0];
      return g ? (await chrome.tabs.query({ groupId: g.id })).length : 0;
    }, 0)));
    await shot(L, "12-group-filters");
    await L.getByRole("button", { name: "Clear", exact: true }).click();
    void manualId;
    return `Ungrouped = ${counts["-1"]} rows; Ungrouped ∪ Manual shown together`;
  });

  section("Two pages, moves and a second profile");
  await check("two Linklog pages in one window share results without duplicate jobs", async () => {
    const lensC = await createLens({ name: "Shared", type: "noul", question: "Shared lens?" });
    const L3 = await openLinklog(ctx, "L3", W1);
    await L.reload();
    await L.locator("aside").getByRole("button", { name: /^Browser/ }).click();
    const n = jevCalls();
    const eligible = await L.evaluate(() => [...document.querySelectorAll("[data-tab-id]")].filter((r) => !/No access|Can't read|Not loaded/.test(r.textContent ?? "")).length);
    await Promise.all([toggleLens(L, "Shared"), toggleLens(L3, "Shared")]);
    // Every readable tab ends done or failed (the jev:fail fixture) — once.
    await waitFor("all settled", async () => {
      const st = await cacheStats(ctx, lensC.id);
      return st.inflight === 0 && st.done + st.failed + st.unavailable === eligible;
    }, 60000);
    await Bun.sleep(2000);
    const added = jevCalls() - n;
    const unreadable = (await cacheStats(ctx, lensC.id)).unavailable;
    assert(added === eligible - unreadable, `expected ${eligible - unreadable} calls, got ${added}`);
    await waitFor("both pages show results", async () => (await L3.locator("[data-tab-id]", { hasText: "Shared" }).count()) > 0);
    await L3.close();
    return `${eligible} tabs, ${added} calls from two concurrent activations`;
  });
  await check("moving a tab to another window keeps its cached result", async () => {
    const t = (await tabOf(ctx, "/a/10?"))!;
    const before = await cacheStats(ctx, lensB.id);
    await inSw(ctx, async ([id, w]: [number, number]) => void (await chrome.tabs.move(id, { windowId: w, index: -1 })), [t.id!, W2] as [number, number]);
    await waitFor("row moved", async () => (await L.locator(`[data-tab-id="${t.id}"]`).count()) === 0 && (await L2.locator(`[data-tab-id="${t.id}"]`).count()) === 1);
    const after = await cacheStats(ctx, lensB.id);
    assert(after.done === before.done, "cache changed");
    return "row left window 1, appeared in window 2, cache unchanged";
  });
  await check("moving the Linklog page switches its scope to the new window", async () => {
    const t = (await tabOf(ctx, "p=L2"))!;
    await inSw(ctx, async ([id, w]: [number, number]) => void (await chrome.tabs.move(id, { windowId: w, index: -1 })), [t.id!, W1] as [number, number]);
    await waitFor("L2 now lists window 1", async () => (await L2.locator("main").innerText()).includes("/a/3"), 20000);
    assert(!(await L2.locator("main").innerText()).includes("/w2/0"), "still showing window 2");
    return "patch stream re-scoped after onAttached";
  });
  await check("second profile shares pinned definitions, not tabs", async () => {
    const B = await launch("B");
    try {
      const page = await openLinklog(B.context, "B1");
      await waitFor("pinned from profile A", async () => (await page.locator("aside", { hasText: "Research" }).count()) > 0, 20000);
      const text = await page.locator("main").innerText();
      assert(!text.includes("/a/3"), "profile A tabs visible in profile B");
      const idA = await inSw(ctx, async () => (await chrome.storage.local.get("installationId")).installationId as string, 0);
      const idB = await (await sw(B.context)).evaluate(async () => (await chrome.storage.local.get("installationId")).installationId as string);
      await sw(ctx);
      assert(idA !== idB, "same installationId");
      await shot(page, "13-second-profile");
      return `installation ${idA.slice(0, 8)}… vs ${idB.slice(0, 8)}…`;
    } finally {
      await B.context.close();
    }
  });
  await check("Unpin keeps real groups and their metadata", async () => {
    const before = await inSw(ctx, async () => (await chrome.tabGroups.query({ title: "Research" })).length, 0);
    await api(`/browser/groups/${pinnedId}`, "DELETE", {});
    await L.reload();
    await L.locator("aside").getByRole("button", { name: /^Browser/ }).click();
    await Bun.sleep(1500);
    const after = await inSw(ctx, async () => (await chrome.tabGroups.query({ title: "Research" })).length, 0);
    assert(before === after && after >= 2, `${before} → ${after}`);
    return `${after} native “Research” groups still open; definition removed`;
  });

  section("Commands and Open links");
  await commandKeys(ctx, L);
  await settingsKeys(ctx, L, W1);
  await check("narrow chip and phone drawer are the same surface as All links", async () => {
    try {
      await L.setViewportSize({ width: 900, height: 820 });
      await waitFor("chip", async () => (await tabBar(L).getByRole("button", { name: /^Actions/ }).isVisible()));
      await shot(L, "fac184-narrow-chip");
      await L.setViewportSize({ width: 390, height: 844 });
      await waitFor("phone bar", async () => (await tabBar(L).getByRole("button", { name: /^Actions/ }).isVisible()));
      await shot(L, "fac184-phone-bar");
      await tabBar(L).getByRole("button", { name: /^Actions/ }).click();
      const drawer = L.getByRole("dialog", { name: "2 selected" });
      await waitFor("drawer", async () => (await drawer.isVisible()) && (await drawer.getByRole("button", { name: /Close 2 tabs/ }).isVisible()));
      await Bun.sleep(400);
      await shot(L, "fac184-phone-drawer");
      await drawer.getByRole("button", { name: /^Group$/ }).click();
      const picker = L.getByRole("dialog", { name: "Move to group on 2 tabs" });
      await waitFor("group picker in the drawer", async () => (await picker.getByRole("button", { name: /New group/ }).isVisible()));
      await L.keyboard.press("Escape");
    } finally {
      await L.setViewportSize({ width: 1280, height: 820 });
    }
    await L.getByRole("button", { name: "Clear selection" }).click({ timeout: 2000 }).catch(() => {});
    return "900 px: Actions chip; 390 px: phone bar, drawer tiles with Close 2 tabs and the group picker in place";
  });
  await check("Open links opens tabs in Linklog's window into a new group, and saves nothing", async () => {
    const urls = [`${SITE}/fac184/1`, `${SITE}/fac184/2`];
    const already = `${SITE}/fac184/already`;
    const [alreadyId] = await createTabs(ctx, W1, [already]);
    await waitFor("already-open row", async () => (await L.locator(`[data-tab-id="${alreadyId}"]`).count()) === 1);
    const writes: string[] = [];
    const spy = (r: { method: () => string; url: () => string }) => {
      // POST /api/links/lookup is a read (which of these URLs are saved); its URLs travel in the body.
      if (r.method() !== "GET" && /\/api\/(import|links(?!\/lookup$)|browser\/save)/.test(r.url())) writes.push(r.url());
    };
    L.on("request", spy);
    const before = await api<{ links: unknown[]; batches: unknown[] }>("/library");
    const w2Before = await inSw(ctx, async (w: number) => (await chrome.tabs.query({ windowId: w })).length, W2);
    // The header button opens the palette's links page; links pasted into its input are listed there.
    await L.getByRole("button", { name: "Open links" }).click();
    const palette = L.getByRole("dialog", { name: "Commands" });
    const input = palette.getByRole("combobox");
    await waitFor("links page", () => input.isVisible());
    await input.evaluate((el, list) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", list.join("\n"));
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, [...urls, already]);
    await waitFor("Open 3 tabs row", () => palette.getByRole("option", { name: /^Open 3 tabs/ }).isVisible());
    await input.fill("Later");
    await waitFor("New group row", () => palette.getByRole("option", { name: /^New group “Later”/ }).isVisible());
    await L.keyboard.press("Enter");
    await waitFor("Later picked", async () => /Later/.test((await palette.getByRole("option", { name: /^Open 3 tabs/ }).textContent()) ?? ""));
    await shot(L, "fac184-open-links-page");
    await L.keyboard.press("Enter");
    const group = await waitFor("tabs grouped in Later", async () => {
      const groups = await inSw(ctx, async (w: number) => chrome.tabGroups.query({ windowId: w, title: "Later" }), W1);
      if (groups.length !== 1) return null;
      const inGroup = await inSw(ctx, async (g: number) => (await chrome.tabs.query({ groupId: g })).map((t) => t.url || t.pendingUrl || ""), groups[0]!.id);
      return inGroup.length === 2 ? { id: groups[0]!.id, inGroup } : null;
    }, 20000);
    assert(urls.every((u) => group.inGroup.includes(u)), `grouped: ${group.inGroup.join(", ")}`);
    const alreadyTab = await inSw(ctx, async (id: number) => chrome.tabs.get(id), alreadyId!);
    assert(alreadyTab.groupId !== group.id, "the already-open tab was moved into the group");
    await waitFor("result toast", async () => (await L.getByText(/Opened 2 links · 1 already open · 2 tabs in “Later”/).count()) > 0, 10000);
    await shot(L, "fac184-open-links-result");
    const w2After = await inSw(ctx, async (w: number) => (await chrome.tabs.query({ windowId: w })).length, W2);
    assert(w2After === w2Before, "tabs opened in the other window");
    await Bun.sleep(1000);
    L.off("request", spy);
    const after = await api<{ links: unknown[]; batches: unknown[] }>("/library");
    assert(after.links.length === before.links.length && after.batches.length === before.batches.length, "Open links saved to the Library");
    assert(!writes.length, `library writes: ${writes.join(", ")}`);
    await inSw(ctx, async (list: string[]) => {
      for (const t of await chrome.tabs.query({})) if (list.some((u) => (t.url || t.pendingUrl || "").startsWith(u))) await chrome.tabs.remove(t.id!);
    }, [...urls, already]);
    return `2 tabs in new group “Later” (${group.id}) in window ${W1}; the already-open one kept its place; window ${W2} unchanged; 0 library writes`;
  });
  await check("pasting URLs in Browser opens the links page with them; nothing is saved", async () => {
    const url = `${SITE}/fac184/pasted`;
    const before = (await api<{ links: unknown[] }>("/library")).links.length;
    await L.locator("main").click({ position: { x: 5, y: 5 } }).catch(() => {});
    await L.evaluate((u) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", u);
      window.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
    }, url);
    const palette = L.getByRole("dialog", { name: "Commands" });
    await waitFor("links page with the URL", async () =>
      (await palette.getByRole("option", { name: /^Open 1 tab/ }).isVisible()) && ((await palette.textContent()) ?? "").includes(url));
    await shot(L, "fac184-paste-open-links");
    await L.keyboard.press("Escape");
    await Bun.sleep(1500);
    const after = (await api<{ links: unknown[] }>("/library")).links.length;
    const opened = await inSw(ctx, async (u: string) => (await chrome.tabs.query({})).filter((t) => (t.url || t.pendingUrl) === u).length, url);
    assert(after === before && opened === 0, `links ${before} → ${after}; tabs ${opened}`);
    return "links page lists it; Escape: 0 tabs opened, library unchanged";
  });

  section("Activity");
  await check("browser evaluations appear in Activity", async () => {
    const sheet = await openActivity(L);
    await waitFor("activity", async () => (await sheet.getByText(/^Browser lens: /).count()) > 0 && (await sheet.getByText(/^Autogroup · open tabs/).count()) > 0, 10000);
    await Bun.sleep(400);
    await shot(L, "14-activity");
    await closeActivity(L);
  });

  section("Entering Browser");
  await check("entering Browser refreshes the tabs without a reload, keeping the list on screen (FAC-558)", async () => {
    const callsBefore = jevCalls();
    const closing = Number(await L.locator("[data-tab-id]").last().getAttribute("data-tab-id"));
    const leave = async () => {
      await L.locator("aside").getByRole("button", { name: /^All links/ }).click();
      await waitFor("left Browser", async () => (await L.locator("h1", { hasText: "Browser" }).count()) === 0);
    };
    await leave();
    // A page the lenses can't read, so the new row costs no AI call; and a tab that closes meanwhile.
    const [added] = await createTabs(ctx, W1, ["chrome://version/"]);
    await inSw(ctx, async (id: number) => chrome.tabs.remove(id), closing);
    // Samples from before the click: the list never empties, no connect or reconnect state shows, and the quiet indicator appears.
    await L.evaluate(() => {
      type Rec = { timer: ReturnType<typeof setInterval>; minRows: number; refreshing: boolean; banner: boolean };
      const w = window as unknown as { __entry: Rec };
      const rec: Rec = (w.__entry = { timer: 0 as unknown as Rec["timer"], minRows: Infinity, refreshing: false as boolean, banner: false as boolean });
      rec.timer = setInterval(() => {
        const rows = document.querySelectorAll("[data-tab-id]").length;
        if (document.querySelector("h1")?.textContent?.startsWith("Browser")) rec.minRows = Math.min(rec.minRows, rows);
        if ([...document.querySelectorAll("[role=status]")].some((e) => /Refreshing/.test(e.textContent ?? ""))) rec.refreshing = true;
        if (/Reconnecting|Connect the Linklog extension|Not connected yet/.test(document.querySelector("main")?.textContent ?? "")) rec.banner = true;
      }, 5);
    });
    await L.locator("aside").getByRole("button", { name: /^Browser/ }).click();
    await waitFor("new tab listed", async () => (await L.locator(`[data-tab-id="${added}"]`).count()) === 1, 5000);
    await waitFor("closed tab gone", async () => (await L.locator(`[data-tab-id="${closing}"]`).count()) === 0, 5000);
    await waitFor("indicator hidden again", async () => (await L.locator("[role=status]", { hasText: "Refreshing" }).count()) === 0, 5000);
    const rec = await L.evaluate(() => {
      const w = window as unknown as { __entry: { timer: ReturnType<typeof setInterval>; minRows: number; refreshing: boolean; banner: boolean } };
      clearInterval(w.__entry.timer);
      return { minRows: w.__entry.minRows, refreshing: w.__entry.refreshing, banner: w.__entry.banner };
    });
    assert(rec.minRows > 0, `the list was empty while entering Browser (${rec.minRows} rows)`);
    assert(!rec.banner, "a connect or reconnecting state showed while entering Browser");
    assert(rec.refreshing, "no Refreshing indicator while the tabs were read");
    assert(jevCalls() === callsBefore, `entering Browser made ${jevCalls() - callsBefore} AI calls`);
    await inSw(ctx, async (id: number) => chrome.tabs.remove(id), added!);
    return `new row listed, closed row gone, never fewer than ${rec.minRows} rows, 0 new calls`;
  });

  section("Accounts");
  await check("sign-out makes the extension forget this account; the next account sees none of it", async () => {
    const catA = await api<{ libraryId: string; groups: unknown[] }>("/browser/catalog");
    const lensNamesA = (await api<{ lenses: { name: string }[] }>("/library")).lenses.map((l) => l.name);
    const scopeA = `local:${catA.libraryId}`;
    // Result entries and pending requests the extension keeps for one library scope.
    const kept = (scope: string) =>
      inSw(ctx, async (s: string) => {
        const all = await chrome.storage.session.get(null);
        let n = 0;
        for (const [k, v] of Object.entries(all)) {
          if (k.startsWith("res:")) n += Object.keys((v as { entries: Record<string, unknown> }).entries).filter((e) => e.startsWith(`${s}/`)).length;
          if (k.startsWith("req:") && (v as { scope: string }).scope === s) n++;
        }
        return n;
      }, scope);
    const before = await kept(scopeA);
    assert(before > 0, "no cached results for the first account before sign-out");
    const cookieA = (await ctx.cookies()).find((c) => c.name === "linklog.session_token")!.value;
    const groupMetaOf = (s: string) =>
      inSw(ctx, async (scope: string) => {
        const meta = Object.values(((await chrome.storage.session.get("groups")).groups ?? {}) as Record<string, { scope?: string }>);
        const hints = Object.values(((await chrome.storage.local.get("pinnedHints")).pinnedHints ?? {}) as Record<string, { scope?: string }>);
        return { meta: meta.filter((m) => m.scope === scope).length, hints: hints.filter((h) => h.scope === scope).length };
      }, s);
    const metaBefore = await groupMetaOf(scopeA);
    // A page command through the bridge (the connection's handshake must still be there).
    const bridgeSnapshot = () =>
      L.evaluate(
        () =>
          new Promise<string>((resolve) => {
            const id = `probe-${Date.now()}`;
            addEventListener("message", (e) => e.data?.from === "extension" && e.data.response?.id === id && resolve(e.data.response.ok ? "ok" : e.data.response.error));
            postMessage({ channel: "linklog-bridge", from: "page", request: { id, command: "snapshot", args: {} } }, location.origin);
            setTimeout(() => resolve("timeout"), 3000);
          }),
      );
    // 1) The server refuses the sign-out once (503): error + Retry, and nothing is cleaned up.
    await L.bringToFront();
    await L.route("**/api/auth/sign-out", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"message":"unavailable"}' }), { times: 1 });
    await L.locator("aside").getByRole("button", { name: /browser-test@linklog\.test/ }).click();
    await L.getByRole("menuitem", { name: "Sign out" }).click();
    await waitFor("sign-out error", async () => (await L.getByText(/Could not sign out/).count()) > 0, 10000);
    const keptAfterFailure = await kept(scopeA);
    assert(keptAfterFailure === before, `failed sign-out cleaned the cache: ${before} → ${keptAfterFailure}`);
    const metaAfterFailure = await groupMetaOf(scopeA);
    assert(JSON.stringify(metaAfterFailure) === JSON.stringify(metaBefore), `failed sign-out cleaned group metadata: ${JSON.stringify(metaBefore)} → ${JSON.stringify(metaAfterFailure)}`);
    const bridge = await bridgeSnapshot();
    assert(bridge === "ok", `bridge after failed sign-out: ${bridge}`);
    const stillA = await fetch(`${API}/library`, { headers: { Cookie: `linklog.session_token=${cookieA}` } });
    assert(stillA.status === 200, `session should still be active after the refused sign-out (${stillA.status})`);
    await shot(L, "15b-signout-refused");
    // 2) Retry: confirmed sign-out, then the extension forgets A and the page reloads anonymous.
    await L.locator("[data-sonner-toast]", { hasText: "Could not sign out" }).getByRole("button", { name: "Retry" }).click();
    await waitFor("sign-in screen", async () => (await L.getByLabel("Password").count()) > 0, 15000);
    const after = await kept(scopeA);
    assert(after === 0, `${after} entries left in the first account's scope`);
    // Pinned-group metadata (descriptions, bindings, restart hints) of A: none left, and what any
    // other scope wrote is invisible to A's successor anyway (scoped reads, see groups.test.ts).
    const groupMeta = await inSw(ctx, async (s: string) => {
      const meta = Object.values(((await chrome.storage.session.get("groups")).groups ?? {}) as Record<string, { scope?: string }>);
      const hints = Object.values(((await chrome.storage.local.get("pinnedHints")).pinnedHints ?? {}) as Record<string, { scope?: string }>);
      return { meta: meta.filter((m) => m.scope === s).length, hints: hints.filter((h) => h.scope === s).length, unscoped: [...meta, ...hints].filter((m) => !m.scope).length };
    }, scopeA);
    assert(groupMeta.meta === 0 && groupMeta.hints === 0, `group metadata left for the first account: ${JSON.stringify(groupMeta)}`);
    const stale = await fetch(`${API}/library`, { headers: { Cookie: `linklog.session_token=${cookieA}` } });
    assert(stale.status === 401, `old session still works (${stale.status})`);
    // Second account, signed in through the form in the same browser profile.
    await createAccount("browser-b@linklog.test", "browser-b-password");
    await L.getByLabel("Email").fill("browser-b@linklog.test");
    await L.getByLabel("Password").fill("browser-b-password");
    await L.getByRole("button", { name: "Sign in", exact: true }).click();
    await waitFor("second account signed in", async () => (await L.locator("aside").getByRole("button", { name: /browser-b@linklog\.test/ }).count()) > 0, 15000);
    await L.locator("aside").getByRole("button", { name: /^Browser/ }).click();
    await waitFor("Browser view connected", async () => (await L.locator("h1", { hasText: "Browser" }).count()) > 0, 15000);
    const cookieB = (await ctx.cookies()).find((c) => c.name === "linklog.session_token")!.value;
    const catB = (await (await fetch(`${API}/browser/catalog`, { headers: { Cookie: `linklog.session_token=${cookieB}` } })).json()) as { libraryId: string; groups: unknown[] };
    assert(catB.libraryId !== catA.libraryId, "same library id for both accounts");
    assert(catB.groups.length === 0, `second account sees ${catB.groups.length} pinned groups`);
    await waitFor("tab rows", async () => (await rowCount(L)) > 0, 15000);
    assert((await L.locator("[data-lens-cell]").count()) === 0, "lens result cells shown for the second account");
    const sidebar = await L.locator("aside").innerText();
    const leaked = lensNamesA.filter((name) => sidebar.includes(name));
    assert(leaked.length === 0, `first account's lenses listed: ${leaked.join(", ")}`);
    assert((await kept(`local:${catB.libraryId}`)) === 0, "second account inherited cached results");
    await shot(L, "16-second-account");
    return `refused sign-out (503) kept ${before} cached entries, metadata ${JSON.stringify(metaBefore)} and the bridge; retry: forgotten, old cookie 401; second account: new library id, 0 groups, 0 lens cells, none of ${lensNamesA.length} lenses`;
  });
  await sleepingLane();
} catch (error) {
  crashed("browser run", error);
} finally {
  await finish("run", () => ctx.close());
}
