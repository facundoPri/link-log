// infinite-scroll: the library list loads a page at a time (FAC-599, PR B) and nothing a user does needs the whole
// library on the page. On the perf seed (1,500 links): the first load carries no links in /library; scrolling reads the
// next page before the end, with a quiet loading row and no gap or repeat, to the 1,500th link; a search finds a word
// deep in a description, with the server's count; ⌘A selects all 1,500, the selected rows past the loaded pages are read
// by id while the actions wait, and auto-tag's counts and confirm dialogs equal what main counted over the whole library;
// a score lens view sorts by score across pages; and the Browser view's saved badges come from one debounced lookup that
// asks only for URLs it has not looked up.
// Needs the perf seed: `bun scripts/seed-perf-library.ts --content 0` after `up`.
import type { Request } from "playwright-core";
// Needs the perf seed, so it is run by hand: imported by path so CI's Browser journeys job (which selects journeys by the package name) skips it.
import { PROTOCOL_VERSION } from "../../../../packages/browser-protocol/src/browser";
import { connectExtension, installExtensionBridge, settle } from "../scripts/helpers";
import { listState } from "../scripts/virtual-list";
import type { Journey } from "../scripts/journey";

type Row = {
  id: string;
  title: string;
  description: string;
  domain: string;
  url: string;
  original_url: string;
  created_at: string;
  last_saved_at: string | null;
  content_key: string | null;
  content_state: string;
  tags: { id: string; name: string; origin: string }[];
  lens_results: { lens_id: string; answer: { type: string; score?: number } }[];
};

/** A stand-in for the extension: the tabs come from sessionStorage, and `window.fakeTabs(urls)` pushes a new snapshot. */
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
    revision,
    windowId: 1,
    groups: [],
    linklogTabs: 1,
    loadRun: null,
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

const recency = (l: Row) => l.last_saved_at ?? l.created_at;
const lacksContent = (l: Row) => !l.content_key && l.content_state !== "queued";

