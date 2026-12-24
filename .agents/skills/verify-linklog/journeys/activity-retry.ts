// activity-retry (FAC-183): retrying a failed auto-tag run from Activity lists the retry batch in the
// panel and the library without a reload. Launch with `V up --fast-retries` so the failing job ends in seconds.
import type { Journey } from "../scripts/journey";
import { openActivity, openRun } from "../scripts/helpers";

export default (async ({ page, api, fixture, step, check, shot }) => {
  const url = fixture("article", "retry");

  await step("Set up: a link whose content makes the fixture provider fail, and a tag");
  await api.ensure("/tags", { name: "qa-retry" });
  await api.send("POST", "/links", { url });
  const link = await check("API: link ready with content", async () => {
    const l = await api.link(url);
    return l && !l.processing && l.content_state === "ready" && l;
  }, { timeout: 60_000 });
  await api.send("PUT", `/links/${link.id}/content`, { markdown: "# Retry probe\n\njev:fail" });
  const { batchId } = await api.send("POST", "/batches", { ids: [link.id], kind: "autotag" });
  const failed = await check("API: the auto-tag batch ends with a failed job", async () => {
    const b = (await api.library()).batches.find((x: { id: string }) => x.id === batchId);
    return b && b.active === 0 && b.failed === 1 && b;
  }, { timeout: 60_000 });
  await page.reload();

  await step("Open Activity and expand the failed batch");
  const panel = await openActivity(page);
  await check("Needs attention has the run", () => panel.getByRole("region", { name: "Needs attention" }).getByText("1 failed").isVisible());
  await openRun(page, /^Auto-tag/);
  await check("The panel lists the failed job", () => panel.getByText(link.title, { exact: true }).isVisible());
  await shot("01-failed");

  await step("Retry it from the panel");
  await panel.getByRole("button", { name: "Retry 1 failed" }).click();
  await check("API: the retry is a second auto-tag batch", async () => (await api.library()).batches.filter((x: { kind: string }) => x.kind === "autotag").length === 2);
  await check("Panel: the retry batch is listed without a reload", async () => (await panel.locator("button[aria-expanded]").filter({ hasText: /^Auto-tag/ }).count()) === 2, { timeout: 3000 });
  await check("Panel: the retry settles as the one that needs attention, and the first run moves to Earlier", async () =>
    (await panel.getByRole("region", { name: "Needs attention" }).locator("button[aria-expanded]").filter({ hasText: /^Auto-tag/ }).count()) === 1 && (await panel.getByRole("region", { name: "Earlier" }).getByText(/1 link, 1 failed/).isVisible()), { timeout: 60_000 });
  await shot("02-retried");
}) satisfies Journey;
