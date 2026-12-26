// ops-metrics (FAC-638): Demo B, a user, sees what their work did but no tokens, browser time or cost in Activity,
// Settings, Refetch or the API, and /admin is only the library. An operator reads the costs on the operations web,
// and nowhere else.
//
// The name of this file is in every fixture title, so it must not hold a word that PRIVATE looks for.
// Needs the operations web and priced AI calls. Start the instance with:
//   bun $V up --ops --var JEV_PROVIDER=typesafe --var TYPESAFE_API_KEY=qa-fake-key --var ALLOW_FIXTURE_JEV=0
import type { Page } from "playwright-core";
import type { OpsUsage } from "../../../../src/types";
import type { Journey } from "../scripts/journey";
import { activityOf, closeActivity, onlyLibrary, openActivity, openRun, settle, WIDTHS, widthSweep } from "../scripts/helpers";
import { LOCAL_GUEST } from "../../../../scripts/ports";

const PRIVATE = /\$\d|\btok(ens)?\b|\bcosts?\b|\bcharges?\b|\bbilled\b|\bbrowser time\b|unpriced/i;
const PRIVATE_FIELD = /"(usage|[a-z_]*tokens?|usd|estimated_usd|total_usd|browser_?ms|duration_ms|[a-z_]*cost[a-z_]*)":/i;

