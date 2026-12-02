// lean-polling-other-tab (FAC-600 slice 2, QA): work started in another tab shows up in this tab without a reload.
// Tab 1 sits on the library, idle. Tab 2 starts an auto-tag batch from the UI. The check records what tab 1 shows and asks
// for: (a) while tab 1 is left alone (recorded, not asserted: an idle tab does not poll, on main either), (b) once tab 1
// regains focus (asserted), (c) at the end (asserted). Needs `V up --var BROWSER_CONCURRENCY=1`.
import type { Journey } from "../scripts/journey";
import { readRecording, startRecording } from "../scripts/row-recorder";

const COUNT = 12;
const TAG = "topic";

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const origin = new URL(page.url()).origin;
  const urls = Array.from({ length: COUNT }, (_, i) => fixture("article-yes", `t${i}`));
  await check("No batch is running on this instance yet", async () => !(await api.library()).batches.some((b) => b.active > 0), { timeout: 300_000 });
  await api.ensure("/tags", { name: TAG });

  await step("Seed links with staggered Jev answers (one tab is enough)");
  for (const url of urls) await api.send("POST", "/links", { url });
  const links = await check("API: every link extracted", async () => {
    const found = await Promise.all(urls.map((u) => api.link(u)));
    return found.every((l) => l && !l.processing && l.content_state === "ready") && found;
  }, { timeout: 120_000 });
  for (const [i, l] of links.entries()) await api.send("PUT", `/links/${l.id}/content`, { markdown: `# ${l.title}\n\nA page Jev tags. jev:yes jev:slow=${4000 + i * 1500}` });
  const ids = links.map((l) => l.id as string);

  await step("Tab 1 loads the library and stays idle; tab 2 opens the same library");
  await page.reload();
  await check("Tab 1: rows are listed", () => page.locator(`[data-pick-id="${ids[0]}"]`).isVisible());
  const asked = { library: 0, active: 0 };
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname === "/api/library") asked.library++;
    if (u.pathname === "/api/batches" && u.searchParams.has("active")) asked.active++;
  });
  const tab2 = await page.context().newPage();
  await tab2.goto(origin);
  await check("Tab 2: rows are listed", () => tab2.locator(`[data-pick-id="${ids[0]}"]`).isVisible());
  await startRecording(page);

  await step("Tab 2 selects the links and starts Auto-tag");
  for (const id of ids) await tab2.locator(`[data-pick-id="${id}"]`).getByRole("checkbox").click();
  await tab2.keyboard.press("t");
  const d = tab2.getByRole("alertdialog");
  if (await d.waitFor({ state: "visible", timeout: 1500 }).then(() => true).catch(() => false)) await d.getByRole("button").last().click();
  const batch = await check("API: an auto-tag batch started from tab 2", async () => (await api.library()).batches.find((b) => b.kind === "autotag" && b.total === COUNT && b.active > 0), { timeout: 20_000 });
  await check("Tab 2: rows read In progress…", async () => (await tab2.getByText("In progress…", { exact: true }).count()) > 0, { timeout: 10_000 });
  await shot("01-tab2-running", tab2);
  const visibility = await page.evaluate(() => ({ visible: document.visibilityState, focused: document.hasFocus() }));
  await note("tab1-visibility", visibility);

  await step("(a) Tab 1 is left alone for 8 s");
  const library0 = asked.library, active0 = asked.active;
  let sawA = false;
  for (let i = 0; i < 16 && !sawA; i++) {
    await page.waitForTimeout(500);
    sawA = (await page.getByText("In progress…", { exact: true }).count()) > 0;
  }
  await note("tab1-alone", { sawInProgressWithoutFocus: sawA, libraryReads: asked.library - library0, activePolls: asked.active - active0 });
  await shot("02-tab1-alone", page);
  // An idle tab never polled (main reads the library on a timer only while work is in flight, and so does this branch), so (a)
  // is an observation, not a pass/fail: the same journey on main gives the same answer. A tab learns of work on focus (b).
  console.log(`(a) tab 1 saw work started in tab 2 while left alone: ${sawA}`);

  await step("(b) Tab 1 regains focus");
  await page.bringToFront();
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); });
  await check("(b) Tab 1 shows rows In progress… after regaining focus, without a reload", async () => (await page.getByText("In progress…", { exact: true }).count()) > 0, { timeout: 10_000 });
  await shot("03-tab1-focused", page);

  await step("(c) The batch finishes: tab 1 ends with the same rows and counts as the API");
  await check("API: the batch settled with every link tagged", async () => {
    const b = (await api.library()).batches.find((x) => x.id === batch.id);
    const tagged = (await Promise.all(urls.map((u) => api.link(u)))).every((l) => l.tags.some((t: { name: string }) => t.name === TAG));
    return b && b.active === 0 && b.done === b.total && tagged;
  }, { timeout: 120_000 });
  await check("Tab 1: no row reads In progress… and every row carries the tag, with no reload", async () => {
    if ((await page.getByText("In progress…", { exact: true }).count()) > 0) return false;
    const rows = await Promise.all(ids.map((id) => page.locator(`[data-pick-id="${id}"]`).first().innerText().then((t) => t.includes(TAG))));
    return rows.every(Boolean);
  }, { timeout: 25_000 });
  const counts = (await api.get("/counts")) as { tags: Record<string, number> };
  const tagId = (await api.library()).tags.find((t: { name: string }) => t.name === TAG).id as string;
  await check(`Tab 1: sidebar "${TAG}" equals /api/counts (${counts.tags[tagId]})`, async () => new RegExp(`${TAG}\\s+${counts.tags[tagId]}\\b`).test(await page.locator("aside").first().innerText()), { timeout: 10_000 });
  await note("tab1-recording", { ...(await readRecording(page)), libraryReads: asked.library, activePolls: asked.active });
  await shot("04-tab1-settled", page);
  await tab2.close();
}) satisfies Journey;
