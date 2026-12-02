// narrow-widths: the Library and Browser headers at 390, 320 and 1100 px with the panel at its maximum (FAC-527, FAC-580, FAC-568).
// Every toolbar control is inside the viewport, whole and not overlapping another; name and count show together ("All links · N",
// "Browser · N tabs") or not at all; "Deselect all" is whole with any count; the panel's stored width survives the cap.
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import type { Page } from "playwright-core";
import { settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const TABS = 60;

/** In the page (it uses nothing from this file): what is wrong with the header row, as a list of sentences. */
function headerProblems() {
  const problems: string[] = [];
  const h1 = document.querySelector("h1")!;
  const row = h1.parentElement!;
  const vw = innerWidth;
  const rr = row.getBoundingClientRect();
  if (row.scrollWidth > row.clientWidth + 1) problems.push(`the row scrolls: ${row.scrollWidth} > ${row.clientWidth}`);
  const boxes: { name: string; r: DOMRect }[] = [];
  for (const el of row.querySelectorAll<HTMLElement>("button, input, [role=checkbox]")) {
    if (el.closest(".overflow-hidden:not(.group\\/app)")) continue; // filter chips (the app root is overflow-clip now, was overflow-hidden)
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const name = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? el.tagName;
    boxes.push({ name, r });
    if (r.left < -0.5 || r.right > vw + 0.5) problems.push(`"${name}" is outside the viewport (${Math.round(r.left)}..${Math.round(r.right)} of ${vw})`);
    if (r.right > rr.right + 0.5 || r.left < rr.left - 0.5) problems.push(`"${name}" is outside the header row`);
  }
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i].r, b = boxes[j].r;
      // The Clear button sits inside the search input on purpose.
      if ([boxes[i].name, boxes[j].name].includes("Clear search") && [boxes[i].name, boxes[j].name].some((n) => /^Search (links|tabs)$/.test(n))) continue;
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) problems.push(`"${boxes[i].name}" overlaps "${boxes[j].name}"`);
    }
  // The heading: whole (name at least 6rem, count not clipped, right of the checkbox and left of the search) or hidden.
  const hr = h1.getBoundingClientRect();
  const [name, count] = [h1.children[0] as HTMLElement, h1.children[1] as HTMLElement];
  const shown = hr.width > 8 && hr.height > 8;
  if (shown) {
    // The name is as wide as its text (no gap before the count) until it truncates, and it truncates no narrower than 96px.
    const nr = name.getBoundingClientRect();
    const cr = count.getBoundingClientRect();
    const truncated = name.scrollWidth > name.clientWidth + 1;
    if (truncated && nr.width < 95) problems.push(`the name truncates at ${Math.round(nr.width)}px, under 96`);
    if (!truncated && Math.abs(cr.left - nr.right - 6) > 1) problems.push(`the gap between the name and the count is ${Math.round((cr.left - nr.right) * 10) / 10}px, not 6`);
    if (count.scrollWidth > count.clientWidth + 1 || count.getBoundingClientRect().right > hr.right + 1) problems.push(`the count "${count.textContent}" is clipped`);
    if (!/^· \d+/.test(count.textContent!.trim())) problems.push(`the count reads "${count.textContent}"`);
    for (const b of boxes) if (Math.min(hr.right, b.r.right) - Math.max(hr.left, b.r.left) > 1 && Math.min(hr.bottom, b.r.bottom) - Math.max(hr.top, b.r.top) > 1) problems.push(`the heading overlaps "${b.name}"`);
  }
  // The "/" hint never sits over the placeholder, and filter chips are whole inside their container.
  const input = row.querySelector<HTMLInputElement>("input");
  const kbd = input?.parentElement?.querySelector<HTMLElement>("kbd");
  if (input && kbd && kbd.getBoundingClientRect().width > 0) {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const st = getComputedStyle(input);
    ctx.font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
    const textEnd = input.getBoundingClientRect().left + parseFloat(st.paddingLeft) + ctx.measureText(input.placeholder).width;
    if (textEnd > kbd.getBoundingClientRect().left) problems.push(`the "/" hint overlaps the placeholder "${input.placeholder}" (search ${Math.round(input.getBoundingClientRect().width)}px)`);
  }
  for (const chips of row.parentElement!.querySelectorAll<HTMLElement>(".overflow-hidden.gap-1\\.5, .flex-wrap.gap-1\\.5")) {
    const cr = chips.getBoundingClientRect();
    if (cr.width === 0) continue;
    for (const c of chips.children) {
      const r = c.getBoundingClientRect();
      if (r.right > cr.right + 0.5 || r.right > vw + 0.5 || ((c as HTMLElement).scrollWidth > (c as HTMLElement).clientWidth + 1 && getComputedStyle(c).overflow !== "visible")) problems.push(`the chip "${c.textContent?.trim()}" is cut off`);
    }
  }
  // The search gives way first: the title may hide only when it would not fit with the search at its 64px minimum.
  const search = row.querySelector<HTMLInputElement>("input")?.parentElement;
  const searchWidth = search ? Math.round(search.getBoundingClientRect().width) : 0;
  const cs = getComputedStyle(row);
  const inner = row.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const gap = parseFloat(cs.columnGap) || 0;
  const others = [...row.children].filter((c) => c !== h1 && (c as HTMLElement).getBoundingClientRect().width > 0);
  const titleMin = 96 + 6 + 36; // name at its minimum, the gap and a three-digit count
  const need = others.reduce((sum, c) => sum + (c.contains(search ?? null) && search ? c.getBoundingClientRect().width - searchWidth + 64 : c.getBoundingClientRect().width), 0) + gap * others.length + titleMin;
  if (!shown && need <= inner) problems.push(`the title is hidden but fits with the search at 64px: needs ${Math.round(need)} of ${Math.round(inner)}`);
  return { shown, searchWidth, title: h1.textContent?.replace(/\s+/g, " ").trim(), problems, viewport: vw };
}

