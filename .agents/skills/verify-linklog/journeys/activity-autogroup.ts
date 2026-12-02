// activity-autogroup (FAC-559): the rows of an Autogroup run in Activity stay inside their card, name the
// group in words (never `p:<uuid>`), start with the tab's title or URL, and the token tooltip never covers
// another row's title. FAC-565/FAC-566: the group chip's tooltip stays inside the viewport and off the other
// rows' titles, the tokens column has the same width and right edge in every row, and a title's tooltip opens
// only when the title is cut off. Checked at 1280, 390 and 320 px. Once the run is older than the retention
// window (FAC-359), the cron blanks its tabs' receipts and Activity names each row "Deleted tab".
import type { Page } from "playwright-core";
import type { Journey } from "../scripts/journey";

const LONG_GROUP = "Quarterly-planning-and-roadmap-reading-list-for-leaders";
const LONG_TITLE = "A very long tab title about quarterly planning, roadmaps and everything leadership reads before the review";

type Rect = { left: number; right: number; top: number; bottom: number };

/** Layout facts of the open Activity panel, read in the page: nothing here depends on classes. */
const layout = (page: Page) =>
  page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const box = dialog.querySelector('[data-slot="collapsible-content"]') as HTMLElement;
    const card = box.getBoundingClientRect();
    const outside = [...box.querySelectorAll("*")]
      .filter((el) => el.getBoundingClientRect().right > card.right + 0.5)
      .map((el) => el.textContent?.slice(0, 40) ?? el.tagName);
    const scrollers = [...dialog.querySelectorAll("*")].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === "auto");
    const chips = [...box.querySelectorAll('[data-variant="secondary"]')].map((chip) => {
      const [name, percent] = [...chip.children] as HTMLElement[];
      const c = chip.getBoundingClientRect(), p = percent!.getBoundingClientRect();
      return { name: name!.textContent, truncated: name!.scrollWidth > name!.clientWidth, ellipsis: getComputedStyle(name!).textOverflow, percent: percent!.textContent, percentInside: p.right <= c.right + 0.5 && p.width > 0 };
    });
    return { outside, dialogOverflow: dialog.scrollWidth - dialog.clientWidth, scrollers: scrollers.length, chips, text: box.innerText };
  });

