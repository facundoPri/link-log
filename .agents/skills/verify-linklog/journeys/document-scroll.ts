// document-scroll: with the link side panel open the document must never scroll (FAC-602, owner's capture: the whole page
// scrolled, white below the app, the sidebar cut off at the top). Seeds 230+ links in several tags, scrolls the list far down,
// opens links by click and by keyboard several in a row, and throws wheel and trackpad-like events (deltaX and deltaY) over
// the sidebar, the list, the toolbar, the panel and the window's right edge. After every step the document, the app root
// and the app's box are read: scrollTop and scrollLeft stay 0, and the app fills the window (no white below).
// Also: the panel opening animation never scrolls sideways, and a regression pass (sticky bars in the panel, tooltip,
// menu, popover, dialog, the sr-only live region, the 390px drawer). Widths 1000, 1024, 1280, 1440.
// The scroll and slide phases only collect their failures, so one run reports every width: the final checks throw.
import { settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

/** In the page (it uses nothing from this file): where the document, the app root and the app's box are. */
function pos() {
  const se = document.scrollingElement!;
  const root = document.querySelector<HTMLElement>(".group\\/app")!;
  const side = document.querySelector("aside");
  const b = root.getBoundingClientRect();
  return {
    docTop: se.scrollTop,
    docLeft: se.scrollLeft,
    rootTop: root.scrollTop,
    rootLeft: root.scrollLeft,
    docHeight: se.scrollHeight,
    innerHeight,
    appTop: Math.round(b.top),
    appBottom: Math.round(b.bottom),
    sidebarTop: side ? Math.round(side.getBoundingClientRect().top) : null,
    hScrollbar: se.scrollWidth > se.clientWidth,
  };
}
type Pos = ReturnType<typeof pos>;
const bad = (p: Pos) => {
  const r: string[] = [];
  if (p.docTop || p.docLeft) r.push(`document scrolled to ${p.docLeft},${p.docTop}`);
  if (p.rootTop || p.rootLeft) r.push(`app root scrolled to ${p.rootLeft},${p.rootTop}`);
  if (p.appTop !== 0 || Math.abs(p.appBottom - p.innerHeight) > 1) r.push(`app box ${p.appTop}..${p.appBottom} in a ${p.innerHeight}px window (white space)`);
  if (p.sidebarTop !== null && p.sidebarTop !== 0) r.push(`sidebar top at ${p.sidebarTop}`);
  if (p.hScrollbar) r.push("horizontal scrollbar");
  return r.join("; ");
};

/** In the page: the overlay (tooltip, menu, popover) last opened, as a rect. */
function popper() {
  const all = [...document.querySelectorAll<HTMLElement>("[data-radix-popper-content-wrapper]")];
  const el = all.at(-1)?.firstElementChild as HTMLElement | undefined;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { l: r.left, t: r.top, r: r.right, b: r.bottom, vw: innerWidth, vh: innerHeight, text: el.textContent?.slice(0, 40) ?? "" };
}
const gap = (a: { l: number; t: number; r: number; b: number }, b: { x: number; y: number; width: number; height: number }) =>
  Math.hypot(Math.max(0, a.l - (b.x + b.width), b.x - a.r), Math.max(0, a.t - (b.y + b.height), b.y - a.b));
const inside = (a: { l: number; t: number; r: number; b: number; vw: number; vh: number }) => a.l >= -1 && a.t >= -1 && a.r <= a.vw + 1 && a.b <= a.vh + 1;

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const scrollFails: string[] = [];
  const slideFails: string[] = [];
  const regressFails: string[] = [];
  const trace: { width: number; step: string; bad: string; pos: Pos }[] = [];

  await page.setViewportSize({ width: 1280, height: 700 });
  await step("Seed 230 links in several tags, two lenses and one long page");
  await api.ensure("/lenses", { name: "Worth reading?", type: "noul", question: "Is this worth reading?" });
  await api.ensure("/lenses", { name: "Is it recent?", type: "noul", question: "Is this recent?" });
  const urls = Array.from({ length: 230 }, (_, i) => fixture("article", `row${String(i).padStart(3, "0")}`));
  const longUrl = fixture("article-long", "long");
  for (let i = 0; i < 230; i += 100) await api.send("POST", "/import", { urls: urls.slice(i, i + 100), tags: i === 0 ? ["qa-reading"] : i === 100 ? ["qa-later", "qa-docs"] : [] });
  await api.send("POST", "/links", { url: longUrl });
  await check("API: every link is ready", async () => (await api.library()).links.filter((l: any) => [...urls, longUrl].includes(l.original_url ?? l.url) && !l.processing).length === 231, { timeout: 240_000 });
  const longLink = (await api.link(longUrl))!;

  const rows = page.getByText(/QA article document-scroll-.*\/row\d+/);
  const tap = (loc: ReturnType<typeof page.locator>, label: string) => loc.click({ timeout: 8000 }).catch((e: Error) => { throw new Error(`click ${label}: ${e.message.split("\n").filter(Boolean).slice(0, 14).join(" | ")}`); });
  const retries: string[] = [];
  /** Escape closes the drawer; if a dialog is still open after it settles, say so and press again. */
  const closeDrawer = async (label: string) => {
    for (let k = 0; k < 3; k++) {
      await page.keyboard.press("Escape");
      await settle(page);
      await page.waitForTimeout(150);
      if (!(await page.getByRole("dialog").count())) return;
      retries.push(`${label}: dialog still open after Escape ${k + 1}`);
    }
  };
  const at = async (width: number, label: string) => {
    const p = await page.evaluate(pos);
    const b = bad(p);
    trace.push({ width, step: label, bad: b, pos: p });
    if (b) scrollFails.push(`${width}px, ${label}: ${b}`);
    // Capture the first two failures of a width before putting it back (the picture of the owner's bug).
    if (b && scrollFails.filter((f) => f.startsWith(`${width}px`)).length <= 2) await shot(`bug-${width}-${scrollFails.length}`);
    // Put it back, so the next step is judged on its own.
    if (b) await page.evaluate(() => { document.scrollingElement!.scrollTo(0, 0); document.querySelector(".group\\/app")!.scrollTo(0, 0); });
    return p;
  };
  const wheelAt = async (width: number, name: string, x: number, y: number) => {
    await page.mouse.move(x, y);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 1500);
    await at(width, `wheel down over the ${name}`);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -1500);
    await at(width, `wheel up over the ${name}`);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(400, 0);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(-400, 0);
    await at(width, `sideways wheel over the ${name}`);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(160, 900);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(-160, 900);
    await page.mouse.wheel(0, 3000);
    await page.waitForTimeout(120);
    await at(width, `trackpad-like wheel (deltaX and deltaY) over the ${name}`);
  };

  for (const width of [1000, 1024, 1280, 1440]) {
    await step(`${width}px: scroll the list far down, open links by click and by keyboard, wheel over every area`);
    await page.setViewportSize({ width, height: 700 });
    await page.reload();
    await settle(page);
    // The list draws only the rows near the viewport (FAC-599): its size says how many links it holds.
    await check(`${width}px: the list is there, with every seeded link`, async () => (await rows.count()) > 0 && Number(await page.locator("main [role=listitem]").first().getAttribute("aria-setsize")) >= 231);
    const drawer = width < 1100;

    // 2. The opening animation, sampled on every frame, natural and with the app root pushed sideways.
    await page.evaluate(() => {
      const root = document.querySelector<HTMLElement>(".group\\/app")!;
      const w = window as any;
      w.__s = { frames: 0, doc: 0, root: 0, forced: 0, wide: 0 };
      const tick = () => {
        const se = document.scrollingElement!;
        w.__s.frames++;
        w.__s.doc = Math.max(w.__s.doc, se.scrollLeft);
        w.__s.root = Math.max(w.__s.root, root.scrollLeft);
        w.__s.wide = Math.max(w.__s.wide, se.scrollWidth - innerWidth);
        root.scrollLeft = 1000;
        w.__s.forced = Math.max(w.__s.forced, root.scrollLeft);
        root.scrollLeft = 0;
        w.__stop || requestAnimationFrame(tick);
      };
      tick();
    });
    await tap(rows.first(), `${width} first row`);
    await page.waitForTimeout(700);
    const s = await page.evaluate(() => { (window as any).__stop = true; return (window as any).__s as Record<string, number>; });
    await note(`slide-${width}`, s);
    if (s.frames < 10) slideFails.push(`${width}px: only ${s.frames} frames were sampled while the panel opened`);
    if (s.doc || s.root || s.wide) slideFails.push(`${width}px: while the panel opened the document scrolled sideways by ${s.doc}, the app root by ${s.root}, scrollWidth over the window by ${s.wide}`);
    if (s.forced) slideFails.push(`${width}px: the app root can be pushed sideways by ${s.forced}px while the panel opens`);
    await shot(`panel-open-${width}`);
    await at(width, "panel opened by click");

    // Scroll the list far down with real wheel input.
    await page.mouse.move(450, 400);
    for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 2000);
    await page.waitForTimeout(300);
    await at(width, "list scrolled far down");

    // Open several visible rows by click.
    const visible = await rows.evaluateAll((els, vh) => els.flatMap((el, i) => { const r = el.getBoundingClientRect(); return r.top > 70 && r.bottom < vh - 20 && r.left > 0 ? [i] : []; }), 700);
    await note(`visible-${width}`, { visible: visible.length });
    for (const [n, i] of [0, 3, 6, 2].map((k, n) => [n, visible[Math.min(k, visible.length - 1)]] as const)) {
      if (drawer) await closeDrawer(`${width}px`);
      await tap(rows.nth(i), `${width} scrolled-list click ${n + 1}`);
      await page.waitForTimeout(250);
      await at(width, `click ${n + 1} in the scrolled list`);
    }
    await shot(`scrolled-list-${width}`);

    // By keyboard: the active row moves and scrolls into view.
    if (drawer) await closeDrawer(`${width}px`);
    await tap(rows.nth(visible[1]), `${width} keyboard start`);
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(60);
      if (i % 4 === 3) await at(width, `keyboard ArrowDown ${i + 1}`);
    }
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowUp");
    await at(width, "keyboard ArrowUp 6");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(250);
    await at(width, "keyboard Enter");

    // Wheel and trackpad-like events over every area, the panel's edges included.
    const handle = await page.getByRole("separator", { name: "Resize inspector" }).boundingBox().catch(() => null);
    // Below 1100px the panel is a modal drawer: the sidebar, list and toolbar are wheeled with it closed.
    if (drawer) await closeDrawer(`${width}px`);
    await wheelAt(width, "sidebar", 20, 300);
    await wheelAt(width, "list", 450, 300);
    await wheelAt(width, "toolbar", 450, 25);
    if (drawer) {
      const v = await rows.evaluateAll((els) => els.flatMap((el, i) => { const r = el.getBoundingClientRect(); return r.top > 70 && r.bottom < 680 && r.left > 0 ? [i] : []; }));
      await tap(rows.nth(v[0]), `${width} drawer reopen`);
      await settle(page);
    }
    await wheelAt(width, "panel", width - 150, 300);
    await wheelAt(width, "panel's left edge", handle ? handle.x + handle.width / 2 : width - 420, 300);
    await wheelAt(width, "window's right edge", width - 2, 650);
    // Chrome on macOS rubber-bands a page that cannot scroll (a compositor effect: scrollTop stays 0 and it springs back), so let
    // it settle before the capture.
    await page.waitForTimeout(1500);
    await shot(`after-wheel-${width}`);
    await page.keyboard.press("Escape");
    await settle(page);
  }
  await note("trace", trace);

  // 3. Regression, at 1280px with the panel open.
  await step("Regression at 1280px: sticky bars, tooltip, menu, popover, dialog, live region");
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.reload();
  await settle(page);
  await page.getByText(longLink.title, { exact: true }).first().click();
  await settle(page);
  const tabs = page.getByRole("tab", { name: /^Content/ });
  await check("The panel shows the long page", () => tabs.isVisible());
  const sticky = () => page.evaluate(() => {
    const list = [...document.querySelectorAll<HTMLElement>("[role=tablist]")].find((l) => l.textContent?.startsWith("Content"))!;
    let sc: HTMLElement | null = list.parentElement;
    while (sc && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement;
    const e = [...document.querySelectorAll<HTMLElement>("*")].find((x) => x.textContent === "Editing" && getComputedStyle(x.parentElement!).position === "sticky");
    return { position: getComputedStyle(list).position, scrolled: sc!.scrollTop, gap: Math.round(list.getBoundingClientRect().top - sc!.getBoundingClientRect().top), editing: e ? Math.round(e.parentElement!.getBoundingClientRect().top - sc!.getBoundingClientRect().top) : null };
  });
  await page.getByText("TAIL-MARKER", { exact: true }).waitFor({ state: "attached" });
  await page.mouse.move(1100, 400);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 700);
  await page.waitForTimeout(300);
  await at(1280, "panel scrolled");
  const st = await sticky();
  await note("sticky-tabs", st);
  if (st.position !== "sticky" || st.scrolled < 200 || st.gap !== 0) regressFails.push(`the panel's tab bar is not stuck to the top after scrolling the panel ${st.scrolled}px: ${JSON.stringify(st)}`);
  await shot("sticky-tabs");
  await page.getByRole("button", { name: "Edit content" }).click();
  await page.waitForTimeout(400);
  for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 500);
  await page.waitForTimeout(300);
  const ed = await sticky();
  await note("sticky-editing", ed);
  if (ed.editing === null || Math.abs(ed.editing - 36) > 2) regressFails.push(`the panel's "Editing" bar is not stuck below the tab bar: ${JSON.stringify(ed)}`);
  await shot("sticky-editing");
  await page.keyboard.press("Escape");
  await at(1280, "after sticky checks");

  // The list's header (toolbar) stays put while the list scrolls: nothing in the list is sticky, the toolbar is outside the scroller.
  await page.keyboard.press("Escape");
  const toolbar = page.getByRole("button", { name: "Add link" }).first();
  await page.mouse.move(450, 400);
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 2000);
  await page.waitForTimeout(200);
  const tb = await toolbar.boundingBox();
  await note("toolbar-while-scrolled", tb);
  if (!tb || tb.y < 0 || tb.y > 60) regressFails.push(`the toolbar's Add link button is at y=${tb?.y} with the list scrolled`);

  for (let i = 0; i < 12; i++) await page.mouse.wheel(0, -3000);
  await page.waitForTimeout(300);
  await at(1280, "list back at the top");

  // Tooltip.
  const domain = page.getByRole("button", { name: /article\.qa\.example/ }).first();
  const domBox = await domain.boundingBox();
  await domain.hover();
  await check("Tooltip shows", () => page.getByRole("tooltip").first().isVisible(), { timeout: 3000 }).catch(() => regressFails.push("the domain tooltip does not show"));
  const tipBox = await page.evaluate(popper);
  await note("tooltip", { tipBox, domBox });
  if (tipBox && domBox && (!inside(tipBox) || gap(tipBox, domBox) > 24)) regressFails.push(`the tooltip is off its trigger or the window: ${JSON.stringify(tipBox)} vs ${JSON.stringify(domBox)}`);
  await shot("tooltip");
  await page.mouse.move(700, 20);

  // Menu.
  const row = rows.first();
  await row.hover();
  const actions = page.getByRole("button", { name: "Link actions" }).first();
  const actBox = await actions.boundingBox();
  await actions.click();
  const menu = page.getByRole("menu");
  await check("Row menu opens", () => menu.isVisible()).catch(() => regressFails.push("the row's Link actions menu does not open"));
  const menuBox = await page.evaluate(popper);
  await note("menu", { menuBox, actBox });
  if (menuBox && actBox && (!inside(menuBox) || gap(menuBox, actBox) > 24)) regressFails.push(`the row menu is off its trigger or the window: ${JSON.stringify(menuBox)} vs ${JSON.stringify(actBox)}`);
  await shot("menu");
  await page.keyboard.press("Escape");

  // Popover: the panel's Add tag.
  await rows.first().click();
  await settle(page);
  const addTag = page.getByRole("button", { name: "Add tag" }).first();
  const addBox = await addTag.boundingBox();
  await addTag.click();
  await page.waitForTimeout(400);
  const popBox = await page.evaluate(popper);
  await note("popover", { popBox, addBox });
  if (!popBox) regressFails.push("the Add tag popover does not open");
  else if (!inside(popBox) || (addBox && gap(popBox, addBox) > 24)) regressFails.push(`the Add tag popover is off its trigger or the window: ${JSON.stringify(popBox)} vs ${JSON.stringify(addBox)}`);
  await shot("popover");
  await page.keyboard.press("Escape");
  await at(1280, "after popover");

  // Dialog: the command palette.
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: "Commands" });
  await check("Commands dialog opens", () => dialog.isVisible()).catch(() => regressFails.push("the Commands dialog does not open"));
  const dBox = await dialog.boundingBox();
  await note("dialog", dBox);
  if (dBox && (dBox.x < 0 || dBox.y < 0 || dBox.x + dBox.width > 1281 || dBox.y + dBox.height > 701)) regressFails.push(`the Commands dialog is outside the window: ${JSON.stringify(dBox)}`);
  await shot("dialog");
  await page.keyboard.press("Escape");
  await at(1280, "after dialog");

  // The sr-only live region: its text follows the selection.
  const live = page.locator("p.sr-only[role=status]").first();
  const liveFor = async (text: string) => { await check(`Live region says "${text}"`, async () => (await live.textContent()) === text, { timeout: 2500 }).catch(async () => regressFails.push(`the live region does not say "${text}"; it says "${await live.textContent().catch(() => "(gone)")}"`)); };
  const titles = await rows.evaluateAll((els) => els.slice(0, 3).map((e) => e.textContent!.trim()));
  await page.getByRole("checkbox", { name: `Select ${titles[0]}` }).click();
  await liveFor("1 link selected");
  await page.getByRole("checkbox", { name: `Select ${titles[1]}` }).click();
  await liveFor("2 links selected");
  await page.getByRole("checkbox", { name: `Select ${titles[2]}` }).click();
  await liveFor("3 links selected");
  await shot("live-region");
  await page.getByRole("button", { name: "Clear selection" }).first().click();
  await liveFor("");
  await at(1280, "after live region");

  // Mobile with the drawer.
  await step("Mobile 390px: the drawer");
  await page.setViewportSize({ width: 390, height: 780 });
  await page.reload();
  await settle(page);
  await rows.first().click();
  const sheet = page.getByRole("dialog").last();
  await check("The drawer opens at 390px", () => sheet.isVisible()).catch(() => regressFails.push("the drawer does not open at 390px"));
  await settle(page);
  const sBox = await sheet.boundingBox();
  await note("drawer-390", sBox);
  if (!sBox || sBox.x < -1 || sBox.x + sBox.width > 391 || sBox.y < -1 || sBox.y + sBox.height > 781) regressFails.push(`the drawer is outside the window: ${JSON.stringify(sBox)}`);
  await shot("drawer-390");
  await wheelAt(390, "drawer", 195, 400);
  await wheelAt(390, "drawer's edge", 388, 400);
  await page.keyboard.press("Escape");
  await settle(page);
  await page.mouse.move(195, 400);
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 2000);
  await at(390, "list scrolled");
  await rows.first().click().catch(() => {});
  await shot("list-390");
  await page.keyboard.press("Escape");

  // Later journeys share this instance: leave no links behind.
  const mine = (await api.library()).links.filter((l: any) => [...urls, longUrl].includes(l.original_url ?? l.url)).map((l: any) => l.id);
  for (let i = 0; i < mine.length; i += 100) await api.send("POST", "/links/delete", { ids: mine.slice(i, i + 100) });
  await note("results", { scrollFails, slideFails, regressFails, retries });

  const none = (name: string, fails: string[]) => check(name, () => { if (fails.length) throw new Error(fails.join("\n")); return true; }, { timeout: 500 });
  await none("Scrolling, clicking and keyboard never scroll the document: scrollTop and scrollLeft stay 0, no white space (1000, 1024, 1280, 1440, 390px)", scrollFails);
  await none("The panel's opening animation never scrolls sideways", slideFails);
  await none("Sticky bars, tooltip, menu, popover, dialog and live region still work", regressFails);
}) satisfies Journey;
