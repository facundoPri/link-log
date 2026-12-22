// panel-overflow: with the link side panel open there is no horizontal scroll at 768, 1024, 1280 and 1440 px, with the
// sidebar expanded and as a rail, and with the panel at its maximum (FAC-602). Three things are measured at every case:
// the document is no wider than the window, nothing on screen reaches past the window's right edge, and no scroll
// container scrolls sideways. Captures at 1024, 1280 and 1440 px.
import { settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

/** In the page (it uses nothing from this file): what is wider than the window. */
function measure() {
  const vw = innerWidth;
  const label = (el: Element) => el.tagName.toLowerCase() + (el.getAttribute("aria-label") ? `[aria-label="${el.getAttribute("aria-label")}"]` : "") + (typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).slice(0, 3).join(".")}` : "");
  const past: string[] = [];
  const sideways: string[] = [];
  for (const el of document.body.querySelectorAll<HTMLElement>("*")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || getComputedStyle(el).position === "fixed") continue;
    if (r.right > vw + 1 && past.length < 8) past.push(`${label(el)} right=${Math.round(r.right)}`);
    const ox = getComputedStyle(el).overflowX;
    if ((ox === "auto" || ox === "scroll") && el.scrollWidth > el.clientWidth + 1 && sideways.length < 8) sideways.push(`${label(el)} ${el.scrollWidth}>${el.clientWidth}`);
  }
  const aside = document.querySelector<HTMLElement>("aside:has([aria-label='Resize inspector'])");
  return { vw, scrollWidth: document.documentElement.scrollWidth, panel: aside ? Math.round(aside.getBoundingClientRect().width) : null, past, sideways };
}

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const url = fixture("article", "one");
  await step("Save a link and open it");
  await api.send("POST", "/links", { url, tags: ["qa-a-rather-long-tag-name-for-the-row", "qa-another-long-tag-name", "qa-short", "qa-third-long-tag-name-here"] });
  const link = await check("API: the link is ready", async () => {
    const l = await api.link(url);
    return l && !l.processing && l;
  }, { timeout: 60_000 });
  await page.reload();
  await page.getByText(link.title, { exact: true }).first().click();
  const handle = page.getByRole("separator", { name: "Resize inspector" });
  const toggle = page.getByRole("button", { name: "Toggle sidebar" });
  const sidebarWidth = () => page.evaluate(() => Math.round(document.querySelector("aside")!.getBoundingClientRect().width));

  /** Drag the panel's edge to the far left, which the cap stops at the widest it may be. */
  const widest = async () => {
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, 450);
    await page.mouse.down();
    await page.mouse.move(2, 450, { steps: 10 });
    await page.mouse.up();
  };

  const failures: string[] = [];
  for (const mode of ["expanded", "rail"] as const) {
    await step(`Sidebar ${mode}`);
    const isRail = (await sidebarWidth()) === 48;
    if ((mode === "rail") !== isRail) await toggle.click();
    await check(`The sidebar is ${mode}`, async () => ((await sidebarWidth()) === 48) === (mode === "rail"));
    for (const width of [768, 1024, 1280, 1440]) {
      for (const size of ["default", "max"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await settle(page);
        // Below 1100px the panel is a drawer without a handle, so "max" is the same page as "default" there.
        if (size === "max" && (await handle.count()) === 0) continue;
        if (size === "max") await widest();
        else if ((await handle.count()) > 0) await handle.dblclick();
        await settle(page);
        for (const tab of ["Content", "Links", "Analysis", "Details"]) {
          await page.getByRole("region", { name: tab, exact: true }).scrollIntoViewIfNeeded();
          await settle(page);
          const m = await page.evaluate(measure);
          const name = `${mode}-${width}-${size}-${tab}`;
          await note(name, m);
          if (width !== 768 && tab === "Content") await shot(name);
          if (m.scrollWidth > m.vw + 1 || m.past.length || m.sideways.length) failures.push(`${name}: scrollWidth ${m.scrollWidth} of ${m.vw}; panel ${m.panel}; past [${m.past.join(", ")}]; sideways [${m.sideways.join(", ")}]`);
        }
      }
    }
  }
  // The app root clips what slides in, but an overflow-hidden root can still be scrolled sideways by a focus or a find: while the
  // panel slides in, or the window crosses the 1100px switch between aside and drawer, nothing may widen it.
  await step("Sample the app root on every frame while the panel opens and the window crosses 1100px");
  await page.setViewportSize({ width: 1280, height: 900 });
  await settle(page);
  const sample = () => page.evaluate(() => {
    const root = document.querySelector<HTMLElement>(".group\\/app")!;
    (window as any).__wide = 0;
    const tick = () => { root.scrollLeft = 1000; (window as any).__wide = Math.max((window as any).__wide, root.scrollLeft); root.scrollLeft = 0; requestAnimationFrame(tick); };
    tick();
  });
  await page.keyboard.press("Escape");
  await settle(page);
  await sample();
  await page.getByText(link.title, { exact: true }).first().click();
  await page.waitForTimeout(500);
  const slide = await page.evaluate(() => (window as any).__wide as number);
  await note("slide-in", { slide });
  if (slide > 0) failures.push(`the app root scrolls sideways by ${slide}px while the panel slides in`);
  await page.evaluate(() => ((window as any).__wide = 0));
  for (const w of [1120, 1080, 1120, 1080]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForTimeout(400);
  }
  const wide = await page.evaluate(() => (window as any).__wide as number);
  await note("switch", { wide });
  if (wide > 0) failures.push(`the app root scrolls sideways by ${wide}px while crossing 1100px`);
  // FAC-602, owner's capture: opening links in a scrolled list left the whole app scrolled (sidebar cut at LENSES, white
  // below, a window scrollbar). Open links by click and by keyboard, several in a row, and nothing may scroll: not the
  // window, the document, the app root (which overflow-hidden would let a focus or scrollIntoView move), or main.
  await step("Open links by click and keyboard in a scrolled list at 1000, 1100 and 1280px");
  const urls = Array.from({ length: 40 }, (_, i) => fixture("article", `row${i}`));
  await api.send("POST", "/import", { urls });
  await check("API: the 40 links are ready", async () => (await api.library()).links.filter((l: any) => urls.includes(l.original_url ?? l.url) && !l.processing).length === 40, { timeout: 90_000 });
  const scrolled = () => page.evaluate(() => {
    const root = document.querySelector<HTMLElement>(".group\\/app")!;
    const se = document.scrollingElement!;
    return { win: [scrollX, scrollY], doc: [se.scrollLeft, se.scrollTop], root: [root.scrollLeft, root.scrollTop] };
  });
  for (const width of [1000, 1100, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    await page.reload();
    await settle(page);
    const rows = page.getByText(/QA article panel-overflow-.*\/row\d+/);
    /**
     * The nth of this journey's rows in list order (newest saved first, as the UI sorts). The list draws only the rows
     * near the viewport (FAC-599), so it scrolls from the top until that row is drawn.
     */
    const nthRow = async (n: number) => {
      const when = (l: any) => l.last_saved_at ?? l.created_at;
      const mine = (await api.library()).links.filter((l: any) => urls.includes(l.original_url ?? l.url)).sort((a: any, b: any) => when(b).localeCompare(when(a)));
      const row = page.getByText(mine[n].title, { exact: true });
      await page.evaluate(() => document.querySelector("main [role=list]")!.parentElement!.scrollTo({ top: 0 }));
      // Each step waits for the list to draw the rows it scrolled to, so no row is skipped.
      for (let i = 0; i < 40 && !(await row.count()); i++) {
        await page.evaluate(() => {
          const s = document.querySelector("main [role=list]")!.parentElement!;
          s.scrollTop += s.clientHeight / 2;
        });
        await page.waitForTimeout(100);
      }
      return row;
    };
    await rows.first().click();
    await sample();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(60);
    }
    // The document itself must not be scrollable: a focus, a find or a scrollIntoView can move it, and then the app stays
    // shifted with white below (the owner's capture). Try to scroll it, and read how tall it is.
    const doc = await page.evaluate(() => {
      scrollTo(10000, 10000);
      const r = { y: scrollY, x: scrollX, height: document.documentElement.scrollHeight, inner: innerHeight };
      scrollTo(0, 0);
      return r;
    });
    await note(`document-${width}`, doc);
    if (doc.y || doc.x) failures.push(`${width}px: the document scrolls to ${doc.x},${doc.y}; it is ${doc.height}px tall in a ${doc.inner}px window`);
    // A person scrolling: real wheel events over the sidebar, the list and the panel, far past each one's end. A scroll
    // that reaches the end of an area chains to the document, which is how it ends up scrolled.
    const wheelAt = async (name: string, x: number, y: number) => {
      await page.mouse.move(x, y);
      for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 1500);
      for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -1500);
      await page.mouse.wheel(0, 3000);
      await page.waitForTimeout(150);
      const at = await scrolled();
      for (const [where, [px, py]] of Object.entries(at)) if (px || py) failures.push(`${width}px: wheel over the ${name} scrolled the ${where} to ${px},${py}`);
      await page.evaluate(() => scrollTo(0, 0));
    };
    await wheelAt("sidebar", 20, 300);
    await wheelAt("list", width >= 1100 ? 300 : 300, 300);
    await wheelAt("panel", width - 100, 300);
    await wheelAt("window's right edge", width - 2, 650);
    const keys = await scrolled();
    // Below 1100px the panel is a modal drawer, so more rows are clicked only beside the aside.
    if (width >= 1100)
      for (const n of [8, 15]) {
        await page.keyboard.press("Escape");
        await settle(page);
        await (await nthRow(n)).click();
      }
    await page.waitForTimeout(500);
    const pos = await scrolled();
    const forced = await page.evaluate(() => (window as any).__wide as number);
    await note(`rows-${width}`, { keys, pos, forced });
    for (const [where, [x, y]] of Object.entries(keys)) if (x || y) failures.push(`${width}px: after keyboard navigation the ${where} is scrolled to ${x},${y}`);
    await shot(`rows-${width}`);
    for (const [where, [x, y]] of Object.entries(pos)) if (x || y) failures.push(`${width}px: after opening links the ${where} is scrolled to ${x},${y}`);
    if (forced) failures.push(`${width}px: the app root can be scrolled sideways by ${forced}px while links open`);
  }
  // Later journeys share this instance: leave no links behind.
  const mine = (await api.library()).links.filter((l: any) => l.id === link.id || urls.includes(l.original_url ?? l.url)).map((l: any) => l.id);
  for (let i = 0; i < mine.length; i += 100) await api.send("POST", "/links/delete", { ids: mine.slice(i, i + 100) });
  await check("No horizontal overflow in any case", () => {
    if (failures.length) throw new Error(failures.join("\n"));
    return true;
  }, { timeout: 500 });
}) satisfies Journey;
