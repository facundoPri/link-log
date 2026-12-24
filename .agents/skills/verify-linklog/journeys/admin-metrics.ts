// admin-metrics (FAC-638): Demo B, a user, sees what their work did but no tokens, browser time or cost in Activity,
// Settings, Refetch or the API, and /admin is a page that does not exist. Demo A, an admin, reads the costs on /admin and
// nowhere else. Run on `main`, the first captures show what a user saw before.
//
// The name of this file is in every fixture title, so it must not hold a word that PRIVATE looks for.
// Needs an admin and priced AI calls. Start the instance with:
//   bun $V up --var ADMIN_EMAILS=demo-a@linklog.test --var JEV_PROVIDER=typesafe --var TYPESAFE_API_KEY=qa-fake-key --var ALLOW_FIXTURE_JEV=0
import type { Page } from "playwright-core";
import type { AdminUsage } from "../../../../src/types";
import type { Journey } from "../scripts/journey";
import { settle, WIDTHS, widthSweep } from "../scripts/helpers";

const PRIVATE = /\$\d|\btok(ens)?\b|\bcosts?\b|\bcharges?\b|\bbilled\b|\bbrowser time\b|unpriced/i;
const PRIVATE_FIELD = /"(usage|[a-z_]*tokens?|usd|estimated_usd|total_usd|browser_?ms|duration_ms|[a-z_]*cost[a-z_]*)":/i;