export default (async ({ page, api, step, check, shot, note }) => {
  const library: Row[] = (await api.library()).links;
  const lenses: { id: string; name: string; type: string }[] = (await api.get("/library")).lenses;
  const total = library.length;
  await step(`The perf seed is loaded (${total} links)`);
  await check("API: at least 1,500 links (run scripts/seed-perf-library.ts first)", () => total >= 1500);

  const requests: string[] = [];
  const track = (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) requests.push(`${r.method()} ${u.pathname}${u.search}`);
  };
  page.on("request", track);
  const pages = () => requests.filter((r) => /^GET \/api\/links\?(?!ids=)/.test(r));
  const libraryBody = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/library").then(async (r) => ({ url: r.url(), status: r.status(), body: await r.text() }));
  await page.reload();
  const list = page.locator("main [role=list]");
  const row = (pos: number) => list.locator(`[role=listitem][aria-posinset="${pos}"]`);
  const state = () => page.evaluate(listState);
  const header = page.locator("main").getByText(/^· \d+$/).first();
  const selected = (n: number) => page.getByRole("button", { name: `${n} selected` });

  await step("The first load reads the library without links and one page of 50");
  await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
  const lib = await libraryBody;
  await note("first-load-library", { url: lib.url, bytes: lib.body.length });
  await check(`/library is read with links=0 and carries no links (${lib.body.length} bytes)`, () => lib.url.endsWith("/api/library?links=0") && !("links" in JSON.parse(lib.body)));
  await check(`The header counts the whole library (${total})`, async () => (await header.textContent())?.trim() === `· ${total}`);
  await check("One page of 50 was read for the first rows", () => pages().length === 1 && pages()[0]!.includes("limit=50"));
  await check(`The list's size is the whole library (${total})`, async () => (await state()).setsize === total);
  await shot("01-first-page");

  await step("Scrolling to the end, a viewport at a time, reads each page before the end is reached: no gap, no repeat");
  const seen = new Map<string, number>();
  let reachedEnd = 0;
  for (let i = 0; i < 400; i++) {
    const s = await page.evaluate(() => {
      const listEl = document.querySelector<HTMLElement>("main [role=list]")!;
      const items = [...listEl.querySelectorAll<HTMLElement>("[role=listitem]")].map((el) => ({ pos: Number(el.getAttribute("aria-posinset")), id: el.querySelector<HTMLElement>("[data-pick-id]")?.dataset.pickId ?? "" }));
      const more = listEl.querySelector('[role=status]')?.getBoundingClientRect();
      const box = listEl.parentElement!.getBoundingClientRect();
      // The loading row on screen means the user got to the end before the next page.
      const loading = !!more && more.top < box.bottom;
      listEl.parentElement!.scrollBy({ top: listEl.parentElement!.clientHeight });
      return { items, loading };
    });
    if (s.loading) reachedEnd++;
    for (const it of s.items) {
      const before = seen.get(it.id);
      if (before !== undefined && before !== it.pos) throw new Error(`${it.id} is at ${before} and at ${it.pos}`);
      seen.set(it.id, it.pos);
    }
    if (s.items.some((it) => it.pos === total)) break;
    await page.waitForTimeout(250);
  }
  await settle(page);
  await check(`Row ${total} is drawn`, async () => (await row(total).count()) === 1, { timeout: 30_000 });
  await check(`${pages().length} pages were read, 50 links each (${Math.ceil(total / 50)})`, () => pages().length === Math.ceil(total / 50));
  const positions = [...seen.values()].sort((a, b) => a - b);
  await note("scroll", { drawn: seen.size, pages: pages().length, reachedEnd });
  await check(`Every position from 1 to ${total} held one link, each link once (${seen.size} seen)`, () => seen.size === total && positions.every((p, i) => p === i + 1));
  const ordered = [...library].sort((a, b) => (recency(b) < recency(a) ? -1 : recency(b) > recency(a) ? 1 : b.created_at < a.created_at ? -1 : b.created_at > a.created_at ? 1 : b.id < a.id ? -1 : 1));
  await check("The list's order is the library's (newest save first)", () => ordered.every((l, i) => seen.get(l.id) === i + 1));
  await check(`The next page was there before the end came on screen (the loading row showed ${reachedEnd} times)`, () => reachedEnd === 0);
  await shot("02-the-end");

  await step("On a slow network, the end of the loaded rows is a quiet loading row, never a blank list");
  await page.reload();
  await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
  await page.route(/\/api\/links\?.*cursor=/, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await list.evaluate((el) => el.parentElement!.scrollTo({ top: el.parentElement!.scrollHeight }));
  const more = page.locator("main [role=list] [role=status]");
  await check("The loading row is on screen below row 50", async () => (await more.isVisible()) && (await row(50).isVisible()), { timeout: 5000 });
  await check("It says so to a screen reader", async () => (await more.textContent())?.includes("Loading more links…"));
  await shot("02b-loading-row");
  await check("Row 51 replaces it when the page arrives", () => row(51).isVisible(), { timeout: 10_000 });
  await page.unroute(/\/api\/links\?.*cursor=/);

  await step("A search finds a word deep in a description, with the server's count");
  const deep = ordered[Math.floor(total * 0.93)]!;
  const haystack = (l: Row) => [l.title, l.description, l.domain, l.url, l.original_url, ...l.tags.map((t) => t.name)].join(" ").toLowerCase();
  const words = deep.description.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  // The seed's words repeat, so the search takes the deep link's rarest words, one more at a time, until few links match.
  const rarest = [...new Set(words)].map((w) => ({ w, n: library.filter((l) => haystack(l).includes(w)).length })).sort((a, b) => a.n - b.n);
  const terms: string[] = [];
  let found = library;
  for (const { w } of rarest) {
    terms.push(w);
    found = library.filter((l) => terms.every((t) => haystack(l).includes(t)));
    if (found.length <= 20) break;
  }
  const word = terms.join(" ");
  const matches = found.length;
  await note("search", { link: deep.id, position: seen.get(deep.id), terms, matches });
  await page.keyboard.press("/");
  await page.keyboard.type(word);
  await check(`The header counts ${matches} matches for "${word}"`, async () => (await header.textContent())?.trim() === `· ${matches}`, { timeout: 10_000 });
  await check(`"${deep.title}" (row ${seen.get(deep.id)} of All links) is in the results`, () => list.locator(`[data-pick-id="${deep.id}"]`).first().isVisible());
  await check("The search was answered by the server", () => requests.some((r) => r.startsWith(`GET /api/links?q=${encodeURIComponent(word).replace(/%20/g, "+")}`)));
  await shot("03-deep-search");
  await page.getByRole("searchbox").first().fill("").catch(async () => {
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Backspace");
  });
  await check("Clearing the search brings every link back", async () => (await header.textContent())?.trim() === `· ${total}`, { timeout: 10_000 });

  await step("⌘A selects all 1,500 from the first page; the actions wait while the rows past the loaded pages are read");
  await page.reload();
  await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
  // The rows read by id answer slowly, so the waiting state is on screen long enough to check.
  await page.route(/\/api\/links\?ids=/, async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  requests.length = 0;
  await page.locator("body").click({ position: { x: 2, y: 2 } }).catch(() => undefined);
  await page.keyboard.press("ControlOrMeta+A");
  await check(`The bar says ${total} selected`, () => selected(total).isVisible(), { timeout: 10_000 });
  await check("The ids came from GET /api/links/ids", () => requests.some((r) => r === "GET /api/links/ids"));
  const autoTag = page.locator('[aria-label="Selected link actions"]').getByRole("button", { name: /^Auto-tag/ });
  await check("Auto-tag waits while the rows load", () => autoTag.isDisabled());
  await autoTag.locator("xpath=..").hover();
  await check("It says how many links are loading", () => page.getByRole("tooltip").filter({ hasText: /^Loading \d+ links…$/ }).first().isVisible());
  await shot("04-select-all-loading");
  const reads = () => requests.filter((r) => r.startsWith("GET /api/links?ids="));
  await check("Auto-tag is ready once every selected row is read", () => autoTag.isEnabled(), { timeout: 30_000 });
  const loadedFirst = 50;
  await check(`The ${total - loadedFirst} rows past the first page were read 100 at a time (${reads().length} requests)`, () =>
    reads().length === Math.ceil((total - loadedFirst) / 100) && reads().every((r) => decodeURIComponent(r).split("=")[1]!.split(",").length <= 100));
  await page.unroute(/\/api\/links\?ids=/);

  await step("Auto-tag's counts and confirm dialogs equal main's, counted over the whole library");
  const noContent = library.filter(lacksContent).length;
  const manual = library.filter((l) => l.tags.some((t) => t.origin === "manual")).length;
  await note("auto-tag-expected", { total, noContent, withContent: total - noContent, manual });
  await check(`The Auto-tag button says ${total - noContent}/${total}`, async () => ((await autoTag.textContent()) ?? "").includes(`${total - noContent}/${total}`));
  await autoTag.click();
  const noContentDialog = page.getByRole("alertdialog");
  await check(`"${noContent} of ${total} links have no content yet"`, () => noContentDialog.getByRole("heading", { name: `${noContent} of ${total} links have no content yet` }).isVisible());
  await check(`It offers "Auto-tag ${total - noContent} with content"`, () => noContentDialog.getByRole("button", { name: `Auto-tag ${total - noContent} with content` }).isVisible());
  await shot("05-no-content-dialog");
  await noContentDialog.getByRole("button", { name: `Auto-tag ${total - noContent} with content` }).click();
  const replaceDialog = page.getByRole("alertdialog");
  await check(`"${manual} links have manually added tags"`, () => replaceDialog.getByText(new RegExp(`^${manual} links have manually added\\s+tags`)).isVisible());
  await check(`It offers "Auto-tag ${total} links"`, () => replaceDialog.getByRole("button", { name: `Auto-tag ${total} links` }).isVisible());
  await shot("06-replace-dialog");
  await replaceDialog.getByRole("button", { name: "Cancel" }).click();
  await page.keyboard.press("Escape");
  await check("Escape clears the selection", async () => (await page.getByRole("button", { name: / selected$/ }).count()) === 0);

  await step("A score lens view sorts by score across pages, as main did");
  const scoreLens = lenses.find((l) => l.type === "score")!;
  const scoreOf = (l: Row) => {
    const a = l.lens_results.find((r) => r.lens_id === scoreLens.id)?.answer;
    return a?.type === "score" ? a.score! : -1;
  };
  const inLens = ordered.filter((l) => l.lens_results.some((r) => r.lens_id === scoreLens.id));
  const byScore = [...inLens].sort((a, b) => scoreOf(b) - scoreOf(a));
  await page.getByRole("button", { name: new RegExp(`^${scoreLens.name}`) }).first().click();
  await check(`The header counts ${byScore.length} links with a ${scoreLens.name} result`, async () => (await header.textContent())?.trim() === `· ${byScore.length}`, { timeout: 15_000 });
  const lensIds = new Map<number, string>();
  for (let i = 0; i < 200; i++) {
    const items = await page.evaluate(() => {
      const listEl = document.querySelector<HTMLElement>("main [role=list]")!;
      const out = [...listEl.querySelectorAll<HTMLElement>("[role=listitem]")].map((el) => [Number(el.getAttribute("aria-posinset")), el.querySelector<HTMLElement>("[data-pick-id]")?.dataset.pickId ?? ""] as const);
      listEl.parentElement!.scrollBy({ top: listEl.parentElement!.clientHeight });
      return out;
    });
    for (const [pos, id] of items) lensIds.set(pos, id);
    if (lensIds.has(byScore.length)) break;
    await page.waitForTimeout(40);
  }
  await note("lens", { lens: scoreLens.name, expected: byScore.length, drawn: lensIds.size });
  await check(`Every one of the ${byScore.length} rows is in main's order: score first, then newest save`, () =>
    lensIds.size === byScore.length && byScore.every((l, i) => lensIds.get(i + 1) === l.id));
  await shot("07-lens-by-score");

  await step("Browser: saved badges come from one lookup after the tabs settle, and new tabs ask only for their own URLs");
  const savedTabs = ordered.slice(1200, 1210).map((l) => l.url);
  const others = Array.from({ length: 5 }, (_, i) => `https://other${i}.qa.example/page`);
  await installExtensionBridge(page, fakeBridge);
  await page.route(/https:\/\/[a-z0-9-]+\.(qa\.example|example)\/.*/, (route) => route.abort());
  const lookups: string[][] = [];
  const answers: { status: number; found: number }[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/links/lookup") lookups.push((JSON.parse(r.postData() ?? "{}") as { urls: string[] }).urls);
  });
  page.on("response", async (r) => {
    if (new URL(r.url()).pathname !== "/api/links/lookup") return;
    const body = (await r.json().catch(() => ({}))) as { links?: unknown[] };
    answers.push({ status: r.status(), found: body.links?.length ?? -1 });
  });
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: [...savedTabs, ...others] } as never, { openBrowser: true });
  const tabs = page.locator("[data-tab-id]");
  await check("The Browser view lists 15 tabs", async () => (await tabs.count()) === 15, { timeout: 20_000 });
  // The badge's own text: "unsaved0.qa.example" also contains the word.
  const badges = page.locator("[data-tab-id]").filter({ has: page.getByText("Saved", { exact: true }) });
  await check("The 10 tabs whose links are saved (rows 1,201 to 1,210, never loaded) show Saved", async () => (await badges.count()) === 10, { timeout: 10_000 });
  await check("One lookup asked for the 15 URLs", () => lookups.length === 1 && lookups[0]!.length === 15);
  await note("first-lookup", { lookups, answers });
  await shot("08-browser-saved");
  await page.evaluate((urls) => (window as unknown as { fakeTabs: (u: string[]) => void }).fakeTabs(urls), [...savedTabs, ...others, ordered[1300]!.url, "https://other9.qa.example/page"]);
  await check("Two new tabs are listed", async () => (await tabs.count()) === 17, { timeout: 10_000 });
  await check("The saved one shows Saved", async () => (await badges.count()) === 11, { timeout: 10_000 });
  await check("The second lookup asked only for the 2 new URLs", () => lookups.length === 2 && lookups[1]!.length === 2);
  for (let i = 0; i < 20; i++) {
    await page.evaluate((urls) => (window as unknown as { fakeTabs: (u: string[]) => void }).fakeTabs(urls), i % 2 ? [...savedTabs].reverse() : [...savedTabs, ...others]);
    await page.waitForTimeout(30);
  }
  await settle(page);
  await page.waitForTimeout(500);
  await note("lookups", lookups.map((u) => u.length));
  await check("Switching between known tabs 20 times asked nothing more", () => lookups.length === 2);
  page.off("request", track);
}) satisfies Journey;
