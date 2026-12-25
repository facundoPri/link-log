// activity-panel (FAC-648): Activity beside the sidebar. Demo A has an extraction that failed for good, an auto-tag that
// failed and six links queued behind the Browser pool. The panel groups them, a link opens in the link panel without
// losing the run, Cancel and Retry act on what is left, a failure that a later run fixed is no longer open, and the library
// stays usable beside it. A phone gets the same panel in a sheet. Demo B sees none of it.
//
// Launch with `V up --fast-retries --var BROWSER_CONCURRENCY=1`, on a fresh instance: one page renders at a time, so the
// queue is still there to cancel.
import type { Journey } from "../scripts/journey";
import { activityOf, closeActivity, openActivity, openRun, settle, widthSweep } from "../scripts/helpers";

export default (async ({ page, api, apiAs, fixture, step, check, shot, aria, note }) => {
  const panel = activityOf(page);
  const group = (name: string) => panel.getByRole("region", { name });
  const button = page.locator("[data-activity]");
  const inspector = page.getByRole("separator", { name: "Resize inspector" });
  const openFailures = async (as = api) => (await as.get("/open-failures")) as { failures: { id: string; batch_id: string }[] };
  const batchOf = async (id: string) => (await api.library()).batches.find((b) => b.id === id)!;
  const focused = () => page.evaluate(() => document.activeElement?.closest("[data-activity]") ? "activity" : (document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? ""));

  await step("An idle account: the button says only Activity, and the panel says what will be here");
  await check("The button has no state", async () => (await button.textContent()) === "Activity");
  await openActivity(page);
  await check("Empty state", () => panel.getByText("Nothing yet. Select links to extract context, auto-tag or apply a lens.").isVisible());
  await settle(page);
  await shot("01-empty");
  await closeActivity(page);
  await check("Closing returns the focus to the button", async () => (await focused()) === "activity");

  await step("Set up: two articles, one whose auto-tag fails, and a page that no longer exists");
  await api.ensure("/tags", { name: "transit", description: "Anything about transit." });
  const [good, bad, gone] = [fixture("article-yes", "good"), fixture("article", "bad"), fixture("gone", "page")];
  await api.send("POST", "/import", { urls: [good, bad, gone] });
  const settled = async (url: string) => { const l = await api.link(url); return l && !l.processing && l; };
  const [ok, broken, missing] = [await check("API: the good article settled", () => settled(good), { timeout: 90_000 }), await check("API: the other settled", () => settled(bad), { timeout: 90_000 }), await check("API: the missing page settled", () => settled(gone), { timeout: 90_000 })];
  await api.send("PUT", `/links/${broken.id}/content`, { markdown: "# Probe\n\njev:fail" });
  const { batchId: tagBatch } = await api.send("POST", "/batches", { kind: "autotag", ids: [ok.id, broken.id] });
  await check("API: the auto-tag ends 1 done, 1 failed", async () => { const b = await batchOf(tagBatch); return b.active === 0 && b.done === 1 && b.failed === 1; }, { timeout: 60_000 });
  const open = await check("API: both failures are open", async () => { const o = await openFailures(); return o.failures.length === 2 && o; });
  await note("open-failures", open);
  await check("API: Demo B has none of them", async () => (await openFailures(apiAs(1))).failures.length === 0);
  const queued = [1, 2, 3, 4, 5, 6].map((n) => fixture("pool", `q${n}`));
  await api.send("POST", "/import", { urls: queued });
  await page.reload();

  await step("The sidebar says that something runs and something failed, with no numbers");
  await check("Activity: running, needs attention", async () => (await button.textContent()) === "Activity: running, needs attention");
  await button.focus();
  await page.keyboard.press("Enter");
  await check("Enter opens the panel beside the sidebar, and the button says so", async () => (await panel.isVisible()) && (await button.getAttribute("aria-expanded")) === "true");
  const box = await panel.boundingBox();
  await check("It sits between the sidebar and the library, 340 px wide, and nothing covers the library", async () =>
    Math.round(box!.width) >= 338 && Math.round(box!.width) <= 340 && box!.x > 100 && (await page.getByRole("dialog").count()) === 0 && (await page.getByRole("button", { name: "Add link" }).first().isVisible()));
  await check("In progress has the queue; Needs attention has the two failed runs", async () =>
    (await group("In progress").getByText(/^\d of 6$/).isVisible()) && (await group("Needs attention").locator("button[aria-expanded]").count()) === 2);
  await openRun(page, /^Auto-tag/);
  await check("The run lists what failed first, with its reason and Retry", async () => (await panel.getByRole("button", { name: `Retry ${broken.title}` }).isVisible()) && (await panel.getByRole("button", { name: "Show 1 done" }).isVisible()));
  await check("No button inside a button", async () => (await page.locator("button button").count()) === 0);
  await settle(page);
  await shot("02-panel-1280");
  await aria("02-panel-1280");

  await step("A link of the run opens in the link panel, and the run stays open beside it");
  await panel.getByRole("button", { name: "Show 1 done" }).click();
  await panel.getByRole("button", { name: ok.title, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: ok.title });
  const column = (title: string) => page.locator("main + aside").filter({ hasText: title });
  await check("At 1280 px it opens over the list, with Activity free beside it", async () => (await column(ok.title).isVisible()) && (await page.getByRole("dialog").count()) === 0 && !(await inspector.isVisible()));
  await settle(page);
  await shot("03-link-1280");
  await panel.getByRole("button", { name: broken.title, exact: true }).click();
  await check("Another link opens from Activity while the first is open", () => column(broken.title).isVisible());
  await panel.getByRole("button", { name: ok.title, exact: true }).focus();
  await page.keyboard.press("Enter");
  await check("and back to the first, with the keyboard, which stays in Activity", async () => (await column(ok.title).isVisible()) && (await focused()) === ok.title);
  // A title cut off shows its tooltip on focus, and the first Escape is the tooltip's.
  const tip = page.locator('[data-slot="tooltip-content"]').first();
  if (await tip.isVisible()) { await page.keyboard.press("Escape"); await tip.waitFor({ state: "hidden" }); }
  await page.keyboard.press("Escape");
  await check("Escape closes the link, not Activity", async () => (await page.locator("main + aside").count()) === 0 && (await panel.isVisible()));

  await step("A link opened in a narrow window goes on in the column of a wider one, and closing it there returns to its row");
  await page.setViewportSize({ width: 1000, height: 820 });
  if (!(await panel.isVisible())) await openActivity(page);
  if (!(await panel.getByRole("button", { name: ok.title, exact: true }).isVisible())) { await openRun(page, /^Auto-tag/); await panel.getByRole("button", { name: "Show 1 done" }).click(); }
  await page.setViewportSize({ width: 1280, height: 820 });
  await settle(page);
  await panel.getByRole("button", { name: ok.title, exact: true }).click();
  await page.setViewportSize({ width: 1000, height: 820 });
  await check("Narrow: it is a sheet", () => sheet.isVisible());
  await settle(page);
  await page.setViewportSize({ width: 1280, height: 820 });
  await check("Wide again: it is the column", async () => (await column(ok.title).isVisible()) && (await page.getByRole("dialog").count()) === 0);
  await settle(page);
  await column(ok.title).getByRole("button", { name: /^Close/ }).last().click();
  await check("The keyboard is on Activity, on the row or the title", async () => ["Activity", ok.title].includes(await focused()));

  await step("The last link asked for is the one that opens, however slow the read of the first is");
  // The page starts without one of them, as if it was past the rows the list has loaded.
  let asked = 0;
  await page.route(/\/api\/links\?/, async (route) => {
    if (route.request().url().includes(`ids=${broken.id}`)) {
      asked++;
      await new Promise((r) => setTimeout(r, 1500));
      return route.fallback().catch(() => {});
    }
    const response = await route.fetch(), body = await response.json();
    await route.fulfill({ response, json: { ...body, links: (body.links as { id: string }[]).filter((l) => l.id !== broken.id) } });
  });
  await page.reload();
  await openActivity(page);
  await openRun(page, /^Auto-tag/);
  await panel.getByRole("button", { name: "Show 1 done" }).click();
  await panel.getByRole("button", { name: broken.title, exact: true }).click();
  await check("The first is being read", () => asked === 1);
  await panel.getByRole("button", { name: ok.title, exact: true }).click();
  await page.waitForTimeout(2500);
  await check("The second one stays open", async () => (await column(ok.title).isVisible()) && !(await column(broken.title).isVisible()));
  await page.keyboard.press("Escape");
  await panel.getByRole("button", { name: broken.title, exact: true }).click();
  await check("Asked for on its own, the first opens when it is read", () => column(broken.title).isVisible());
  await page.locator("main + aside").getByRole("button", { name: /^Close/ }).last().click();
  await check("Closed from inside, the keyboard is back on its row", async () => (await focused()) === broken.title);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await openActivity(page);
  await openRun(page, /^Auto-tag/);
  await panel.getByRole("button", { name: "Show 1 done" }).click();
  await page.setViewportSize({ width: 1600, height: 900 });
  // Filtered out of the list: Activity still opens it.
  await page.getByPlaceholder(/Search/).first().fill("nothing like this");
  await check("The list is empty", async () => (await page.locator("[data-pick-id]").count()) === 0);
  await panel.getByRole("button", { name: ok.title, exact: true }).click();
  await check("At 1600 px the link panel is a column, with a link the filters hide", async () => (await inspector.isVisible()) && (await panel.isVisible()));
  await settle(page);
  await shot("04-link-1600");
  await page.getByPlaceholder(/Search/).first().fill("");
  await page.setViewportSize({ width: 1280, height: 820 });
  await check("Back at 1280 px the same link is over the list again", async () => (await column(ok.title).isVisible()) && !(await inspector.isVisible()));
  await page.keyboard.press("Escape");

  await step("Cancel one queued link, then what is left");
  const queueId = (await api.library()).batches.find((b) => b.active > 0)!.id;
  let unread = true;
  await page.route(`**/api/batches/${queueId}`, (route) => (unread && route.request().method() === "GET" ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Something went wrong." }) }) : route.fallback()));
  await page.reload();
  await openActivity(page);
  await openRun(page, /^Extract context.*of 6/);
  await check("A run whose links can't be read can still be cancelled", async () => (await group("In progress").getByRole("alert").isVisible()) && (await group("In progress").getByRole("button", { name: "Cancel what is left" }).isVisible()));
  unread = false;
  await group("In progress").getByRole("button", { name: "Try again" }).click().catch(() => {}); // The poll may have read it already.
  const cancels = group("In progress").getByRole("button", { name: /^Cancel (?!what is left)/ });
  await check("Its links can be cancelled", async () => (await cancels.count()) > 1);
  await cancels.last().click();
  await check("The run counts one less", () => group("In progress").getByText(/^\d of 5$/).isVisible());
  await group("In progress").getByRole("button", { name: "Cancel what is left" }).click();
  await check("It leaves In progress once the page being read ends", () => panel.getByText("Nothing is running.").isVisible(), { timeout: 60_000 });
  await check("The focus did not fall off the page", async () => (await focused()) !== "");
  await check("Cancelling is not a failure: still two open", async () => (await openFailures()).failures.length === 2);
  await settle(page);
  await shot("05-cancelled");

  await step("Fix what made the auto-tag fail and retry it: it is no longer open, in the first run either");
  await api.send("PUT", `/links/${broken.id}/content`, { markdown: "# Probe\n\nA tram line. jev:yes" });
  await openRun(page, /^Auto-tag/);
  await check("A failed link says how long it took", () => group("Needs attention").getByRole("listitem").filter({ hasText: broken.title }).getByText(/^(\d+s|<1s|\d+ms)$/).isVisible());
  const retried = page.waitForRequest((r) => r.url().endsWith(`/batches/${tagBatch}/retry`));
  await panel.getByRole("button", { name: "Retry 1 failed" }).click();
  const sent = (await retried).postDataJSON();
  await check("It retries the open failures and nothing else", () => JSON.stringify(sent) === JSON.stringify({ ids: [broken.id] }));
  await check("The retry is a run of its own, and Needs attention keeps only the missing page", async () =>
    (await group("Earlier").locator("button[aria-expanded]").filter({ hasText: /^Auto-tag/ }).count()) === 2 && (await group("Needs attention").locator("button[aria-expanded]").count()) === 1, { timeout: 60_000 });
  await check("In the first run the link reads Retried, with no second Retry", async () => (await panel.getByText("Retried", { exact: true }).isVisible()) && (await panel.getByRole("button", { name: /^Retry / }).count()) === 0);
  await check("API: one failure is left open", async () => { const o = await openFailures(); return o.failures.length === 1 && o.failures[0]!.batch_id !== tagBatch; });
  await settle(page);
  await shot("06-retried");

  await step("The missing page is fixed in the library: Activity leads there");
  await openRun(page, /^Extract context/);
  await group("Needs attention").getByRole("button", { name: "Show in library" }).click();
  await check("The library shows Needs attention, with Activity still beside it", async () =>
    (await page.locator(`[data-pick-id="${missing.id}"]`).isVisible()) && (await page.locator("[data-pick-id]").count()) === 1 && (await panel.isVisible()));
  await shot("07-show-in-library");
  await page.locator(`[data-pick-id="${missing.id}"]`).getByRole("button", { name: "Dismiss" }).click();
  await check("Dismissing it there empties Needs attention here, and the button is quiet again", async () => (await group("Needs attention").count()) === 0 && (await button.textContent()) === "Activity");

  await step("A run ends while one of its links is open: closing the link leaves the keyboard in Activity");
  await api.send("POST", "/import", { urls: [fixture("pool", "ends")] });
  await page.reload();
  await openActivity(page);
  await group("In progress").locator("button[aria-expanded]").click();
  const running = group("In progress").getByRole("listitem").getByRole("button").first();
  await running.waitFor();
  await running.evaluate((el) => void ((window as unknown as { __opener: Element }).__opener = el));
  await running.focus();
  await page.keyboard.press("Enter");
  await check("The link is open", async () => (await page.locator("main + aside").count()) === 1);
  await check("Its run left In progress, and the row that opened it is gone", async () =>
    (await panel.getByText("Nothing is running.").isVisible()) && !(await page.evaluate(() => (window as unknown as { __opener: Element }).__opener.isConnected)), { timeout: 60_000 });
  await page.locator("main + aside").getByRole("button", { name: /^Close/ }).last().click();
  await check("The keyboard is on Activity's title, not lost", async () => (await focused()) === "Activity" && (await page.evaluate(() => document.activeElement?.tagName)) === "H2");
  await closeActivity(page);

  await step("What can't be read says so, and the rest stays");
  let fail = true;
  await page.route("**/api/open-failures", (route) => (fail ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Something went wrong." }) }) : route.fallback()));
  await page.reload();
  await openActivity(page);
  await check("Needs attention has the error, and the runs are listed", async () => (await panel.getByText("Could not read what failed.").isVisible()) && (await group("Earlier").locator("button[aria-expanded]").count()) > 2, { timeout: 30_000 });
  await settle(page);
  await shot("08-error");
  fail = false;
  await panel.getByRole("button", { name: "Try again" }).click();
  await check("Try again reads it", async () => !(await panel.getByText("Could not read what failed.").isVisible()));
  await closeActivity(page);

  await step("On a phone it is a sheet from the drawer; closing it returns to the button that opens the drawer");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 780 });
    await openActivity(page);
    await openRun(page, /^Auto-tag.*2 links/);
    await check(`${width}px: it fills the screen, inside a dialog`, async () => Math.round((await panel.boundingBox())!.width) >= width - 1 && (await page.getByRole("dialog", { name: "Activity" }).isVisible()));
    await widthSweep({ page, check, note, shot }, `09-phone-${width}`, { widths: [width], height: 780 });
    await panel.getByRole("button", { name: "Show 1 done" }).click();
    await panel.getByRole("button", { name: ok.title, exact: true }).first().click();
    await check(`${width}px: a link opens over it`, () => sheet.isVisible());
    await settle(page);
    await shot(`10-phone-link-${width}`);
    await page.keyboard.press("Escape");
    await check(`${width}px: Escape goes back to Activity`, async () => (await page.getByRole("dialog").count()) === 1 && (await panel.isVisible()) && (await focused()) === ok.title); // Once the link's sheet has slid out.
    await closeActivity(page);
    await check(`${width}px: the focus is on Toggle sidebar`, async () => (await focused()) === "Toggle sidebar");
  }
}) satisfies Journey;
