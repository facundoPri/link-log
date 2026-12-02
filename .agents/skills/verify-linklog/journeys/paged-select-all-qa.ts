// paged-select-all-qa (QA of FAC-599 PR B, #112): what the infinite-scroll journey does not hold, so a recheck can rerun it.
//   1  ⌘A on all 1,500: the bulk bar says "Loading N links…" (N falls) until the missing rows arrive, then the full count;
//      auto-tag's counts and confirm dialogs equal the library's (what main counted in memory)
//   2  a write while the missing rows load (delete a row; tag a row): counts and selection end correct, and the API agrees
//   3  the lookup's debounce: library search typing, and a tab burst in the Browser view, send requests only after the pause
//   4  Lead's review round 1 (expected to fail on ebfaba8, to pass on its replacement):
//        a ⌘A / header checkbox while the filter changes   b "all selected" across filters   c saved lookups stop when the view is left
//        d a link added in another tab shows up   e a lens view does not re-read its ids or rows on every poll (requests and bytes counted)
//   6  the loading states (bulk bar, list footer) at 1280 / 390 / 320 px: no horizontal overflow
// It never stops at the first failure: every check is recorded in results.json, and one last check fails when any did.
// On `main` the PR-only checks (Loading N links…, the paged requests) fail by design: read results.json, not the verdict.
// Needs the perf seed with content: `bun scripts/seed-perf-library.ts` after `up`. It deletes one link and tags one: reseed to rerun.
import type { Request } from "playwright-core";
// By path, like infinite-scroll: it needs the perf seed, so CI's Browser journeys job (which selects by the package name) skips it.
import { PROTOCOL_VERSION } from "../../../../packages/browser-protocol/src/browser";
import { connectExtension, installExtensionBridge, settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

type Row = { id: string; title: string; created_at: string; last_saved_at: string | null; url: string; original_url: string; content_key: string | null; content_state: string; tags: { id: string; name: string; origin: string }[]; lens_results: { lens_id: string; answer: { type: string } }[] };

/** A stand-in for the extension (as infinite-scroll's): the tabs come from sessionStorage, `window.fakeTabs(urls)` pushes a snapshot. */
function fakeBridge() {
  const raw = sessionStorage.getItem("fakeBridge");
  if (!raw) return;
  const mode: { protocol: number; caps: string[]; urls: string[] } = JSON.parse(raw);
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  let revision = 1;
  const snapshot = (urls: string[]) => ({
    revision, windowId: 1, groups: [], linklogTabs: 1, loadRun: null,
    tabs: urls.map((url, i) => ({
      tabId: 100 + i, tabInstanceId: `fake-tab-${url}`, documentRevision: 1, windowId: 1, index: i, groupId: null,
      title: `Tab ${i + 1}`, url, favIconUrl: null, status: "complete", active: i === 0, pinned: false, audible: false,
      discarded: false, frozen: false, content: "available", sleep: null, capturedAt: null, load: null, firstSeenAt: 1,
    })),
  });
  (window as unknown as { fakeTabs: (urls: string[]) => void }).fakeTabs = (urls) => {
    revision++;
    post({ event: { event: "snapshot", snapshot: snapshot(urls) } });
  };
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command } = data.request;
    if (command === "hello")
      return reply(id, { protocol: mode.protocol, extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: mode.caps, contentAccess: true });
    if (command === "snapshot") return reply(id, snapshot(mode.urls));
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    return reply(id, {});
  });
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lacksContent = (l: Row) => !l.content_key && l.content_state !== "queued";

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const results: { name: string; ok: boolean; detail?: unknown }[] = [];
  /** A check that records and goes on: the journey is a survey, not a gate. */
  const soft = async (name: string, fn: () => unknown, timeout = 8000, detail?: () => unknown) => {
    const end = Date.now() + timeout;
    let ok = false;
    let err: string | undefined;
    for (;;) {
      try {
        ok = !!(await fn());
        err = undefined;
      } catch (e) {
        err = String(e).slice(0, 200);
      }
      if (ok || Date.now() > end) break;
      await page.waitForTimeout(150);
    }
    const d = detail ? await Promise.resolve(detail()).catch(() => undefined) : undefined;
    results.push({ name, ok, detail: d ?? err });
    console.log(`${ok ? "✓" : "✗"} ${name}${d !== undefined ? ` ${JSON.stringify(d)}` : ""}`);
    return ok;
  };

  let library: Row[] = (await api.library()).links;
  const total0 = library.length;
  await check("API: at least 1,500 links (run scripts/seed-perf-library.ts first)", () => total0 >= 1500);
  const requests: { t: number; line: string; body?: string }[] = [];
  const track = (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) requests.push({ t: Date.now(), line: `${r.method()} ${u.pathname}${u.search}`, body: r.postData() ?? undefined });
  };
  page.on("request", track);
  const byteLog: { t: number; line: string; bytes: number }[] = [];
  page.on("response", async (r) => {
    const u = new URL(r.url());
    if (!u.pathname.startsWith("/api/")) return;
    const bytes = (await r.body().catch(() => Buffer.alloc(0))).length;
    byteLog.push({ t: Date.now(), line: `${r.request().method()} ${u.pathname}${u.search}`, bytes });
  });
  const reqs = (re: RegExp, since = 0) => requests.filter((r) => r.t >= since && re.test(r.line));

  const list = page.locator("main [role=list]");
  const row = (pos: number) => list.locator(`[role=listitem][aria-posinset="${pos}"]`);
  const header = page.locator("main").getByText(/^· \d+$/).first();
  const selected = (n: number) => page.getByRole("button", { name: `${n} selected` });
  const bar = page.locator('[aria-label="Selected link actions"]');
  const autoTag = bar.getByRole("button", { name: /^Auto-tag/ });
  const aside = page.locator("aside").first();
  const tagButton = (name: string) => aside.getByRole("button", { name: new RegExp(`^${esc(name)}\\s*\\d*$`) }).first();
  const reload = async () => {
    await page.reload();
    await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
  };
  const pressSelectAll = async () => {
    await page.locator("body").click({ position: { x: 2, y: 2 } }).catch(() => undefined);
    await page.keyboard.press("ControlOrMeta+A");
  };
  /** Every id read by the page (`/api/links?ids=`) waits until `until`, so "Loading N links…" is on screen for a known time. */
  const holdRowReads = async (ms: number) => {
    const until = Date.now() + ms;
    await page.route(/\/api\/links\?ids=/, async (route) => {
      await new Promise((r) => setTimeout(r, Math.max(0, until - Date.now())));
      await route.continue().catch(() => undefined);
    });
  };
  const releaseRowReads = () => page.unroute(/\/api\/links\?ids=/);
  const loadingN = async () => {
    await autoTag.locator("xpath=..").hover();
    const t = await page.getByRole("tooltip").filter({ hasText: /^Loading \d+ links…$/ }).first().textContent({ timeout: 1500 }).catch(() => null);
    return t ? Number(/\d+/.exec(t)![0]) : null;
  };
  const autoTagNumbers = async (lib: Row[]) => {
    const noContent = lib.filter(lacksContent).length;
    const manual = lib.filter((l) => l.tags.some((t) => t.origin === "manual")).length;
    const n = lib.length;
    await soft(`Auto-tag says ${n - noContent}/${n}`, async () => ((await autoTag.textContent()) ?? "").includes(`${n - noContent}/${n}`));
    await autoTag.click();
    const dialog = page.getByRole("alertdialog");
    await soft(`"${noContent} of ${n} links have no content yet"`, () => dialog.getByRole("heading", { name: `${noContent} of ${n} links have no content yet` }).isVisible());
    await dialog.getByRole("button", { name: `Auto-tag ${n - noContent} with content` }).click().catch(() => undefined);
    await soft(`"${manual} links have manually added tags", offering "Auto-tag ${n} links"`, async () =>
      (await dialog.getByText(new RegExp(`^${manual} links have manually added\\s+tags`)).isVisible()) && (await dialog.getByRole("button", { name: `Auto-tag ${n} links` }).isVisible()));
    await dialog.getByRole("button", { name: "Cancel" }).click().catch(() => undefined);
    await page.keyboard.press("Escape");
  };
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

  // ─── 1 ─────────────────────────────────────────────────────────────────────────────────────────────────
  await step("1. ⌘A on all 1,500: Loading N links… until the missing rows arrive, then the full count");
  await reload();
  await holdRowReads(2500);
  const t1 = Date.now();
  await pressSelectAll();
  await soft(`The bar says ${total0} selected at once`, () => selected(total0).isVisible(), 10_000);
  await soft("Auto-tag waits while the rows load", () => autoTag.isDisabled(), 3000);
  const n1 = await loadingN();
  await shot("01-select-all-loading");
  await soft(`It says "Loading N links…" (N = ${n1})`, () => n1 !== null && n1 > 0 && n1 <= total0);
  await page.waitForTimeout(1200);
  const n2 = await loadingN();
  await soft("N falls or the rows are in once the hold ends", () => n2 === null || (n1 !== null && n2 <= n1), 3000, () => ({ n1, n2 }));
  await soft("Auto-tag is ready once every selected row is read", () => autoTag.isEnabled(), 40_000, () => ({ ms: Date.now() - t1 }));
  await soft(`The bar still says ${total0} selected`, () => selected(total0).isVisible());
  await releaseRowReads();
  await autoTagNumbers(library);
  await soft("Escape clears the selection", async () => (await page.getByRole("button", { name: / selected$/ }).count()) === 0);

  // ─── 2 ─────────────────────────────────────────────────────────────────────────────────────────────────
  const ordered = (lib: Row[]) => [...lib];
  const openRow = async (id: string) => {
    const title = library.find((l) => l.id === id)!.title;
    await page.getByText(title, { exact: true }).first().click();
    await page.getByRole("button", { name: "Close inspector" }).waitFor({ timeout: 10_000 });
  };
  await step("2a. A delete while the missing rows load: counts and selection end correct");
  await reload();
  const firstId = await list.locator("[data-pick-id]").first().getAttribute("data-pick-id");
  const victim = library.find((l) => l.id === firstId)!;
  await holdRowReads(9000);
  await pressSelectAll();
  await soft(`The bar says ${total0} selected`, () => selected(total0).isVisible(), 10_000);
  const loadingBeforeWrite = await loadingN();
  await openRow(victim.id);
  const inspector = page.getByRole("button", { name: "Close inspector" }).locator("xpath=ancestor::*[.//button[@aria-label='Link actions']][1]");
  await inspector.getByRole("button", { name: "Link actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog", { name: "Delete this link?" }).getByRole("button", { name: "Delete" }).click();
  await soft("Still loading when the delete went through (the race window was open)", () => loadingBeforeWrite !== null, 100, () => ({ loadingBeforeWrite }));
  const left = total0 - 1;
  await soft(`The header counts ${left} after the delete`, async () => (await header.textContent())?.trim() === `· ${left}`, 15_000);
  await soft(`The bar ends at ${left} selected`, () => selected(left).isVisible(), 40_000);
  await soft("Auto-tag is ready", () => autoTag.isEnabled(), 40_000);
  await releaseRowReads();
  await shot("02a-after-delete");
  library = (await api.library()).links;
  await soft(`API: ${left} links, and the deleted one is gone`, () => library.length === left && !library.some((l) => l.id === victim.id));
  await soft(`The sidebar's All links says ${left}`, async () => new RegExp(`All links\\s*${left}(?!\\d)`).test((await aside.textContent()) ?? ""), 10_000);
  await autoTagNumbers(library);
  await page.keyboard.press("Escape");

  await step("2b. A tag written while the missing rows load: the auto-tag counts include it");
  await reload();
  const tagged = library.find((l) => !l.tags.some((t) => t.origin === "manual") && ordered(library).indexOf(l) < 8)!;
  const taggedId = tagged?.id ?? (await list.locator("[data-pick-id]").first().getAttribute("data-pick-id"))!;
  await holdRowReads(9000);
  await pressSelectAll();
  await soft(`The bar says ${left} selected`, () => selected(left).isVisible(), 10_000);
  await openRow(taggedId);
  await page.getByRole("button", { name: "Add tag" }).first().click();
  await page.getByPlaceholder("Add or create tag…").fill("qa112-race");
  await page.keyboard.press("Enter");
  await soft("API: the tag was written", async () => (await api.library()).links.find((l: Row) => l.id === taggedId)?.tags.some((t: { name: string }) => t.name === "qa112-race"), 15_000);
  await soft(`The bar ends at ${left} selected`, () => selected(left).isVisible(), 40_000);
  await soft("Auto-tag is ready", () => autoTag.isEnabled(), 40_000);
  await releaseRowReads();
  library = (await api.library()).links;
  await autoTagNumbers(library);
  await shot("02b-after-tag");
  await page.keyboard.press("Escape");

  // ─── 3 ─────────────────────────────────────────────────────────────────────────────────────────────────
  await step("3a. Typing in the library search sends its request after the pause, not one per keystroke");
  await reload();
  const word = "async cache";
  const search = page.getByRole("textbox", { name: "Search links" });
  await search.focus();
  const t3 = Date.now();
  await page.keyboard.type(word, { delay: 70 });
  const typedAt = Date.now();
  await page.waitForTimeout(1500);
  const searchReqs = reqs(/^GET \/api\/links\?(?!ids=)(?=.*\bq=)/, t3);
  const lookupDuringSearch = reqs(/^POST \/api\/links\/lookup/, t3);
  await note("search-requests", { typedMs: typedAt - t3, keystrokes: word.length, requests: searchReqs.map((r) => ({ at: r.t - t3, line: r.line })), lookups: lookupDuringSearch.length });
  await soft(`${word.length} keystrokes sent at most 2 list requests (sent ${searchReqs.length})`, () => searchReqs.length <= 2, 100, () => searchReqs.map((r) => `${r.t - t3}ms ${decodeURIComponent(r.line).slice(0, 60)}`));
  await soft("No lookup fired while typing in the library search", () => lookupDuringSearch.length === 0, 100, () => lookupDuringSearch.length);
  const expected = (await api.get(`/links?q=${encodeURIComponent(word).replace(/%20/g, "+")}&limit=1`)) as { total?: number } | undefined;
  const want = expected?.total ?? library.filter((l) => `${(l as unknown as { title: string }).title}`.toLowerCase().includes("async")).length;
  await soft(`The results are the server's (${want} matches)`, async () => (await header.textContent())?.trim() === `· ${want}`, 10_000, async () => (await header.textContent())?.trim());
  await shot("03a-search-typed");
  await search.fill("");

  await step("3b. Browser view: a burst of new tabs is one lookup, 300 ms after the last change; typing in tab search adds none");
  const known = library.slice(300, 308).map((l) => l.url);
  const fresh = (n: number) => Array.from({ length: 6 }, (_, i) => `https://burst${n}-${i}.qa.example/p`);
  await installExtensionBridge(page, fakeBridge);
  await page.route(/https:\/\/[a-z0-9-]+\.(qa\.example|example)\/.*/, (route) => route.abort());
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: [...known] } as never, { openBrowser: true });
  const tabs = page.locator("[data-tab-id]");
  await soft("The Browser view lists the 8 tabs", async () => (await tabs.count()) === 8, 20_000);
  await page.waitForTimeout(800);
  const t3b = Date.now();
  let lastChange = 0;
  for (let i = 0; i < 20; i++) {
    await page.evaluate((urls) => (window as unknown as { fakeTabs: (u: string[]) => void }).fakeTabs(urls), [...known, ...fresh(i)]);
    lastChange = Date.now();
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(1200);
  const burst = reqs(/^POST \/api\/links\/lookup/, t3b);
  const sizes = burst.map((r) => (JSON.parse(r.body ?? "{}") as { urls?: string[] }).urls?.length ?? 0);
  await note("burst", { lookups: burst.map((r) => ({ afterLastChangeMs: r.t - lastChange, urls: (JSON.parse(r.body ?? "{}") as { urls: string[] }).urls?.length })) });
  await soft("20 tab changes 50 ms apart sent no lookup while they went on", () => burst.every((r) => r.t >= lastChange), 100, () => burst.map((r) => r.t - lastChange));
  await soft("…and one lookup after the pause (≥ 250 ms after the last change)", () => burst.length === 1 && burst[0]!.t - lastChange >= 250, 100, () => ({ lookups: burst.length, sizes }));
  const tabSearch = page.getByRole("textbox", { name: /search/i }).first();
  const t3c = Date.now();
  if (await tabSearch.isVisible().catch(() => false)) {
    await tabSearch.focus();
    await page.keyboard.type("burst", { delay: 60 });
    await page.waitForTimeout(1000);
  }
  await soft("Typing in the Browser view's search asked for nothing", () => reqs(/^POST \/api\/links\/lookup/, t3c).length === 0, 100, () => reqs(/^POST \/api\/links\/lookup/, t3c).length);
  await shot("03b-browser-burst");

  // ─── 4 ─────────────────────────────────────────────────────────────────────────────────────────────────
  await step("4c. Saved lookups stop when the view is left (and a refused lookup does not retry for ever)");
  await reload();
  await page.route(/\/api\/links\/lookup$/, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "down" }) }));
  const t4c = Date.now();
  const lookups4c = () => reqs(/^POST \/api\/links\/lookup/, t4c).length;
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: fresh(99) } as never, { openBrowser: true });
  await soft("The first lookup was asked", () => lookups4c() >= 1, 20_000);
  await page.waitForTimeout(34_000);
  const inView = lookups4c();
  await page.waitForTimeout(31_000);
  const inView66 = lookups4c();
  await note("lookup-retries", { inView35: inView, inView66, times: reqs(/^POST \/api\/links\/lookup/, t4c).map((r) => r.t - t4c) });
  await soft("Staying in the view, a refused lookup does not go on retrying (no new lookup between 35 s and 66 s)", () => inView66 === inView, 100, () => ({ at35: inView, at66: inView66 }));
  // Leave the Browser view: nothing may be asked after that, whatever was waiting to retry.
  await page.route(/\/api\/links\/lookup$/, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "down" }) }));
  await reload();
  const t4c2 = Date.now();
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: fresh(98) } as never, { openBrowser: true });
  await soft("A second view of the Browser asks once", () => reqs(/^POST \/api\/links\/lookup/, t4c2).length >= 1, 20_000);
  await aside.getByRole("button", { name: /^All links/ }).click();
  const leftAt = Date.now();
  await soft("The list is back", () => row(1).isVisible(), 15_000);
  await page.waitForTimeout(36_000);
  const after = reqs(/^POST \/api\/links\/lookup/, leftAt).length;
  await soft("No lookup after leaving the Browser view (36 s, longer than the retry wait)", () => after === 0, 100, () => ({ after }));
  await page.unroute(/\/api\/links\/lookup$/);

  await step("4a. ⌘A pressed while the filter changes selects the new filter's links, not the old rows");
  const tagCounts = new Map<string, number>();
  for (const l of library) for (const t of l.tags) tagCounts.set(t.name, (tagCounts.get(t.name) ?? 0) + 1);
  const named = [...tagCounts].filter(([n]) => n !== "qa112-race");
  const small = named.filter(([, c]) => c >= 8 && c <= 45).sort((a, b) => a[1] - b[1])[0];
  const big = named.filter(([, c]) => c > 60).sort((a, b) => a[1] - b[1])[0];
  await note("tags-used", { small, big });
  for (const [label, pick] of [["small tag (one page)", small], ["big tag (pages left)", big]] as const) {
    if (!pick) continue;
    await reload();
    await page.route(/\/api\/links\?(?!ids=).*tags=/, async (route) => {
      await new Promise((r) => setTimeout(r, 1800));
      await route.continue().catch(() => undefined);
    });
    await tagButton(pick[0]).click();
    await page.locator("body").click({ position: { x: 2, y: 2 } }).catch(() => undefined);
    await page.keyboard.press("ControlOrMeta+A");
    await page.waitForTimeout(2600);
    await soft(`${label} "${pick[0]}": the bar ends at ${pick[1]} selected, not the old filter's rows`, () => selected(pick[1]).isVisible(), 20_000, async () => (await page.getByRole("button", { name: / selected$/ }).first().textContent().catch(() => null)));
    await soft(`${label}: the header counts ${pick[1]}`, async () => (await header.textContent())?.trim() === `· ${pick[1]}`, 5000);
    await shot(`04a-${pick[0].replace(/\W+/g, "-")}`);
    await page.unroute(/\/api\/links\?(?!ids=).*tags=/);
    await page.keyboard.press("Escape");
  }

  if (small) {
    await reload();
    await page.route(/\/api\/links\?(?!ids=).*tags=/, async (route) => {
      await new Promise((r) => setTimeout(r, 1800));
      await route.continue().catch(() => undefined);
    });
    await tagButton(small[0]).click();
    await page.getByRole("checkbox", { name: /^Select all \d+ links$/ }).click();
    await page.waitForTimeout(2600);
    await soft(`Header checkbox during the filter change "${small[0]}": ends at ${small[1]} selected`, () => selected(small[1]).isVisible(), 20_000, async () => (await page.getByRole("button", { name: / selected$/ }).first().textContent().catch(() => null)));
    await page.unroute(/\/api\/links\?(?!ids=).*tags=/);
    await page.keyboard.press("Escape");
  }

  await step("4b. The header's \"all selected\" is true only when every link of the new filter is selected");
  const members = (name: string) => new Set(library.filter((l) => l.tags.some((t) => t.name === name)).map((l) => l.id));
  const bigs = named.filter(([, c]) => c > 50).sort((a, b) => b[1] - a[1]);
  const [t1n] = bigs[0] ?? [];
  const t2 = bigs.slice(1).find(([n, c]) => c <= bigs[0]![1] && [...members(n)].some((id) => !members(t1n!).has(id)));
  await note("tags-b", { t1: bigs[0], t2 });
  if (t1n && t2) {
    await reload();
    await tagButton(t1n).click();
    await check(`${t1n} is listed`, async () => (await header.textContent())?.trim() === `· ${bigs[0]![1]}`, { timeout: 15_000 });
    await pressSelectAll();
    await soft(`${bigs[0]![1]} selected in ${t1n}`, () => selected(bigs[0]![1]).isVisible(), 20_000);
    await soft("The header checkbox says Deselect all", () => page.getByRole("checkbox", { name: "Deselect all" }).isVisible(), 10_000);
    await aside.getByRole("button", { name: /^All links/ }).click();
    await tagButton(t2[0]).click();
    await soft(`${t2[0]} is listed`, async () => (await header.textContent())?.trim() === `· ${t2[1]}`, 15_000);
    await page.waitForTimeout(1500);
    const allPicked = await page.getByRole("checkbox", { name: "Deselect all" }).isVisible();
    const barText = await page.getByRole("button", { name: / selected$/ }).first().textContent().catch(() => null);
    await note("across-filters", { from: t1n, to: t2[0], toTotal: t2[1], headerSaysAll: allPicked, bar: barText, overlap: [...members(t2[0])].filter((id) => members(t1n).has(id)).length });
    await soft(`${t2[0]} is not all selected: it holds links outside ${t1n}`, () => !allPicked, 100, () => ({ headerSaysAll: allPicked, bar: barText }));
    await shot("04b-across-filters");
    await page.keyboard.press("Escape");
  }

  await step("4b2. The top N rows are selected, N ≥ a tag's total and holding its loaded page: the header must not say all selected");
  const recency = (l: Row) => l.last_saved_at ?? l.created_at;
  const newest = [...library].sort((a, b) => (recency(b) < recency(a) ? -1 : recency(b) > recency(a) ? 1 : b.created_at < a.created_at ? -1 : b.created_at > a.created_at ? 1 : b.id < a.id ? -1 : 1));
  const perf = named.find(([, c]) => c > 100 && c < 400);
  if (perf) try {
    const inTag = newest.filter((l) => l.tags.some((t) => t.name === perf[0]));
    const first50 = new Set(inTag.slice(0, 50).map((l) => l.id));
    let n = perf[1];
    const inTop = (k: number) => newest.slice(0, k).filter((l) => first50.has(l.id)).length;
    while (n < newest.length && inTop(n) < 50) n += 10;
    const top = new Set(newest.slice(0, n).map((l) => l.id));
    const outside = inTag.filter((l) => !top.has(l.id)).length;
    await note("top-n", { tag: perf[0], total: perf[1], n, outside });
    await reload();
    await page.getByRole("checkbox", { name: `Select ${newest[0]!.title}` }).first().click();
    for (let i = 0; i < 80 && (await row(n).count()) === 0; i++) {
      await list.evaluate((el) => el.parentElement!.scrollBy({ top: el.parentElement!.clientHeight }));
      await page.waitForTimeout(200);
    }
    await row(n).getByRole("checkbox").first().click({ modifiers: ["Shift"] });
    await soft(`${n} rows are selected`, () => selected(n).isVisible(), 10_000);
    await aside.getByRole("button", { name: /^All links/ }).click();
    await tagButton(perf[0]).click();
    await soft(`${perf[0]} is listed (${perf[1]})`, async () => (await header.textContent())?.trim() === `· ${perf[1]}`, 15_000);
    await page.waitForTimeout(1500);
    const says = await page.getByRole("checkbox", { name: "Deselect all" }).isVisible();
    await note("top-n-header", { headerSaysAll: says, selectedInTag: inTag.length - outside, total: perf[1] });
    await soft(`${perf[0]}: ${outside} of its ${perf[1]} links are not selected, so the header must offer Select all`, () => !says, 100, () => ({ headerSaysAll: says, bar: n }));
    await shot("04b2-top-n");
    await page.keyboard.press("Escape");
  } catch (e) {
    results.push({ name: "4b2 ran", ok: false, detail: String(e).slice(0, 300) });
  }

  await step("4d. A link added elsewhere (another tab, the API) shows up in this list");
  await reload();
  const before = (await api.library()).links.length;
  const addedUrl = fixture("article", "added-elsewhere");
  await api.send("POST", "/links", { url: addedUrl, tags: [] });
  const added = await check("API: the new link is ready", async () => {
    const l = await api.link(addedUrl);
    return l && !l.processing && l;
  }, { timeout: 60_000 });
  const regainFocus = async () => {
    // What a user does coming back to this tab: it becomes visible and focused again.
    await page.bringToFront();
    await page.evaluate(() => {
      // Hidden, then visible again, as switching tabs does (headless pages stay "visible", so the state is faked).
      const setState = (v: "hidden" | "visible") => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
      setState("hidden");
      window.dispatchEvent(new Event("blur"));
      document.dispatchEvent(new Event("visibilitychange"));
      setState("visible");
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  const idleSees = await soft(`Idle for 30 s, the tab counts ${before + 1} (a save by another client, no focus change)`, async () => (await header.textContent())?.trim() === `· ${before + 1}`, 30_000, async () => (await header.textContent())?.trim());
  if (!idleSees) await regainFocus();
  await soft(`The header counts ${before + 1} (at the latest when the tab regains focus)`, async () => (await header.textContent())?.trim() === `· ${before + 1}`, 15_000, async () => (await header.textContent())?.trim());
  // The seed's saves are dated ahead of now, so a new link sorts among the first rows, not always at row 1.
  await soft("The new link is among the loaded rows", () => list.locator(`[data-pick-id="${added.id}"]`).first().isVisible(), 20_000);
  await shot("04d-added-elsewhere");
  // Again, written from a real second tab (its own Add link dialog), while this one sits idle.
  const tab2 = await page.context().newPage();
  await tab2.goto(page.url());
  const url2 = fixture("article", "added-in-tab-2");
  await tab2.getByRole("button", { name: "Add link" }).first().click({ timeout: 30_000 });
  const palette2 = tab2.getByRole("dialog", { name: "Commands" });
  await palette2.getByRole("combobox").fill(url2);
  await tab2.keyboard.press("Enter");
  await palette2.getByRole("option", { name: /^Save 1 link to Library/ }).waitFor();
  await tab2.keyboard.press("Enter");
  await palette2.waitFor({ state: "hidden" });
  const added2 = await check("API: the link saved in tab 2 is ready", async () => {
    const l = await api.link(url2);
    return l && !l.processing && l;
  }, { timeout: 60_000 });
  await tab2.close();
  const idle2 = await soft(`Idle for 30 s, tab 1 counts ${before + 2} after a save in tab 2`, async () => (await header.textContent())?.trim() === `· ${before + 2}`, 30_000, async () => (await header.textContent())?.trim());
  if (!idle2) await regainFocus();
  await soft(`Tab 1 counts ${before + 2} after a save in tab 2 (at the latest when it regains focus)`, async () => (await header.textContent())?.trim() === `· ${before + 2}`, 15_000, async () => (await header.textContent())?.trim());
  await soft("…and lists it", () => list.locator(`[data-pick-id="${added2.id}"]`).first().isVisible(), 20_000);

  await step("4d3. This tab is busy (polling a batch) when another tab saves a link: this tab shows it");
  await reload();
  const base = (await api.library()).links.length;
  const paletteBusy = page.getByRole("dialog", { name: "Commands" });
  await page.getByRole("button", { name: "Add link" }).first().click();
  await paletteBusy.getByRole("combobox").evaluate((el, list) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", list.join("\n"));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [0, 1, 2].map((i) => fixture("slow-ok", `busy-${i}`)));
  await paletteBusy.getByRole("option", { name: /^Save 3 links to Library/ }).waitFor();
  await page.keyboard.press("Enter");
  await paletteBusy.waitFor({ state: "hidden" });
  const tab3 = await page.context().newPage();
  await tab3.goto(page.url());
  const url3 = fixture("article", "busy-elsewhere");
  await tab3.getByRole("button", { name: "Add link" }).first().click({ timeout: 30_000 });
  const palette3 = tab3.getByRole("dialog", { name: "Commands" });
  await palette3.getByRole("combobox").fill(url3);
  await tab3.keyboard.press("Enter");
  await palette3.getByRole("option", { name: /^Save 1 link to Library/ }).waitFor();
  await tab3.keyboard.press("Enter");
  await palette3.waitFor({ state: "hidden" });
  await tab3.close();
  await soft(`The busy tab counts ${base + 4} (its 3 saves and the one from the other tab)`, async () => (await header.textContent())?.trim() === `· ${base + 4}`, 40_000, async () => (await header.textContent())?.trim());
  await shot("04d3-busy-tab");

  await step("4e. A lens view does not re-read its ids on every poll");
  const lensName = (await api.get("/library") as { lenses: { name: string; type: string }[] }).lenses.find((l) => l.type === "score")!.name;
  await reload();
  await aside.getByRole("button", { name: new RegExp(`^${esc(lensName)}`) }).first().click({ timeout: 15_000 });
  await check(`The ${lensName} lens list is up`, async () => ((await page.locator("main h1").first().textContent()) ?? "").includes(lensName), { timeout: 15_000 });
  await page.waitForTimeout(1500);
  const t4e = Date.now();
  const palette = page.getByRole("dialog", { name: "Commands" });
  await page.getByRole("button", { name: "Add link" }).first().click();
  await palette.getByRole("combobox").evaluate((el, list) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", list.join("\n"));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [0, 1, 2].map((i) => fixture("slow-ok", `poll-${i}`)));
  await palette.getByRole("option", { name: /^Save 3 links to Library/ }).waitFor();
  await page.keyboard.press("Enter");
  await palette.waitFor({ state: "hidden" });
  // The three links finish extracting while the lens view is open: their patches arrive with the polls.
  await page.waitForTimeout(40_000);
  const polls = reqs(/^GET \/api\/(batches|links\?.*ids=|library)/, t4e);
  const lensReads = reqs(/^GET \/api\/(links\/ids\?.*view=lens|lenses\/[^/]+\/verdicts)/, t4e);
  const inWindow = byteLog.filter((r) => r.t >= t4e);
  const kind = (l: string) => l.replace(/[0-9a-f-]{12,}/g, ":id").replace(/\?.*/, "");
  const perKind: Record<string, { n: number; bytes: number }> = {};
  for (const r of inWindow) (perKind[kind(r.line)] ??= { n: 0, bytes: 0 }), (perKind[kind(r.line)]!.n++, (perKind[kind(r.line)]!.bytes += r.bytes));
  const pollsN = inWindow.filter((r) => /^GET \/api\/batches/.test(r.line)).length;
  const nonPoll = inWindow.filter((r) => !/^GET \/api\/batches/.test(r.line));
  await note("lens-poll-cost", { windowSeconds: 40, batchRequests: pollsN, perKind, nonBatchBytes: nonPoll.reduce((a, r) => a + r.bytes, 0), nonBatchRequests: nonPoll.map((r) => ({ at: r.t - t4e, line: r.line.slice(0, 100), bytes: r.bytes })) });
  await soft("The lens view never re-reads its ids or verdicts in 40 s of polling", () => lensReads.length === 0, 100, () => ({ lensReads: lensReads.length }));
  // The save's own refresh comes in the first seconds; after that only polls, rows by id, counts and domains may be read.
  const steady = inWindow.filter((r) => r.t - t4e > 8000 && !/^GET \/api\/batches/.test(r.line));
  const pages = steady.filter((r) => /^GET \/api\/links\?(?!ids=)/.test(r.line));
  const batchBytes = inWindow.filter((r) => /^GET \/api\/batches/.test(r.line)).reduce((a, r) => a + r.bytes, 0);
  await note("lens-poll-per-poll", { batchPollBytesTotal: batchBytes, batchRequests: pollsN, avgBytesPerBatchRequest: Math.round(batchBytes / Math.max(1, pollsN)), steadyRequests: steady.map((r) => ({ line: r.line.slice(0, 90), bytes: r.bytes })) });
  await soft("No list page was re-read while polling (after the save's own refresh)", () => pages.length === 0, 100, () => pages.map((r) => `${r.line} ${r.bytes}B`));
  await note("lens-polls", { requestKinds: [...new Set(reqs(/./, t4e).map((r) => r.line.replace(/[0-9a-f-]{12,}/g, ":id").slice(0, 70)))], polls: polls.length, lensReads: lensReads.map((r) => ({ at: r.t - t4e, line: r.line.slice(0, 90) })) });
    await shot("04e-lens-polling");

  // ─── 6 ─────────────────────────────────────────────────────────────────────────────────────────────────
  await step("6. The loading states at 1280 / 390 / 320 px");
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1280 ? 800 : 700 });
    await reload();
    await holdRowReads(5000);
    await pressSelectAll();
    await soft(`${width}px: the bar shows the count at once`, async () => (await page.getByText(/\d+ selected|All \d+ selected/).first().isVisible()) || (await page.getByRole("button", { name: / selected$/ }).first().isVisible()), 10_000);
    await settle(page);
    await shot(`06-loading-${width}`);
    await soft(`${width}px: no horizontal overflow while the rows load`, async () => (await overflow()) <= 0, 100, overflow);
    const barDuring = (await page.locator('[aria-label="Selected link actions"]').first().innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
    await note(`bar-${width}`, { barDuring });
    if (width < 700) {
      // The phone's bar keeps its actions in a sheet: "Loading N links…" is what it says while the rows load.
      await page.locator('[aria-label="Selected link actions"]').getByRole("button", { name: "Actions" }).click();
      await soft(`${width}px: the actions sheet says Loading N links…`, () => page.getByText(/Loading \d+ links…/).first().isVisible(), 4000);
      await shot(`06-sheet-loading-${width}`);
      await soft(`${width}px: no overflow with the sheet open`, async () => (await overflow()) <= 0, 100, overflow);
      await soft(`${width}px: the sheet's Auto-tag is ready once the rows are in`, async () => (await page.getByRole("button", { name: /Auto-tag/ }).first().isEnabled()) && (await page.getByText(/Loading \d+ links…/).count()) === 0, 30_000);
      await page.keyboard.press("Escape");
    } else await soft(`${width}px: the bar settles once the rows are in`, () => autoTag.isEnabled(), 30_000);
    await releaseRowReads();
    await page.keyboard.press("Escape");
    await page.route(/\/api\/links\?.*cursor=/, async (route) => {
      await new Promise((r) => setTimeout(r, 2500));
      await route.continue().catch(() => undefined);
    });
    await reload();
    await list.evaluate((el) => el.parentElement!.scrollTo({ top: el.parentElement!.scrollHeight }));
    await soft(`${width}px: the list's loading row shows at the end`, () => page.locator("main [role=list] [role=status]").isVisible(), 6000);
    await shot(`06-footer-${width}`);
    await soft(`${width}px: no horizontal overflow with the loading row`, async () => (await overflow()) <= 0, 100, overflow);
    await page.unroute(/\/api\/links\?.*cursor=/);
    await soft(`${width}px: row 51 arrives`, () => row(51).isVisible(), 10_000);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  await step("4c2. Saved lookups stop when the account's page is torn down (sign-out)");
  await reload();
  await page.route(/\/api\/links\/lookup$/, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "down" }) }));
  const t4s = Date.now();
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: fresh(97) } as never, { openBrowser: true });
  await soft("A lookup is refused (a retry is now waiting)", () => reqs(/^POST \/api\/links\/lookup/, t4s).length >= 1, 20_000);
  try {
    await page.getByRole("button", { name: /demo-a@linklog\.test/ }).first().click();
    await page.getByRole("menuitem", { name: /Sign out/i }).click();
    await soft("Signed out", async () => (await page.getByRole("button", { name: /sign in|log in/i }).first().isVisible().catch(() => false)) || (await page.getByText(/sign in|log in/i).first().isVisible()), 15_000);
    const out = Date.now();
    await page.waitForTimeout(36_000);
    const afterOut = reqs(/^POST \/api\/links\/lookup/, out).length;
    await soft("No lookup after sign-out (36 s, longer than the retry wait)", () => afterOut === 0, 100, () => ({ afterOut }));
  } catch (e) {
    results.push({ name: "4c2 ran", ok: false, detail: String(e).slice(0, 300) });
  }

  page.off("request", track);
  await note("results", results);
  const failed = results.filter((r) => !r.ok);
  await check(`Every recorded check passed (${results.length - failed.length}/${results.length})${failed.length ? `, failed: ${failed.map((f) => f.name).join(" | ")}` : ""}`, () => failed.length === 0);
}) satisfies Journey;
