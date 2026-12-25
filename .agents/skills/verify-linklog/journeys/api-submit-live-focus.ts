// api-submit-live-focus (FAC-182): Activity stays open while the Linklog tab is in the background; a batch
// submitted through the public API meanwhile appears when the tab comes back, without a reload.
// Headless Chromium never hides a tab, so the journey sets document.visibilityState and fires the same
// visibilitychange event the browser sends when the user switches tabs.
import type { Page } from "playwright-core";
import type { Journey } from "../scripts/journey";
import { openActivity } from "../scripts/helpers";

const setVisibility = (page: Page, state: "hidden" | "visible") =>
  page.evaluate((s) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => s === "hidden" });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  }, state);

export default (async ({ page, api, fixture, step, check, shot, aria, note }) => {
  const name = `Focus ${Date.now() % 100000}`;
  const origin = new URL(page.url()).origin;
  const { key } = await api.send("POST", "/auth/api-key/create", { name });
  const label = `API · ${name}`;

  await step("Open Activity on an idle page");
  await check("API: no link is processing and no batch is active", async () => {
    const lib = await api.library();
    return !lib.links.some((l: { processing: boolean }) => l.processing) && !lib.batches.some((b: { active: number }) => b.active > 0);
  }, { timeout: 60_000 });
  const panel = await openActivity(page);
  await check("Activity opens", () => panel.isVisible());
  await page.waitForLoadState("networkidle"); // What opening it reads must not bring the batch sent below.

  // What the page reads of the runs: nothing while hidden, so what it shows later came from the return.
  let reads = 0;
  page.on("request", (r) => void (/\/api\/(library|batches)(\?|$)/.test(r.url()) && r.method() === "GET" && reads++));

  await step("The user switches to another tab");
  await setVisibility(page, "hidden");

  await step("Meanwhile an integration submits a URL with the API key");
  const res = await fetch(`${origin}/api/v1/links`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ urls: [fixture("article", "1")] }),
  });
  const accepted = await res.json();
  await check("API: 202 with a batchId", () => res.status === 202 && accepted.batchId);
  await note("01-submit", { status: res.status, body: accepted });
  await note("runs-listed-before", await panel.locator("button[aria-expanded]").count());
  await page.waitForTimeout(3000);
  await check(`While the tab is hidden, Activity doesn't list "${label}" yet, and the page reads nothing`, async () => (await panel.getByText(label).count()) === 0 && reads === 0);

  await step("The user comes back to the Linklog tab");
  await setVisibility(page, "visible");
  await check("Coming back reads the runs again", () => reads > 0, { timeout: 10_000 });
  // The newest run is the first of its group. Earlier shows eight at most, so a count would not always grow.
  const newest = panel.getByRole("region", { name: /^(In progress|Earlier)$/ }).locator("button[aria-expanded]").filter({ hasText: /^Extract context/ }).first();
  await check(`Activity shows "${label}" without a reload`, async () => {
    if (await panel.getByText(label).first().isVisible()) return true;
    if ((await newest.getAttribute("aria-expanded")) === "false") await newest.click();
    return false;
  }, { timeout: 10_000 });
  await page.waitForTimeout(600);
  await shot("02-activity-after-focus");
  await aria("02-activity-after-focus");
}) satisfies Journey;