/** In the page: is the "Deselect all" in the selection bar (text at 360px and up, icon below) whole and inside the bar? */
function deselectProblems() {
  const bar = document.querySelector<HTMLElement>('[aria-label="Selected link actions"]')!;
  const br = bar.getBoundingClientRect();
  const el = [...bar.querySelectorAll<HTMLElement>("*")].find((e) => (e.getAttribute("aria-label") === "Deselect all" || e.textContent === "Deselect all") && e.getBoundingClientRect().width > 0);
  if (!el) return { problems: ["Deselect all is not shown"] };
  const r = el.getBoundingClientRect();
  const line = el.closest<HTMLElement>(".truncate")!;
  const lr = line.getBoundingClientRect();
  const problems: string[] = [];
  if (r.right > lr.right + 0.5 || line.scrollWidth > line.clientWidth + 1) problems.push(`clipped: right ${Math.round(r.right)} of ${Math.round(lr.right)}, scroll ${line.scrollWidth} > ${line.clientWidth}`);
  if (r.left < br.left || r.right > br.right) problems.push("outside the bar");
  const icon = el.tagName.toLowerCase() === "svg";
  if (icon !== innerWidth < 360) problems.push(`${icon ? "an icon" : "text"} at ${innerWidth}px`);
  return { problems, line: line.textContent, icon };
}

function fakeBridge() {
  if (!sessionStorage.getItem("fakeBridge")) return;
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  const tabs = Array.from({ length: Number(sessionStorage.getItem("fakeTabs")) }, (_, i) => ({
    tabId: i + 1, tabInstanceId: `t-${i + 1}`, documentRevision: 1, windowId: 1, index: i, groupId: null, title: `Needle tab ${i + 1}`, url: `https://article.qa.example/tab-${i + 1}`, favIconUrl: null,
    status: "unloaded", active: false, pinned: false, audible: false, discarded: true, frozen: false,
    content: "sleeping", sleep: "unloaded", capturedAt: null, load: null, firstSeenAt: Date.now(),
  }));
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command } = data.request;
    if (command === "hello") return reply(id, { protocol: Number(sessionStorage.getItem("fakeProtocol")), extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: ["tabs", "groups", "capture"], contentAccess: true });
    if (command === "snapshot") return reply(id, { revision: 1, windowId: 1, tabs, groups: [], linklogTabs: 1, loadRun: null });
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    reply(id, {});
  });
}

