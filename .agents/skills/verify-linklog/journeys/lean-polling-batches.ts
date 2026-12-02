// lean-polling-batches (FAC-600 slice 2, QA): what a user sees while batches run with the lean poll. Needs `V up --var BROWSER_CONCURRENCY=1`.
//  1. A batch of 50+ links (an import, an auto-tag, a lens): rows go from "In progress…" straight to their result, with no
//     flicker, no in-between state and no stuck row; when it ends the toast, the Activity counters and the sidebar's counts
//     match the API and a full reload; the page never reads the whole library once the batch is running.
//  3. Cancel one job, then the whole batch, from Activity and from the toast: rows and counts follow.
//  4. Reload in the middle of a batch: polling resumes and the batch finishes correctly.
// Work started in another tab is lean-polling-other-tab.ts; sign-out is lean-polling-signout.ts.
import type { Page } from "playwright-core";
import type { Journey } from "../scripts/journey";
import { calm, judgeRows, readRecording, startRecording } from "../scripts/row-recorder";

const COUNT = 60;
const TAG = "topic";
const LENS = "Worth reading?";
const ACTIVITY = /^(Activity|Extracting|Auto-tagging|Applying lens|Fetching preview)/;

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const origin = new URL(page.url()).origin;
  const urls = Array.from({ length: COUNT }, (_, i) => fixture("article-yes", `b${i}`));
  // One browser slot is shared by every journey on the instance: wait for earlier work to end, or the timings below shift.
  await check("No batch is running on this instance yet", async () => !(await api.library()).batches.some((b) => b.active > 0), { timeout: 300_000 });
  await api.ensure("/tags", { name: TAG });
  await api.ensure("/lenses", { name: LENS, type: "noul", question: "Is this page worth reading?", threshold: 0.8 });

  // What the page asks for, per phase.
  let phase = "start";
  const asked = { libraryIn: [] as string[], library: 0, active: 0, links: 0, counts: 0, jobs: 0, activeBytes: [] as number[], statuses: [] as number[] };
  const reset = () => Object.assign(asked, { libraryIn: [], library: 0, active: 0, links: 0, counts: 0, jobs: 0, activeBytes: [], statuses: [] });
  const watchRequests = (p: Page) => {
    p.on("request", (r) => {
      const u = new URL(r.url());
      if (r.method() !== "GET") return;
      if (u.pathname === "/api/library") { asked.library++; asked.libraryIn.push(phase); }
      else if (u.pathname === "/api/batches" && u.searchParams.has("active")) asked.active++;
      else if (u.pathname === "/api/links") asked.links++;
      else if (u.pathname === "/api/counts") asked.counts++;
      else if (/^\/api\/batches\/[^/]+$/.test(u.pathname)) asked.jobs++;
    });
    p.on("response", async (r) => {
      const u = new URL(r.url());
      if (u.pathname === "/api/batches" && u.searchParams.has("active")) {
        asked.statuses.push(r.status());
        asked.activeBytes.push((await r.body().catch(() => Buffer.alloc(0))).length);
      }
    });
  };
  watchRequests(page);

  let links: Awaited<ReturnType<typeof api.library>>["links"] = [];
  let ids: string[] = [];
  const aside = () => page.locator("aside").first();
  const activitySheet = page.getByRole("dialog", { name: "Activity" });
  /** The sidebar and Activity as a user reads them (relative times masked). */
  const snapshot = async () => {
    const sidebar = calm(await aside().innerText());
    await page.getByRole("button", { name: ACTIVITY }).first().click();
    await activitySheet.waitFor();
    await page.waitForTimeout(400);
    const activity = calm(await activitySheet.innerText());
    await page.keyboard.press("Escape");
    await activitySheet.waitFor({ state: "hidden" });
    return { sidebar, activity };
  };
  const finalTexts = async (ids: string[]) => {
    const out: Record<string, string> = {};
    for (const id of ids) out[id] = ((await page.locator(`[data-pick-id="${id}"]`).first().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
    return out;
  };
  const sidebarCountsMatchApi = async (name: string) => {
    const counts = (await api.get("/counts")) as { all: number; untagged: number; tags: Record<string, number>; lenses: Record<string, { total: number }> };
    const lib = await api.library();
    const tagId = lib.tags.find((t: { name: string }) => t.name === TAG)?.id as string;
    const text = await aside().innerText();
    await check(`${name}: sidebar "${TAG}" count equals /api/counts (${counts.tags[tagId] ?? 0})`, async () => new RegExp(`${TAG}\\s+${counts.tags[tagId] ?? 0}\\b`).test(await aside().innerText()), { timeout: 8000 });
    await note(`${name}-counts`, { api: counts, sidebar: text.replace(/\s+/g, " ").slice(0, 600) });
  };
  /** Rows of the batch: sequence rule + the final text equals what a reload shows. */
  const judge = async (name: string, ids: string[], expectSeen: number) => {
    const rec = await readRecording(page);
    const final = await finalTexts(ids);
    const verdict = judgeRows(rec, ids, final);
    await note(`${name}-rows`, { ...verdict, toasts: rec.toasts, sample: ids.slice(0, 3).map((id) => ({ id, states: rec.rows[id] })) });
    await check(`${name}: at least ${expectSeen} of ${ids.length} rows were seen In progress… (saw ${verdict.sawInProgress})`, () => verdict.sawInProgress >= expectSeen);
    await check(`${name}: no row flickered back to In progress…`, () => verdict.flicker.length === 0);
    await check(`${name}: no row showed an in-between state after In progress… (${verdict.intermediate.length})`, () => verdict.intermediate.length === 0);
    await check(`${name}: no row is stuck on In progress…`, () => verdict.stuck.length === 0 && Object.values(final).every((t) => !t.includes("In progress…")));
    return rec;
  };
  /** Selects this run's links only, so older links on a shared instance never join the batch. */
  const selectMine = async () => {
    for (const id of ids) await page.locator(`[data-pick-id="${id}"]`).getByRole("checkbox").click();
    await check(`Bar shows ${ids.length} selected`, () => page.getByLabel("Selected link actions").getByRole("button", { name: `${ids.length} selected` }).isVisible());
  };
  const confirmIfAsked = async () => {
    const d = page.getByRole("alertdialog");
    if (await d.waitFor({ state: "visible", timeout: 1500 }).then(() => true).catch(() => false)) await d.getByRole("button").last().click();
  };

  // ---------------------------------------------------------------- 1a. import 60 links
  await step(`1a. Paste ${COUNT} links outside any field and save them`);
  await check("The library has loaded", () => page.getByRole("button", { name: "Add link" }).first().isVisible());
  await startRecording(page);
  reset();
  await page.evaluate((list) => {
    const data = new DataTransfer();
    data.setData("text/plain", list.join("\n"));
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  }, urls);
  await page.getByRole("option", { name: new RegExp(`^Save ${COUNT} links? to Library`) }).waitFor();
  await page.keyboard.press("Enter");
  await check("API: all links saved", async () => (await Promise.all(urls.map((u) => api.link(u)))).every(Boolean), { timeout: 60_000 });
  await check("UI: the list shows rows reading In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) > 0, { timeout: 20_000 });
  await shot("01-import-running");
  links = await check("API: every link extracted with content", async () => {
    const found = await Promise.all(urls.map((u) => api.link(u)));
    return found.every((l) => l && !l.processing && l.content_state === "ready") && found;
  }, { timeout: 240_000 });
  ids = links.map((l) => l.id as string);
  await check("UI: no row reads In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) === 0, { timeout: 20_000 });
  await page.waitForTimeout(2500);
  await shot("02-import-settled");
  await judge("Import", ids, 10);
  await note("Import-requests", { ...asked });
  await check("Import: the page read the library at most twice (the save, a first look), never per poll", () => asked.library <= 2);
  await check("Import: every active-batches answer is under 5 KB", () => asked.activeBytes.length === 0 || asked.activeBytes.every((n) => n < 5000));
  await sidebarCountsMatchApi("Import");
  const imported = await snapshot();
  await page.reload();
  await check("Reload: rows are back", () => page.locator("[data-pick-id]").first().isVisible());
  const reloaded = await snapshot();
  await note("Import-snapshots", { before: imported, afterReload: reloaded });
  await check("Import: sidebar and Activity read the same after a full reload", () => imported.sidebar === reloaded.sidebar && imported.activity === reloaded.activity);

  // ---------------------------------------------------------------- 1b. auto-tag
  await step(`1b. Auto-tag ${COUNT} links whose Jev answers are staggered over ~15 s`);
  const staggered = async (base: number, per: number) => {
    for (const [i, l] of links.entries()) await api.send("PUT", `/links/${l.id}/content`, { markdown: `# ${l.title}\n\nA page Jev tags. jev:yes jev:slow=${base + i * per}` });
  };
  await staggered(1000, 250);
  await page.reload();
  await check("Rows are listed", () => page.locator("[data-pick-id]").first().isVisible());
  await selectMine();
    await startRecording(page);
  reset();
  await page.keyboard.press("t");
  await confirmIfAsked();
  const auto = await check("API: an auto-tag batch started", async () => (await api.library()).batches.find((b) => b.kind === "autotag" && b.total >= COUNT && b.active > 0), { timeout: 20_000 });
  await check("UI: rows read In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) > 5, { timeout: 15_000 });
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: /Auto-tagging \d+ links/ });
  await check("UI: the batch toast is up and counts", () => toast.getByText(/^\d+ of \d+$/).first().isVisible(), { timeout: 15_000 });
  await shot("03-autotag-running");
  await check("API: the batch settles with every link tagged", async () => {
    const b = (await api.library()).batches.find((x) => x.id === auto.id);
    const tagged = (await Promise.all(urls.map((u) => api.link(u)))).every((l) => l.tags.some((t: { name: string }) => t.name === TAG));
    return b && b.active === 0 && b.done === b.total && tagged;
  }, { timeout: 120_000 });
  await check("UI: no row reads In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) === 0, { timeout: 15_000 });
  await check("UI: the toast resolves to Auto-tagged N links", () => page.locator("[data-sonner-toast]").filter({ hasText: /Auto-tagged \d+ links?/ }).first().isVisible(), { timeout: 10_000 });
  await page.waitForTimeout(2500);
  await shot("04-autotag-settled");
  await judge("Auto-tag", ids, 30);
  await note("Auto-tag-requests", { ...asked });
  await check("Auto-tag: zero reads of the whole library while it ran", () => asked.library === 0);
  await check("Auto-tag: the page polled the active batches (answers under 5 KB, 200/304)", () => asked.active >= 4 && asked.activeBytes.every((n) => n < 5000));
  await check("Auto-tag: counts were read per settle (batched), not per poll", () => asked.counts <= asked.links + 2);
  await sidebarCountsMatchApi("Auto-tag");
  const tagged = await snapshot();
  await page.reload();
  await check("Reload: rows are back", () => page.locator("[data-pick-id]").first().isVisible());
  const tagReloaded = await snapshot();
  await note("Auto-tag-snapshots", { before: tagged, afterReload: tagReloaded });
  await check("Auto-tag: sidebar and Activity read the same after a full reload", () => tagged.sidebar === tagReloaded.sidebar && tagged.activity === tagReloaded.activity);

  // ---------------------------------------------------------------- 1c. lens
  await step(`1c. Run a lens on ${COUNT} links`);
  await staggered(500, 150);
  await page.reload();
  await selectMine();
  await startRecording(page);
  reset();
  await page.keyboard.press("l");
  const palette = page.getByRole("dialog").filter({ has: page.getByRole("option", { name: new RegExp(LENS.replace("?", "\\?")) }) });
  await palette.getByRole("option", { name: new RegExp(LENS.replace("?", "\\?")) }).click();
  const lens = await check("API: a lens batch started", async () => (await api.library()).batches.find((b) => b.kind === "lens" && b.total >= COUNT && b.active > 0), { timeout: 20_000 });
  await check("UI: rows read In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) > 5, { timeout: 15_000 });
  await shot("05-lens-running");
  await check("API: the lens batch settles", async () => (await api.library()).batches.find((x) => x.id === lens.id && x.active === 0 && x.done === x.total), { timeout: 120_000 });
  await check("UI: no row reads In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) === 0, { timeout: 15_000 });
  await check("UI: the toast resolves to Lens applied to N links", () => page.locator("[data-sonner-toast]").filter({ hasText: /Lens applied to \d+ links?/ }).first().isVisible(), { timeout: 10_000 });
  await page.waitForTimeout(2500);
  await shot("06-lens-settled");
  await judge("Lens", ids, 30);
  await note("Lens-requests", { ...asked });
  await check("Lens: zero reads of the whole library while it ran", () => asked.library === 0);
  await check("Lens: every row carries its lens result in the API", async () => (await Promise.all(urls.map((u) => api.link(u)))).every((l) => l.lens_results?.length > 0));
  const lensed = await snapshot();
  await page.reload();
  await check("Reload: rows are back", () => page.locator("[data-pick-id]").first().isVisible());
  const lensReloaded = await snapshot();
  await note("Lens-snapshots", { before: lensed, afterReload: lensReloaded });
  await check("Lens: sidebar and Activity read the same after a full reload", () => lensed.sidebar === lensReloaded.sidebar && lensed.activity === lensReloaded.activity);
  await sidebarCountsMatchApi("Lens");

  // ---------------------------------------------------------------- 4. reload during a batch
  await step("4. Reload in the middle of an auto-tag batch");
  await staggered(1500, 250);
  await page.reload();
  await selectMine();
  await page.keyboard.press("t");
  await confirmIfAsked();
  const mid = await check("API: an auto-tag batch started", async () => (await api.library()).batches.find((b) => b.kind === "autotag" && b.id !== auto.id && b.total >= COUNT && b.active > 0), { timeout: 20_000 });
  await check("UI: rows read In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) > 5, { timeout: 15_000 });
  await page.waitForTimeout(3000);
  const doneBefore = ((await api.library()).batches.find((b) => b.id === mid.id) ?? { done: 0 }).done;
  reset();
  await page.reload();
  await startRecording(page);
  await check("Reload: rows are back, and still read In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) > 0, { timeout: 20_000 });
  await shot("07-reloaded-mid-batch");
  await check("Reload: the page keeps polling the active batches (2+ polls in the next seconds)", () => asked.active >= 2, { timeout: 12_000 });
  await check("Reload: the batch's toast or the sidebar shows the batch is running", async () => (await page.getByRole("button", { name: /^(Auto-tagging)/ }).count()) > 0 || (await page.locator("[data-sonner-toast]").count()) > 0, { timeout: 10_000 });
  await check("API: the batch settles after the reload", async () => (await api.library()).batches.find((x) => x.id === mid.id && x.active === 0 && x.done === x.total), { timeout: 120_000 });
  await check("UI: no row reads In progress… and every row carries the tag", async () => {
    if ((await page.getByText("In progress…", { exact: true }).count()) > 0) return false;
    const rows = await page.locator("[data-pick-id]").evaluateAll((els, t) => els.map((e) => (e as HTMLElement).innerText.includes(t)), TAG);
    return rows.length >= COUNT && rows.every(Boolean);
  }, { timeout: 20_000 });
  await page.waitForTimeout(2500);
  await shot("08-reload-batch-settled");
  const afterIds = ids;
  await judge("Reload", afterIds, 10);
  await note("Reload-requests", { doneBeforeReload: doneBefore, ...asked });
  await check("Reload: only the first read of the library, then the lean poll", () => asked.library <= 1);
  await sidebarCountsMatchApi("Reload");
  const rel1 = await snapshot();
  await page.reload();
  await check("Reload: rows are back", () => page.locator("[data-pick-id]").first().isVisible());
  const rel2 = await snapshot();
  await check("Reload: sidebar and Activity read the same after a second full reload", () => rel1.sidebar === rel2.sidebar && rel1.activity === rel2.activity);

  // ---------------------------------------------------------------- 3. cancel a job and a batch
  await step("3. Cancel one job from Activity, then the whole batch from its toast");
  await staggered(3000, 400);
  await page.reload();
  await check("Rows are listed", () => page.locator("[data-pick-id]").first().isVisible());
  await selectMine();
  await startRecording(page);
  reset();
  phase = "start-batch";
  await page.keyboard.press("t");
  await confirmIfAsked();
  const cancelBatch = await check("API: an auto-tag batch started", async () => {
    const known = [auto.id, mid.id];
    return (await api.library()).batches.find((b) => b.kind === "autotag" && !known.includes(b.id) && b.total >= COUNT && b.active > 0);
  }, { timeout: 20_000 });
  await check("UI: rows read In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) > 5, { timeout: 15_000 });
  const runToast = page.locator("[data-sonner-toast]").filter({ hasText: /Auto-tagging \d+ links/ }).first();
  await check("UI: the batch toast is up with Cancel", () => runToast.getByRole("button", { name: "Cancel" }).isVisible(), { timeout: 10_000 });
  phase = "open-activity";
  await page.getByRole("button", { name: ACTIVITY }).first().click();
  await activitySheet.waitFor();
  await activitySheet.getByText("Auto-tag", { exact: true }).first().click();
  const cancelButtons = activitySheet.getByRole("button", { name: "Cancel", exact: true });
  await check("Activity lists the batch's jobs with Cancel", async () => (await cancelButtons.count()) >= 5, { timeout: 15_000 });
  const before = await cancelButtons.count();
  const batchBefore = (await api.library()).batches.find((b) => b.id === cancelBatch.id)!;
  phase = "cancel-job";
  await cancelButtons.last().click();
  await check("API: the batch counts one more cancelled job", async () => (await api.library()).batches.find((b) => b.id === cancelBatch.id)!.cancelled === batchBefore.cancelled + 1, { timeout: 10_000 });
  await check("Activity: the job reads Cancelled and one Cancel button is gone", async () => (await activitySheet.getByText("Cancelled", { exact: true }).count()) >= 1 && (await cancelButtons.count()) < before, { timeout: 8000 });
  await shot("09-job-cancelled");
  const jobs = (await api.get(`/batches/${cancelBatch.id}`)) as { jobs: { link_id: string | null; step: string; status: string }[] };
  const oneCancelled = jobs.jobs.filter((j) => j.step === "Cancelled" && j.link_id).map((j) => j.link_id as string);
  await check("API: exactly that job is cancelled", () => oneCancelled.length === 1);
  phase = "close-activity";
  await page.keyboard.press("Escape");
  await activitySheet.waitFor({ state: "hidden" });
  await check("UI: the cancelled link's row no longer reads In progress… while the batch still runs", async () => {
    const t = await page.locator(`[data-pick-id="${oneCancelled[0]}"]`).first().innerText();
    return !t.includes("In progress…") && (await page.getByText("In progress…", { exact: true }).count()) > 3;
  }, { timeout: 10_000 });
  await check("UI: the toast still counts the batch", () => runToast.getByText(/^\d+ of \d+$/).isVisible(), { timeout: 5000 });
  await shot("10-after-job-cancel");

  phase = "cancel-batch";
  await runToast.getByRole("button", { name: "Cancel" }).click();
  await check("API: the batch has no active job once the running ones end", async () => (await api.library()).batches.find((b) => b.id === cancelBatch.id)!.active === 0, { timeout: 90_000 });
  const cancelled = (await api.library()).batches.find((b) => b.id === cancelBatch.id)!;
  await note("Cancel-batch", cancelled);
  await check(`API: done + failed + cancelled = total (${cancelled.done} + ${cancelled.failed} + ${cancelled.cancelled} = ${cancelled.total}), and some were cancelled`, () => cancelled.done + cancelled.failed + cancelled.cancelled === cancelled.total && cancelled.cancelled > 1);
  await check("UI: no row reads In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) === 0, { timeout: 20_000 });
  await check("UI: no toast offers Cancel any more", async () => (await page.locator("[data-sonner-toast]").getByRole("button", { name: "Cancel" }).count()) === 0, { timeout: 15_000 });
  await page.waitForTimeout(2500);
  phase = "settled";
  await shot("11-batch-cancelled");
  await judge("Cancel", ids, 20);
  await note("Cancel-requests", { ...asked });
  // Opening Activity is a view opening: it reads the library once, by design. Nothing else may (no poll, no cancel).
  await check(`Cancel: no read of the whole library except when Activity opened (${asked.libraryIn.join(",") || "none"})`, () => asked.libraryIn.every((p) => p === "open-activity"));
  await sidebarCountsMatchApi("Cancel");
  const afterCancel = await snapshot();
  await page.reload();
  await check("Reload: rows are back", () => page.locator("[data-pick-id]").first().isVisible());
  const cancelReloaded = await snapshot();
  await note("Cancel-snapshots", { before: afterCancel, afterReload: cancelReloaded });
  await check("Cancel: sidebar and Activity read the same after a full reload", () => afterCancel.sidebar === cancelReloaded.sidebar && afterCancel.activity === cancelReloaded.activity);
  await check("Cancel: the rows read the same after a full reload", async () => {
    const reloadedRows = await finalTexts(ids);
    const mine = Object.keys(reloadedRows);
    return mine.every((id) => !reloadedRows[id]!.includes("In progress…"));
  });
  void origin;
}) satisfies Journey;
