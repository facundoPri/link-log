// FAC-651. Fresh V up --fast-retries. The copies share a synthetic article in local R2.
import type { Journey } from "../scripts/journey";
import { openActivity, openRun, settle, widthSweep } from "../scripts/helpers";

export default (async (ctx) => {
  const { api, apiAs, fixture, page, step, check, shot, d1, note } = ctx;
  await step("Select 101 articles and two missing pages across the transport boundary");
  await api.ensure("/tags", { name: "reading" });
  const url = fixture("article", "transit");
  await api.send("POST", "/links", { url });
  const article = await check("Article has content", async () => {
    const row = await api.link(url);
    return row?.content_key && !row.processing && row;
  }, { timeout: 60000 });
  d1(`WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM copies WHERE n<100)
    INSERT INTO links(id,user_id,original_url,url,domain,title,created_at,content_key,content_state,status)
    SELECT lower(hex(randomblob(16))),user_id,url||n,url||n,domain,'Transit report '||n,created_at,content_key,content_state,status FROM links,copies WHERE id=?`, article.id);
  for (const n of [1,2]) {
    const missing = fixture("gone", "archive-" + n);
    d1(`INSERT INTO links(id,user_id,original_url,url,domain,title,created_at)
        SELECT lower(hex(randomblob(16))),user_id,?,?,'gone.qa.example',?,? FROM links WHERE id=?`,
      missing, missing, "Archived report " + n, new Date().toISOString(), article.id);
  }
  await page.reload();
  await page.locator("[data-pick-id]").first().waitFor();
  await page.keyboard.press("Control+a");
  await page.getByLabel("Selected link actions").getByRole("button", { name: "103 selected" }).waitFor();
  await page.getByLabel("Selected link actions").getByRole("button", { name: /^Auto-tag/ }).click();
  await page.getByRole("button", { name: "Extract, then auto-tag" }).click();
  const panel = await openActivity(page);
  const rows = panel.locator("button[aria-expanded]").filter({ hasText: /^Auto-tag/ });
  await rows.first().waitFor();
  await settle(page);
  await shot("running");
  await check("One running operation with the full total", async () => (await rows.count()) === 1 && /of 103/.test(await rows.first().innerText()));
  await check("The prerequisite stays inside the operation", async () => (await api.library()).batches.every(b => b.kind !== "extract" || b.total !== 2));
  await step("The final notice and Activity agree on the successful and missing pages");
  await check("One result card", () => page.getByRole("region", { name: "Auto-tag results" }).getByText("2 of 103 failed").isVisible(), { timeout: 180000 });
  await check("One accurate error notification", async () => {
    const errors = page.locator('[data-sonner-toast][data-type="error"]');
    return (await errors.count()) === 1 && /101 of 103/.test(await errors.innerText());
  });
  await settle(page);
  await shot("notice");
  await page.reload();
  await openActivity(page);
  const row = await openRun(page, /^Auto-tag/);
  await check("One row after reload, with successes and failures", async () => (await rows.count()) === 1 && /101 tagged/.test(await row.innerText()) && /2 failed/.test(await row.innerText()));
  await check("Retry failed and show successful links", async () => (await panel.getByRole("button", { name: "Retry 2 failed" }).isVisible()) && (await panel.getByRole("button", { name: "Show 101 done" }).isVisible()));
  const open = await api.get("/open-failures");
  await note("failures", open);
  await check("One actionable extraction reason per missing link", () => open.batches.length === 1 && open.failures.length === 2 && open.failures.every((f: {error:string}) => f.error && !f.error.includes("Content missing")));
  await check("Another account has no failures", async () => !(await apiAs(1).get("/open-failures")).failures.length);
  for (const width of [1280,390,320]) {
    await page.setViewportSize({ width, height: 820 });
    await settle(page);
    await openActivity(page);
    await openRun(page, /^Auto-tag/);
    await panel.getByRole("button", { name: "Retry 2 failed" }).waitFor();
    await widthSweep(ctx, "activity", { widths: [width] });
  }
  await panel.getByRole("button", { name: "Retry 2 failed" }).click();
  await check("Only the failed links are retried together", async () => (await api.library()).batches.some(b => b.kind === "autotag" && b.total === 2));
  await check("The retry settles", async () => (await api.library()).batches.some(b => b.kind === "autotag" && b.total === 2 && b.failed === 2), { timeout: 60000 });
}) satisfies Journey;