const body: Journey = async ({ page, api, fixture, step, check, shot, note }) => {
  await page.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, body: "{}" }));
  await page.addInitScript(fakeBridge);
  const resize = async (width: number, height = 820) => {
    await page.setViewportSize({ width, height });
    await settle(page);
  };
  const header = async (label: string) => {
    await settle(page);
    const m = await page.evaluate(headerProblems);
    await note(label, m);
    await check(`${label}: no control is cut off, off screen or overlapping, and the title is whole or hidden (${m.shown ? m.title : "hidden"})`, async () => {
      if (m.problems.length) throw new Error(m.problems.join("; "));
      return true;
    }, { timeout: 500 });
    return m;
  };
  const noSideScroll = (label: string) => check(`${label}: the page does not scroll sideways`, () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  await step("Seed links");
  const seed = async (target: number) => {
    const have = (await api.library()).links.length;
    // POST /import takes up to 100 URLs, so seeding stays clear of the per-minute write limit.
    for (let i = have; i < target; i += 100)
      await api.send("POST", "/import", { urls: Array.from({ length: Math.min(100, target - i) }, (_, k) => fixture("article", `n${target}-${i + k}`)) });
    return (await api.library()).links.length;
  };
  let total = await seed(3);

  await step("Library at 390 and 320 px");
  for (const width of [390, 320]) {
    await resize(width);
    await page.reload();
    await check(`Library header is listed at ${width}px`, () => page.getByRole("button", { name: "Add link" }).first().isVisible());
    await header(`library-${width}`);
    await noSideScroll(`library-${width}`);
    await shot(`library-${width}`);
    await page.getByRole("textbox", { name: "Search links" }).fill("article");
    await header(`library-${width}-search`);
    await page.getByRole("textbox", { name: "Search links" }).fill("");
  }

  const deselect = async (n: number, sweep = false) => {
    total = await seed(n);
    for (const width of [390, 320]) {
      await resize(width);
      await page.reload();
      await check(`${total} links are listed at ${width}px`, () => page.getByRole("checkbox", { name: `Select all ${total} links` }).isVisible(), { timeout: 30_000 });
      await page.getByRole("checkbox", { name: `Select all ${total} links` }).click();
      const bar = page.getByLabel("Selected link actions");
      await check(`The bar says all ${total} are selected`, () => bar.getByText(`${total} selected`).first().isVisible());
      await settle(page);
      const d = await page.evaluate(deselectProblems);
      await note(`deselect-${total}-${width}`, d);
      await check(`Deselect all is whole with ${total} selected at ${width}px`, async () => {
        if (d.problems.length) throw new Error(d.problems.join("; "));
        return true;
      }, { timeout: 500 });
      await header(`library-${width}-${total}-selected`);
      await shot(`deselect-${total}-${width}`);
      await page.getByRole("button", { name: "Clear selection" }).click();
    }
    if (sweep) {
      // Every 5px from 320 to 420 with everything selected: Deselect all is whole, as an icon below 360px and as text from there.
      await page.getByRole("checkbox", { name: `Select all ${total} links` }).click();
      // Past the first page, every id arrives from the server (FAC-599): sweep once all are selected, as above.
      await check(`The bar says all ${total} are selected before the sweep`, () => page.getByLabel("Selected link actions").getByText(`${total} selected`).first().isVisible());
      const bad: string[] = [];
      for (let width = 320; width <= 420; width += 5) {
        await page.setViewportSize({ width, height: 820 });
        await settle(page);
        const d = await page.evaluate(deselectProblems);
        const h = await page.evaluate(headerProblems);
        if (d.problems.length || h.problems.length) bad.push(`${width}px: ${[...d.problems, ...h.problems].join("; ")}`);
      }
      await note(`sweep-${total}`, bad);
      await check(`${total} selected: Deselect all and the header are whole at every 5px from 320 to 420`, async () => {
        if (bad.length) throw new Error(bad.join(" | "));
        return true;
      }, { timeout: 500 });
      await page.getByRole("button", { name: "Clear selection" }).click();
    }
  };
  await step("Deselect all with every link selected: 3, 84 and 204");
  await deselect(Math.max(total, 3), true);
  await deselect(84);
  await deselect(204, true);

  await step("Library at 1100 px with the panel at its maximum, with and without a search");
  await resize(1100);
  await page.evaluate(() => localStorage.setItem("linklog.inspector", "720"));
  await page.reload();
  const title = (await api.library()).links[0].title;
  await check("A row is listed", () => page.getByText(title, { exact: true }).first().isVisible());
  await page.getByText(title, { exact: true }).first().click();
  const aside = page.locator("aside").filter({ has: page.getByRole("separator", { name: "Resize inspector" }) });
  await check("The panel is open", () => aside.isVisible());
  await settle(page);
  const geo = await check("The panel leaves the list 420px or more", async () => {
    const [panel, main] = await Promise.all([aside.boundingBox(), page.locator("main").boundingBox()]);
    return main!.width >= 419 && { panel: panel!.width, list: main!.width };
  });
  await note("panel-1100", geo);
  await header("library-1100-panel");
  await page.getByRole("textbox", { name: "Search links" }).fill("article");
  await header("library-1100-panel-search");
  await shot("panel-max-1100");

  await step("The stored width survives the cap: a click on the edge and a narrower window keep 720");
  await page.getByRole("textbox", { name: "Search links" }).fill("");
  const handle = page.getByRole("separator", { name: "Resize inspector" });
  const hb = (await handle.boundingBox())!;
  await page.mouse.click(hb.x + hb.width / 2, hb.y + 200);
  await check("Stored width is still 720 after a click on the edge", () => page.evaluate(() => localStorage.getItem("linklog.inspector") === "720"));
  await resize(1500);
  await check("At 1500px the panel is back at 720", async () => Math.abs((await aside.boundingBox())!.width - 720) <= 1);
  await resize(1100);
  await check("At 1100px it is capped again", async () => (await aside.boundingBox())!.width < 700);
  await page.evaluate(() => localStorage.removeItem("linklog.inspector"));

  await step("Browser with 60 tabs at 390, 320 and 1100 px");
  await page.evaluate((protocol) => {
    sessionStorage.setItem("fakeBridge", "1");
    sessionStorage.setItem("fakeProtocol", String(protocol));
    sessionStorage.setItem("fakeTabs", String(60));
  }, PROTOCOL_VERSION);
  const openBrowser = async (p: Page) => {
    await p.reload();
    await p.getByRole("button", { name: /^Browser/ }).click();
    await check(`${TABS} tabs are listed`, () => p.getByText("Needle tab 1", { exact: true }).first().isVisible());
  };
  // The sidebar's Browser button exists on a wide window only: open the view there, then narrow the window.
  await resize(1100);
  await openBrowser(page);
  for (const width of [1100, 900, 1500, 390, 320]) {
    await resize(width);
    await header(`browser-${width}`);
    await noSideScroll(`browser-${width}`);
    await shot(`browser-${width}`);
    await page.getByRole("textbox", { name: "Search tabs" }).fill("Needle tab 1");
    await header(`browser-${width}-search`);
    await check(`browser-${width}: the Clear chip is shown whole`, async () => {
      const b = page.getByRole("button", { name: "Clear", exact: true });
      const box = await b.boundingBox();
      return !!box && box.x + box.width <= width && (await b.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    });
    await shot(`browser-${width}-search`);
    await page.getByRole("textbox", { name: "Search tabs" }).fill("");
  }
};

// The 204 seeded links would make every journey that runs after this one slow (sidebar-resize Tabs through every row), so delete them.
export default (async (ctx) => {
  try {
    await body(ctx);
  } finally {
    const base = ctx.fixture("article", "x").slice(0, -1);
    const ids = (await ctx.api.library()).links.filter((l: { url: string }) => l.url.startsWith(base)).map((l: { id: string }) => l.id);
    for (let i = 0; i < ids.length; i += 100) await ctx.api.send("POST", "/links/delete", { ids: ids.slice(i, i + 100) });
  }
}) satisfies Journey;
