// show-costs (FAC-563): Settings > Usage has a "Show costs" switch, off for everyone. Off: Activity, the Usage table and
// the run toast show no dollar amount. On: the AI cost shows in dollars; page rendering and OCR never do, and totals
// leave them out. The choice persists across a reload and changes Activity without one.
//
// Needs priced AI calls, which the default fixture Jev has not. Start the instance with the fake TypeSafe:
//   bun $V up --var JEV_PROVIDER=typesafe --var TYPESAFE_API_KEY=qa-fake-key --var ALLOW_FIXTURE_JEV=0
import type { Journey } from "../scripts/journey";

type UsageEvent = { link_id: string | null; service: string; estimated_usd: number | null; usd?: number | null };
const DOLLARS = /<?\$\d/;

export default (async ({ page, api, apiAs, fixture, step, check, shot, aria, note }) => {
  const stamp = Date.now() % 100000;
  const settings = () => api.get("/settings") as Promise<{ showCosts: boolean }>;
  const setShowCosts = (showCosts: boolean) => api.send("PUT", "/settings", { showCosts });
  const sheet = page.getByRole("dialog", { name: "Activity" });
  const openActivity = async () => {
    await page.getByRole("button", { name: /^(Activity|Extracting|Auto-tagging)/ }).first().click();
    await check("Activity is open", () => sheet.isVisible());
    await check("Activity shows its totals", async () => /calls/.test((await sheet.textContent()) ?? ""), { timeout: 10_000 });
    await page.waitForTimeout(500); // the sheet finishes sliding in
  };
  const closeActivity = async () => {
    await page.keyboard.press("Escape");
    await check("Activity closes", async () => !(await sheet.isVisible()));
  };
  const toSettings = async () => {
    await page.locator("aside").getByRole("button", { name: /demo-a@linklog\.test/ }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await check("Settings is shown", () => page.getByRole("heading", { name: "Settings" }).isVisible());
  };
  const usageSection = () => page.getByRole("region", { name: "Usage" });
  const usageTable = () => usageSection().getByRole("table", { name: "Usage by feature" });
  const showCostsSwitch = () => usageSection().getByRole("switch", { name: "Show costs" });

  await step("Set up: a saved article, auto-tagged, so there is rendering and AI work to show");
  await setShowCosts(false);
  const url = fixture("article-yes", `costs-${stamp}`);
  await api.send("POST", "/tags", { name: `qa-costs ${stamp}`, description: "Anything about transit." });
  await api.send("POST", "/links", { url, tags: [] });
  const link = await check("API: the article has content", async () => {
    const l = await api.link(url);
    return l && !l.processing && l.content_state === "ready" && l;
  }, { timeout: 60_000 });
  const { batchId } = await api.send("POST", "/batches", { kind: "autotag", ids: [link.id] });
  const tagged = await check("API: the auto-tag batch is done and priced", async () => {
    const b = (await api.library()).batches.find((x: { id: string; active: number; usage?: { usd: number | null } }) => x.id === batchId && x.active === 0 && x.usage);
    return b && b.usage.usd !== null && b.usage.usd > 0 && b;
  }, { timeout: 60_000 });

  await step("The server returns no rendering or OCR dollars, with the setting on or off");
  const usage = await api.get("/usage");
  const events = (usage.events as UsageEvent[]).filter((e) => e.link_id === link.id);
  await check("API: the rendering call has no amount, the AI call has one", () =>
    events.some((e) => e.service === "browser-markdown" && e.estimated_usd === null && !e.usd) && events.some((e) => e.service === "jev" && (e.estimated_usd ?? 0) > 0));
  await check("API: Activity's total is the AI cost only", () => {
    const ai = (usage.events as UsageEvent[]).filter((e) => e.service === "jev").reduce((n, e) => n + (e.estimated_usd ?? 0), 0);
    return Math.abs(usage.totals.usd - ai) < 1e-9;
  });
  const summary = await api.get("/usage/summary");
  await check("API: Content and OCR have no dollar amount, and the total is the AI features' sum", () => {
    const f = (key: string) => summary.month.features.find((x: { key: string }) => x.key === key);
    const ai = ["extract", "lens", "autotag", "autogroup"].reduce((n, k) => n + f(k).usd, 0);
    return f("content").usd === null && f("ocr").usd === null && Math.abs(summary.month.total.usd - ai) < 1e-9;
  });
  await note("01-api", { settings: await settings(), totals: usage.totals, features: summary.month.features, total: summary.month.total });

  await step("Off for a user who never touched it: Settings shows the switch off, with no money in Usage");
  await check("API: Show costs is off", async () => (await settings()).showCosts === false);
  await page.reload();
  await toSettings();
  await check("Show costs is the first row of Usage and the switch is off", async () => (await showCostsSwitch().isVisible()) && (await showCostsSwitch().getAttribute("aria-checked")) === "false");
  await check("The usage table has no dollar amount, no cost column and no total", async () => !DOLLARS.test((await usageTable().textContent()) ?? "") && !/Est\. (AI )?cost/.test((await usageTable().textContent()) ?? ""));
  await check("The table keeps what was done: runs and units", async () => /Lenses/.test((await usageTable().textContent()) ?? "") && /tokens/.test((await usageTable().textContent()) ?? ""));
  await usageSection().scrollIntoViewIfNeeded();
  await shot("02-settings-off");
  await aria("02-settings-off");

  await step("Off: Activity has no dollar amount; its header leads with tokens, calls below");
  await page.getByRole("button", { name: "Back to library" }).click();
  await openActivity();
  await check("Activity has no dollar amount anywhere", async () => !DOLLARS.test((await sheet.textContent()) ?? ""));
  await check("The header shows tokens and calls", async () => /\d tokens/.test((await sheet.textContent()) ?? "") && /\d+ calls/.test((await sheet.textContent()) ?? ""));
  await check("The auto-tag batch row shows its tokens and no dollar amount", async () => /Auto-tag\d+ \w+ agoDone\d+ tok/.test((await sheet.textContent()) ?? ""));
  await shot("03-activity-off");
  await closeActivity();

  await step("Off: an auto-tag run's toast shows tokens, no dollars");
  const second = fixture("article-yes", `costs-b-${stamp}`);
  await api.send("POST", "/links", { url: second, tags: [] });
  const link2 = await check("API: the second article has content", async () => {
    const l = await api.link(second);
    return l && !l.processing && l.content_state === "ready" && l;
  }, { timeout: 60_000 });
  await page.reload();
  const bar = page.getByLabel("Selected link actions");
  await check(`Row "${link2.title}" is listed`, () => page.getByRole("checkbox", { name: `Select ${link2.title}` }).first().isVisible());
  await page.getByRole("checkbox", { name: `Select ${link2.title}` }).first().click();
  await bar.getByRole("button", { name: /^Auto-tag/ }).click();
  const toastOff = page.locator("[data-sonner-toast]").filter({ hasText: /Auto-tagged/ });
  await check("The toast says it is done, with tokens and no dollar amount", async () => (await toastOff.isVisible()) && /tokens/.test((await toastOff.textContent()) ?? "") && !DOLLARS.test((await toastOff.textContent()) ?? ""), { timeout: 60_000 });
  await shot("04-toast-off");
  await page.keyboard.press("Escape");

  await step("Turn it on in Settings, go back and open Activity without reloading: the AI cost shows");
  await toSettings();
  await showCostsSwitch().click();
  await check("API: the setting is saved", async () => (await settings()).showCosts === true);
  await check("The switch is on and the table shows the AI cost", async () => (await showCostsSwitch().getAttribute("aria-checked")) === "true" && DOLLARS.test((await usageTable().textContent()) ?? ""));
  await check("Content and OCR rows show a dash; Lenses and Autotag are the only dollars besides the total", async () => {
    const row = async (name: string) => (await usageTable().getByRole("row").filter({ hasText: name }).textContent()) ?? "";
    return !DOLLARS.test(await row("Content")) && !DOLLARS.test(await row("OCR")) && /—/.test(await row("Content")) && DOLLARS.test(await row("Autotag"));
  });
  await check("The total reads Est. AI cost", async () => DOLLARS.test((await usageTable().getByRole("row").filter({ hasText: "Est. AI cost" }).textContent()) ?? ""));
  await usageSection().scrollIntoViewIfNeeded();
  await shot("05-settings-on");
  await page.getByRole("button", { name: "Back to library" }).click();
  await openActivity();
  await check("Activity's header leads with the AI cost", async () => DOLLARS.test((await sheet.locator("div.text-lg").first().textContent()) ?? ""));
  const rows = async () => (await sheet.textContent()) ?? "";
  await check("The newest auto-tag batch shows its AI cost", async () => /Auto-tag\d+ \w+ agoDone<?\$\d/.test(await rows()));
  await check("The newest extraction batch shows a dash, not money", async () => /Extract context\d+ \w+ agoDone—/.test(await rows()));
  await shot("06-activity-on");
  await aria("06-activity-on");
  await closeActivity();

  await step("On: an auto-tag run's toast shows the AI cost and tokens");
  const third = fixture("article-yes", `costs-c-${stamp}`);
  await api.send("POST", "/links", { url: third, tags: [] });
  const link3 = await check("API: the third article has content", async () => {
    const l = await api.link(third);
    return l && !l.processing && l.content_state === "ready" && l;
  }, { timeout: 60_000 });
  await page.reload();
  await check(`Row "${link3.title}" is listed`, () => page.getByRole("checkbox", { name: `Select ${link3.title}` }).first().isVisible());
  await page.getByRole("checkbox", { name: `Select ${link3.title}` }).first().click();
  await bar.getByRole("button", { name: /^Auto-tag/ }).click();
  const toastOn = page.locator("[data-sonner-toast]").filter({ hasText: /Auto-tagged/ });
  await check("The toast shows a dollar amount and tokens", async () => (await toastOn.isVisible()) && DOLLARS.test((await toastOn.textContent()) ?? "") && /tokens/.test((await toastOn.textContent()) ?? ""), { timeout: 60_000 });
  await shot("07-toast-on");
  await page.keyboard.press("Escape");

  await step("It persists across a reload, and turning it off again hides Activity's money without one");
  await page.reload();
  await toSettings();
  await check("After the reload the switch is still on", async () => (await showCostsSwitch().getAttribute("aria-checked")) === "true");
  await showCostsSwitch().click();
  await check("API: the setting is off again", async () => (await settings()).showCosts === false);
  await page.getByRole("button", { name: "Back to library" }).click();
  await openActivity();
  await check("Activity has no dollar amount again", async () => !DOLLARS.test((await sheet.textContent()) ?? ""));
  await shot("08-activity-off-again");
  await closeActivity();

  await step("Another account is unaffected");
  const other = await apiAs(1).get("/settings");
  await check("Demo B still has Show costs off", () => other.showCosts === false);
  await note("09-end", { tagged: tagged.usage, settings: await settings() });
}) satisfies Journey;