export default (async ({ page, api, apiAs, pageAs, ui, fixture, step, check, shot, aria, note, d1 }) => {
  const today = new Date().toISOString().slice(0, 10);
  const status = async (who: Page, path: string, init?: { method: string; body: string }) =>
    who.evaluate(([p, i]) => fetch(`/api${p}`, { ...i, headers: { "content-type": "application/json" } }).then((r) => r.status), [path, init] as const);

  /** Extracts and auto-tags one article, so an account has a page render and an AI call to its name. */
  const work = async (as: typeof api, path: string) => {
    const url = fixture("article-yes", path);
    await as.send("POST", "/import", { urls: [url] });
    const link = await check(`API: ${path}'s article has content`, async () => {
      const l = await as.link(url);
      return l && !l.processing && l.content_state === "ready" && l;
    }, { timeout: 60_000 });
    await as.ensure("/tags", { name: "qa-transit", description: "Anything about transit." });
    const { batchId } = await as.send("POST", "/batches", { kind: "autotag", ids: [link.id] });
    await check(`API: ${path}'s auto-tag finished`, async () => (await as.library()).batches.some((b) => b.id === batchId && b.active === 0 && b.done === 1), { timeout: 60_000 });
    return { link, batchId: batchId as string };
  };

  await step("Demo A (admin) and Demo B (user) each extract and auto-tag an article");
  const b = apiAs(1);
  const [, theirs] = [await work(api, "admin"), await work(b, "user")];
  const [metered] = d1("SELECT count(*) calls,sum(input_tokens) tokens,sum(browser_ms) ms,sum(estimated_usd) usd FROM usage_events WHERE batch_id=? OR link_id=?", theirs.batchId, theirs.link.id);
  await check("D1: Demo B's calls are still metered and priced", () => Number(metered!.tokens) > 0 && Number(metered!.ms) > 0 && Number(metered!.usd) > 0);

  const user = await pageAs(1);
  const asUser = { page: user, check, note, shot: (name: string) => shot(name, user) };
  const openActivity = async (p: Page) => {
    await p.getByRole("button", { name: /^(Activity|Extracting|Auto-tagging)/ }).first().click();
    const sheet = p.getByRole("dialog", { name: "Activity" });
    await check("Activity is open", () => sheet.isVisible());
    const run = sheet.getByRole("button", { name: /^Auto-tag/ }).first();
    await run.click();
    await check("The run lists its job", async () => (await sheet.getByRole("button", { name: /^Auto-tag/ }).first().getAttribute("aria-expanded")) === "true");
    await settle(p);
    return sheet;
  };

  await step("Demo B: Activity and Settings");
  await user.reload();
  const sheet = await openActivity(user);
  await shot("01-user-activity", user);
  const activityText = await sheet.innerText();
  await user.goto(`${ui}/settings`);
  const usage = user.getByRole("region", { name: "Usage" });
  await check("Settings lists the features", () => usage.getByRole("table", { name: "Usage by feature" }).isVisible());
  await usage.scrollIntoViewIfNeeded();
  await settle(user);
  await shot("02-user-settings", user);
  await aria("02-user-settings", user);
  const settingsText = await user.getByRole("main").or(user.locator("body")).first().innerText();
  await note("02-user-text", { activityText, settingsText });
  await check("Activity says nothing about tokens or cost", () => !PRIVATE.test(activityText));
  await check("Activity says how many links the run had", () => /1 link\b/.test(activityText));
  await check("Settings says nothing about tokens or cost, and offers no Admin", async () => !PRIVATE.test(settingsText) && (await user.getByRole("button", { name: "Open admin" }).count()) === 0);
  await widthSweep(asUser, "03-user-settings");

  await step("Demo B: Activity and Refetch at every width");
  await user.goto(ui);
  await openActivity(user);
  await widthSweep(asUser, "04-user-activity");
  await user.keyboard.press("Escape");
  await check("Escape closes Activity", async () => !(await user.getByRole("dialog", { name: "Activity" }).isVisible()));
  await user.getByText(theirs.link.title, { exact: true }).first().click();
  const refetch = user.getByRole("dialog", { name: /^Refetch from/ });
  for (const width of WIDTHS) {
    // The inspector changes layout with the width and closes its dialog, so it is opened at each one.
    await user.setViewportSize({ width, height: 820 });
    await settle(user);
    await user.getByRole("button", { name: "Refetch" }).click();
    await check(`Refetch says nothing about charges at ${width}px`, async () => (await refetch.isVisible()) && !PRIVATE.test(await refetch.innerText()));
    await settle(user);
    await shot(`05-user-refetch-${width}`, user);
    await user.keyboard.press("Escape");
    await check(`Escape closes Refetch at ${width}px`, async () => !(await refetch.isVisible()));
  }
  await user.setViewportSize({ width: 1280, height: 820 });

  await step("Demo B: the API has no cost either, and the admin report does not exist");
  for (const path of ["/library", `/batches?active&ids=${theirs.batchId}`, `/batches/${theirs.batchId}`, "/usage/summary", "/settings", `/links/${theirs.link.id}/details`]) {
    const answers = [JSON.stringify(await b.get(path))];
    await check(`API: ${path.replaceAll(theirs.batchId, ":batch").replaceAll(theirs.link.id, ":link")} has no token or cost field`, () => !PRIVATE_FIELD.test(answers[0]!));
  }
  await check("API: 404 for the admin report, the old event list and the old setting", async () =>
    (await status(user, `/admin/usage?from=${today}&to=${today}`)) === 404 &&
    (await status(user, "/usage")) === 404 &&
    (await status(user, "/settings", { method: "PUT", body: '{"showCosts":true}' })) === 404);
  await user.goto(`${ui}/admin`);
  await check("/admin is a page that does not exist", () => user.getByRole("heading", { name: "Page not found" }).isVisible());
  await widthSweep(asUser, "06-user-admin-not-found");
  await user.getByRole("button", { name: "Back to library" }).press("Enter");
  await check("Back to library works from the keyboard", () => new URL(user.url()).pathname === "/");

  await step("Demo A (admin): their own Activity has no cost either");
  await page.reload();
  const own = await openActivity(page);
  await check("Activity says nothing about tokens or cost to an admin", async () => !PRIVATE.test(await own.innerText()));
  await shot("07-admin-activity");
  await page.keyboard.press("Escape");

  await step("Demo A opens the admin report from Settings with the keyboard");
  await page.goto(`${ui}/settings`);
  const open = page.getByRole("button", { name: "Open admin" });
  await check("Settings offers Open admin", () => open.isVisible());
  await settle(page);
  await shot("08-admin-settings");
  await open.press("Enter");
  const report = page.getByRole("region", { name: "Usage and costs" });
  await check("The report shows its tables", () => report.getByRole("table", { name: "By feature" }).isVisible());
  const data = (await api.get(`/admin/usage?from=${today}&to=${today}`)) as AdminUsage;
  await note("09-report", { ...data, users: data.users.map(({ id: _id, ...u }) => u) });
  const [stored] = d1("SELECT count(*) calls,sum(estimated_usd) usd FROM usage_events WHERE status IN ('done','failed') AND substr(created_at,1,10)=?", today);
  await check("API: the report adds up to what D1 stored", () =>
    data.rows.reduce((n, r) => n + r.calls, 0) === stored!.calls && Math.abs(data.rows.reduce((n, r) => n + r.usd, 0) - Number(stored!.usd)) < 1e-9);
  await check("It names both accounts, with a cost", async () => {
    const users = await report.getByRole("table", { name: "Users who spent the most" }).innerText();
    return users.includes("demo-a@linklog.test") && users.includes("demo-b@linklog.test") && /\$/.test(users);
  });
  await aria("09-admin-report");
  await widthSweep({ page, check, shot, note }, "09-admin-report");

  await step("The period changes with the arrow keys, and pressing it again keeps it");
  const period = (n: number) => report.getByRole("radio", { name: `${n} days` });
  await period(30).focus();
  await page.keyboard.press("ArrowLeft");
  await check("The arrow moves to 7 days", () => period(7).evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Space");
  await check("7 days is chosen", async () => (await period(7).getAttribute("aria-checked")) === "true");
  await page.keyboard.press("Space");
  await check("7 days stays chosen", async () => (await period(7).getAttribute("aria-checked")) === "true");
  await shot("10-admin-period");

  await step("The report fails to load, then Try again brings it back");
  let failing = true;
  await page.route("**/api/admin/usage?*", (route) => (failing ? route.fulfill({ status: 500, json: { error: "Unexpected error. Try again." } }) : route.continue()));
  await page.reload();
  const alert = report.getByRole("alert");
  await check("The error shows with Try again", async () => (await alert.isVisible()) && (await alert.getByRole("button", { name: "Try again" }).isEnabled()), { timeout: 30_000 });
  await widthSweep({ page, check, shot, note }, "11-admin-error");
  failing = false;
  await alert.getByRole("button", { name: "Try again" }).press("Enter");
  await check("The report is back", () => report.getByRole("table", { name: "By day" }).isVisible());
}) satisfies Journey;