export default (async ({ page, api, step, check, shot, note, d1 }) => {
  const consoleErrors: string[] = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  const { libraryId } = await api.get("/browser/catalog");
  const capture = (marker: string) => ({
    source: "dom", capturedAt: new Date().toISOString(), completeness: "complete", reasons: [], facts: [], description: "", siteName: "",
    markdown: `# Tab\n\n${marker}`,
  });
  const run = Date.now() % 100000;
  const pinned = `p:a10a9324-7b6c-4a79-af7e-a3f5f06964d${run % 10}`;
  const empty = `https://reading.example/${run}/untitled`;
  const request = {
    requestId: `activity-autogroup-${run}`, libraryId, sessionId: "journey", kind: "autogroup", catalogVersion: "v1",
    destinations: [
      { key: pinned, name: LONG_GROUP, description: "Plans and roadmaps" },
      { key: "g:local-1", name: "Cooking", description: "Recipes" },
    ],
    targets: [
      { targetKey: "t0", url: `https://reading.example/${run}/long`, title: LONG_TITLE, capture: capture(`jev:group=${LONG_GROUP}`) },
      { targetKey: "t1", url: empty, title: "", capture: capture(`jev:group=${LONG_GROUP}`) },
      { targetKey: "t2", url: `https://reading.example/${run}/short`, title: "Short title", capture: capture(`jev:group=${LONG_GROUP}`) },
    ],
  };

  await api.send("PUT", "/settings", { showCosts: true });

  await step("Run an Autogroup evaluation like the extension does, with a long group name and a tab without a title");
  const { batchId } = await api.send("POST", "/browser/evaluations", request);
  await check("API: every tab is evaluated", async () => {
    const b = (await api.library()).batches.find((x: { id: string }) => x.id === batchId);
    return b && b.active === 0 && b.done === 3;
  }, { timeout: 60_000 });
  const jobs = (await api.get(`/batches/${batchId}`)).jobs as { title: string; result: string }[];
  await check("API: the empty title falls back to the URL", () => jobs.some((j) => j.title === empty) && jobs.some((j) => j.title === LONG_TITLE));
  await check("API: the stored answer is the page's group key, as the extension needs it", () => jobs.every((j) => JSON.parse(j.result).answer.choice === pinned));

  const sheet = page.getByRole("dialog", { name: "Activity" });
  const row = (title: string) => sheet.getByText(title, { exact: true });
  const rect = (title: string) => row(title).evaluate((el): Rect => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });

  for (const [name, viewport] of [["default", { width: 1280, height: 820 }], ["390", { width: 390, height: 844 }], ["320", { width: 320, height: 640 }]] as const) {
    await step(`At ${name} width: open the run in Activity`);
    await page.setViewportSize(viewport);
    await page.waitForTimeout(500);
    const activity = page.getByRole("button", { name: /^(Activity|Extracting)/ }).first();
    // On a phone the sidebar is a drawer behind the toolbar toggle.
    // The sidebar can be open or closed when the viewport narrows: try the button, and open the drawer if it's off screen.
    if (!(await activity.isVisible()) || !(await activity.click({ timeout: 3000 }).then(() => true, () => false))) {
      await page.getByRole("button", { name: "Toggle sidebar" }).click();
      await activity.click();
    }
    await check("Activity lists the Autogroup run", () => sheet.getByText("Autogroup · open tabs").first().isVisible());
    const expanded = await sheet.getByText("Autogroup · open tabs").first().getAttribute("aria-expanded").catch(() => null);
    if (expanded !== "true") await sheet.getByText("Autogroup · open tabs").first().click();
    await check("every job row shows its title or URL", async () => (await row(LONG_TITLE).isVisible()) && (await row("Short title").isVisible()) && (await row(empty).isVisible()));
    await check("the chip names the group, with no internal id", async () => {
      const { text } = await layout(page);
      return text.includes("%") && !/\b[pg]:[\w-]{4,}/.test(text);
    });

    await step(`At ${name} width: nothing leaves the card and the chip truncates with its percentage visible`);
    const facts = await layout(page);
    await note(`layout-${name}`, facts);
    await check("no row goes past the card's right edge", () => facts.outside.length === 0);
    await check("the panel has no horizontal scroll", () => facts.dialogOverflow <= 0 && facts.scrollers === 0);
    await check("every chip keeps its percentage inside itself", () => facts.chips.length === 3 && facts.chips.every((c) => c.percentInside && /^\d+%$/.test(c.percent ?? "")));
    if (name !== "default") await check("a long group name is cut with an ellipsis", () => facts.chips.some((c) => c.truncated && c.ellipsis === "ellipsis"));
    await shot(`01-rows-${name}`);

    const jobsBox = sheet.locator('[data-slot="collapsible-content"]').first();
    await step(`At ${name} width, costs on: nothing intrudes into the row padding, and the cost cell goes below 360px`);
    const rows = await jobsBox.evaluate((box) => [...box.querySelectorAll(":scope > div > div")].map((r) => {
      const rr = r.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(r).paddingRight);
      const inner = r.querySelector(":scope > div")!;
      const over = [...inner.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > rr.right - pad + 0.5);
      return { over: over.map((el) => el.textContent?.slice(0, 20)), pad };
    }));
    await note(`padding-${name}`, rows);
    await check("no part of a row goes into its right padding", () => rows.length >= 3 && rows.every((r) => r.over.length === 0 && r.pad > 0));
    // The cost cell is the second cell of each tokens column entry; fixture jobs may have no cost text, so look at the box, not the text.
    const costs = await jobsBox.locator('[data-slot="tooltip-trigger"]:has(> span.tabular:nth-child(2))').evaluateAll((els) => els.map((el) => getComputedStyle(el.children[1]!).display !== "none"));
    await check(name === "320" ? "at 320 px the cost cell is hidden" : "the cost cell is shown", () => costs.length >= 3 && costs.every((shown) => shown === (name !== "320")));

    await step(`At ${name} width: the tokens column lines up from row to row`);
    const cells = await jobsBox.getByText(/ tok$/).evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, align: getComputedStyle(el).textAlign, nums: getComputedStyle(el).fontVariantNumeric }; }));
    await note(`tokens-${name}`, cells);
    await check("every row's tokens cell has the same width and right edge, right-aligned with tabular digits", () =>
      cells.length >= 3 && cells.every((c) => Math.abs(c.width - cells[0]!.width) < 0.5 && Math.abs(c.right - cells[0]!.right) < 0.5 && ["right", "end"].includes(c.align) && c.nums.includes("tabular-nums")));

    await step(`At ${name} width: the title's tooltip opens only when the title is cut off`);
    const tip = page.locator('[data-slot="tooltip-content"]');
    const cut = await Promise.all([LONG_TITLE, empty, "Short title"].map((t) => row(t).evaluate((el) => el.scrollWidth > el.clientWidth)));
    await note(`cut-${name}`, cut);
    await check("the long title is cut off at this width", () => cut[0] === true);
    await check("the short title is not cut off", () => cut[2] === false);
    await row(LONG_TITLE).hover();
    await check("the cut-off title opens a tooltip with its full text", async () => (await tip.filter({ hasText: LONG_TITLE }).first().isVisible()));
    const titleTip = await tip.filter({ hasText: LONG_TITLE }).first().boundingBox();
    const viewBox = page.viewportSize()!;
    await note(`title-tooltip-${name}`, { titleTip, viewBox });
    await check("the title tooltip is fully inside the viewport", () =>
      titleTip !== null && titleTip.x >= 0 && titleTip.y >= 0 && titleTip.x + titleTip.width <= viewBox.width && titleTip.y + titleTip.height <= viewBox.height);
    await page.waitForTimeout(300);
    await shot(`03-title-tip-${name}`);
    await page.mouse.move(page.viewportSize()!.width - 4, page.viewportSize()!.height - 4, { steps: 8 });
    await check("the title tooltip closes", async () => !(await tip.first().isVisible()));
    await row("Short title").hover();
    await page.waitForTimeout(400);
    await check("a title that fits opens no tooltip", async () => !(await tip.first().isVisible()));
    await page.mouse.move(page.viewportSize()!.width - 4, page.viewportSize()!.height - 4, { steps: 8 });

    await step(`At ${name} width: the group chip's tooltip stays inside the viewport and off the other rows' titles`);
    const chip = sheet.locator('[data-variant="secondary"]').nth(1);
    await chip.hover();
    await check("the chip tooltip opens", () => tip.first().isVisible());
    const chipTip = await tip.first().boundingBox();
    const titleRects = await Promise.all([LONG_TITLE, empty, "Short title"].map(rect));
    const view = page.viewportSize()!;
    await note(`chip-tooltip-${name}`, { chipTip, titleRects, view });
    await check("the tooltip is inside the viewport", () => chipTip!.x >= 0 && chipTip!.y >= 0 && chipTip!.x + chipTip!.width <= view.width && chipTip!.y + chipTip!.height <= view.height);
    await check("the tooltip covers no other row's title", () =>
      titleRects.filter((_, i) => i !== 1).every((o) => chipTip!.x + chipTip!.width <= o.left || chipTip!.x >= o.right || chipTip!.y + chipTip!.height <= o.top || chipTip!.y >= o.bottom));
    await page.waitForTimeout(300);
    await shot(`04-chip-tooltip-${name}`);
    await page.mouse.move(page.viewportSize()!.width - 4, page.viewportSize()!.height - 4, { steps: 8 });

    await step(`At ${name} width: every tooltip in the sheet stays inside the viewport`);
    const triggers = [
      ["row usage", jobsBox.locator('[data-slot="tooltip-trigger"]:has(> span.tabular:nth-child(2))').nth(1)],
      ["batch usage chip", sheet.locator('[data-slot="collapsible-trigger"]').first().locator("xpath=following::*[@data-slot='tooltip-trigger'][1]")],
    ] as const;
    for (const [what, trigger] of triggers) {
      await page.mouse.move(page.viewportSize()!.width - 4, page.viewportSize()!.height - 4, { steps: 8 });
      await trigger.hover();
      await check(`the ${what} tooltip opens`, () => page.locator('[data-slot="tooltip-content"]').first().isVisible());
      await page.waitForTimeout(300);
      const b = await page.locator('[data-slot="tooltip-content"]').first().boundingBox();
      const vp = page.viewportSize()!;
      await note(`tooltip-${what.replace(/ /g, "-")}-${name}`, { b, vp });
      await check(`the ${what} tooltip is fully inside the viewport`, () => b !== null && b.x >= 0 && b.y >= 0 && b.x + b.width <= vp.width && b.y + b.height <= vp.height);
      if (what === "row usage") await shot(`05-usage-tooltip-${name}`);
    }
    await page.mouse.move(page.viewportSize()!.width - 4, page.viewportSize()!.height - 4, { steps: 8 });

    await step(`At ${name} width: the token tooltip leaves the other rows' titles visible`);
    const tokens = jobsBox.getByText(/ tok$/);
    await check("the rows show their tokens", async () => (await tokens.count()) >= 3);
    // The second row's tooltip is the one that used to open over the first row's title.
    const index = 1;
    const titles = [LONG_TITLE, empty, "Short title"];
    await tokens.nth(index).hover();
    const tooltip = page.locator('[data-slot="tooltip-content"]');
    await check("the tooltip opens", () => tooltip.first().isVisible());
    const box = await tooltip.first().boundingBox();
    const others = await Promise.all(titles.filter((_, i) => i !== index).map(rect));
    await note(`tooltip-${name}`, { box, others });
    await check("the tooltip covers no other row's title", () =>
      others.every((o) => box!.x + box!.width <= o.left || box!.x >= o.right || box!.y + box!.height <= o.top || box!.y >= o.bottom));
    await shot(`02-tooltip-${name}`);
    await page.mouse.move(page.viewportSize()!.width - 4, page.viewportSize()!.height - 4, { steps: 8 });
    await sheet.getByRole("button", { name: "Close" }).click();
    await check("Activity closes", async () => !(await sheet.isVisible()));
  }
  await step("Make the run 8 days old, as if it was evaluated more than 7 days ago, and wait for the cron");
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
  d1("UPDATE browser_targets SET created_at=? WHERE request_id=?", old, request.requestId);
  // The cron fires every 30 s on this instance (LINKLOG_RECOVERY_MS), so the sweep needs more than the default timeout.
  await check("API: every tab's job reads Deleted tab, without a verdict", async () => {
    const after = (await api.get(`/batches/${batchId}`)).jobs as { title: string; result: string | null; status: string }[];
    return after.length === 3 && after.every((j) => j.title === "Deleted tab" && j.result === null && j.status === "done");
  }, { timeout: 60_000 });
  const [blank] = d1("SELECT count(*) n, sum(url<>'' OR title<>'' OR capture_meta<>'{}' OR answer IS NOT NULL OR model IS NOT NULL) remaining FROM browser_targets WHERE request_id=?", request.requestId);
  await check("D1: no url, title, page facts or answer is left on the run's targets", () => blank!.n === 3 && blank!.remaining === 0);
  await check("D1: the run's usage events stay with their jobs", () => (d1("SELECT count(*) n FROM usage_events WHERE batch_id=? AND job_id IS NOT NULL", batchId)[0]!.n as number) >= 3);
  const usage = await api.get(`/batches/${batchId}`);
  await check("API: each job still reports its tokens", () => usage.jobs.every((j: { usage: { input_tokens: number } | null }) => j.usage !== null));

  await step("Reload and open the run in Activity: its rows say Deleted tab");
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.reload();
  await page.getByRole("button", { name: /^(Activity|Extracting)/ }).first().click();
  await check("Activity lists the Autogroup run", () => sheet.getByText("Autogroup · open tabs").first().isVisible());
  const header = sheet.getByText("Autogroup · open tabs").first();
  if ((await header.getAttribute("aria-expanded").catch(() => null)) !== "true") await header.click();
  await check("three rows read Deleted tab and none shows its old title or URL", async () =>
    (await sheet.getByText("Deleted tab", { exact: true }).count()) === 3 &&
    !(await sheet.innerText()).match(/Short title|reading\.example|quarterly planning/i));
  await shot("03-deleted-tabs");
  await note("console-errors", consoleErrors);
  await check("the console has no errors", () => consoleErrors.length === 0);
  await sheet.getByRole("button", { name: "Close" }).click();
}) satisfies Journey;