export default (async ({ api, apiAs, pageAs, ops, ui, fixture, step, check, shot, aria, note, d1 }) => {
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

  await step("Demo A and Demo B each extract and auto-tag an article");
  const b = apiAs(1);
  const [, theirs] = [await work(api, "first"), await work(b, "user")];
  const [metered] = d1("SELECT count(*) calls,sum(input_tokens) tokens,sum(browser_ms) ms,sum(estimated_usd) usd FROM usage_events WHERE batch_id=? OR link_id=?", theirs.batchId, theirs.link.id);
  await check("D1: Demo B's calls are still metered and priced", () => Number(metered!.tokens) > 0 && Number(metered!.ms) > 0 && Number(metered!.usd) > 0);

  const user = await pageAs(1);
  const asUser = { page: user, check, note, shot: (name: string) => shot(name, user) };
  const openAutoTag = async (p: Page) => {
    const panel = await openActivity(p);
    const run = await openRun(p, /^Auto-tag/);
    await check("The run lists its job", async () => (await run.getAttribute("aria-expanded")) === "true");
    await settle(p);
    return panel;
  };

  await step("Demo B: Activity and Settings");
  await user.reload();
  const sheet = await openAutoTag(user);
  await shot("01-user-activity", user);
  const activityText = await sheet.innerText();
  await user.goto(`${ui}/settings/usage`);
  const usage = user.getByRole("region", { name: "Usage" });
  await check("Settings lists the features", () => usage.getByRole("list", { name: "Runs by feature" }).isVisible());
  await settle(user);
  await shot("02-user-settings", user);
  await aria("02-user-settings", user);
  const usageText = await usage.innerText();
  await user.goto(`${ui}/settings/account`);
  const settingsText = usageText + (await user.getByRole("dialog", { name: "Settings" }).innerText());
  await note("02-user-text", { activityText, settingsText });
  await check("Activity says nothing about tokens or cost", () => !PRIVATE.test(activityText));
  await check("Activity says how many links the run had", () => /1 link\b/.test(activityText));
  await check("Settings says nothing about tokens or cost, and offers no way to run the server", async () => !PRIVATE.test(settingsText) && (await user.getByRole("button", { name: /admin|operations/i }).count()) === 0);
  await user.goto(`${ui}/settings/usage`);
  await widthSweep(asUser, "03-user-settings");

  await step("Demo B: Activity and Refetch at every width");
  await user.goto(ui);
  await openAutoTag(user);
  await widthSweep(asUser, "04-user-activity");
  await closeActivity(user);
  await check("Escape closes Activity", async () => !(await activityOf(user).isVisible()));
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

  await step("Demo B: the API has no cost either, and the operators' report does not exist");
  for (const path of ["/library", `/batches?active&ids=${theirs.batchId}`, `/batches/${theirs.batchId}`, "/usage/summary", "/settings", `/links/${theirs.link.id}/details`]) {
    const answers = [JSON.stringify(await b.get(path))];
    await check(`API: ${path.replaceAll(theirs.batchId, ":batch").replaceAll(theirs.link.id, ":link")} has no token or cost field`, () => !PRIVATE_FIELD.test(answers[0]!));
  }
  await check("API: 404 for the operators' report, the old event list and the old setting", async () =>
    (await status(user, `/admin/usage?from=${today}&to=${today}`)) === 404 &&
    (await status(user, `/ops/usage?from=${today}&to=${today}`)) === 404 &&
    (await status(user, "/usage")) === 404 &&
    (await status(user, "/settings", { method: "PUT", body: '{"showCosts":true}' })) === 404);
  await user.goto(`${ui}/admin`);
  await check("/admin is only the library", () => onlyLibrary(user));
  await shot("06-user-admin", user);

  await step("Another person Access lets in, who is not an operator, gets a refusal and no page");
  const guest = await ops.pageAs(LOCAL_GUEST);
  await check("It says why", () => guest.getByText("This account is not an operator of this Linklog server.").isVisible());
  await check("There is nothing to open but the way out", async () => (await guest.getByRole("link").allInnerTexts()).join() === "Sign out");
  await widthSweep({ page: guest, check, note, shot: (name) => shot(name, guest) }, "07-not-an-operator");
  await guest.getByRole("link", { name: "Sign out" }).click();
  await check("Signing out leads back to the sign-in", () => guest.getByRole("button", { name: "Continue as operator@linklog.test" }).isVisible());

  await step("The operator reads the report on the operations web");
  const page = await ops.pageAs();
  const report = page.getByRole("region", { name: "Usage and costs" });
  await check("The report shows its tables", () => report.getByRole("table", { name: "By feature" }).isVisible());
  const data = (await ops.api.get(`/ops/usage?from=${today}&to=${today}`)) as OpsUsage;
  await note("09-data", { ...data, users: data.users.map(({ id: _id, ...u }) => u) });
  const [stored] = d1("SELECT count(*) calls,sum(estimated_usd) usd FROM usage_events WHERE status IN ('done','failed') AND substr(created_at,1,10)=?", today);
  await check("API: the report adds up to what D1 stored", () =>
    data.rows.reduce((n, r) => n + r.calls, 0) === stored!.calls && Math.abs(data.rows.reduce((n, r) => n + r.usd, 0) - Number(stored!.usd)) < 1e-9);
  await check("It names both accounts, with a cost", async () => {
    const users = await report.getByRole("table", { name: "Users who spent the most" }).innerText();
    return users.includes("demo-a@linklog.test") && users.includes("demo-b@linklog.test") && /\$/.test(users);
  });
  await aria("09-report", page);
  await widthSweep({ page, check, note, shot: (name) => shot(name, page) }, "09-report");

  await step("The period changes with the arrow keys, and pressing it again keeps it");
  const period = (n: number) => report.getByRole("radio", { name: `${n} days` });
  await period(30).focus();
  await page.keyboard.press("ArrowLeft");
  await check("The arrow moves to 7 days", () => period(7).evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Space");
  await check("7 days is chosen", async () => (await period(7).getAttribute("aria-checked")) === "true");
  await page.keyboard.press("Space");
  await check("7 days stays chosen", async () => (await period(7).getAttribute("aria-checked")) === "true");
  await shot("10-period", page);

  await step("The report fails to load, then Try again brings it back");
  let failing = true;
  await page.route("**/api/ops/usage?*", (route) => (failing ? route.fulfill({ status: 500, json: { error: "Unexpected error. Try again." } }) : route.continue()));
  await page.reload();
  const alert = report.getByRole("alert");
  await check("The error shows with Try again", async () => (await alert.isVisible()) && (await alert.getByRole("button", { name: "Try again" }).isEnabled()), { timeout: 30_000 });
  await widthSweep({ page, check, note, shot: (name) => shot(name, page) }, "11-error");
  failing = false;
  await alert.getByRole("button", { name: "Try again" }).press("Enter");
  await check("The report is back", () => report.getByRole("table", { name: "By day" }).isVisible());
}) satisfies Journey;
