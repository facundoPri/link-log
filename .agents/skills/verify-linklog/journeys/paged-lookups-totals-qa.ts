// paged-lookups-totals-qa (QA of FAC-599 PR B, #112, review round 2): saved lookups when the Browser view is left and
// entered again, and the list's total while reads are in flight.
//   L1  working lookups: leaving and re-entering the Browser view re-asks nothing for URLs already looked up; badges stay;
//       new tabs ask only for themselves
//   L2  a lookup the server refuses: nothing is asked after leaving the view; leaving and re-entering fast does not multiply
//       the retry timers (one retry every 30 s at most)
//   T1  a page read in flight while a link is deleted: the total ends one lower and an older total never comes back
//   T2  a filter's first page in flight while another filter is picked: the header ends with the last filter's total
//   T3  the count read (`limit=1`) held while a link is added and another deleted: header and aria-setsize end right
// It never stops at the first failure: results.json holds every check; one last check fails when any did.
// Needs the perf seed: `bun scripts/seed-perf-library.ts` after `up`. It deletes two links and adds two.
import type { Request } from "playwright-core";
// By path, like infinite-scroll: it needs the perf seed, so CI's Browser journeys job (which selects by the package name) skips it.
import { PROTOCOL_VERSION } from "../../../../packages/browser-protocol/src/browser";
import { connectExtension, installExtensionBridge } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

type Row = { id: string; title: string; url: string; tags: { name: string }[] };

/** A stand-in for the extension (as infinite-scroll's): the tabs come from sessionStorage, `window.fakeTabs(urls)` pushes a snapshot. */
function fakeBridge() {
  const raw = sessionStorage.getItem("fakeBridge");
  if (!raw) return;
  const mode: { protocol: number; caps: string[]; urls: string[] } = JSON.parse(raw);
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  let revision = 1;
  const snapshot = (urls: string[]) => ({
    revision, windowId: 1, groups: [], linklogTabs: 1, loadRun: null,
    tabs: urls.map((url, i) => ({
      tabId: 100 + i, tabInstanceId: `fake-tab-${url}`, documentRevision: 1, windowId: 1, index: i, groupId: null,
      title: `Tab ${i + 1}`, url, favIconUrl: null, status: "complete", active: i === 0, pinned: false, audible: false,
      discarded: false, frozen: false, content: "available", sleep: null, capturedAt: null, load: null, firstSeenAt: 1,
    })),
  });
  (window as unknown as { fakeTabs: (urls: string[]) => void }).fakeTabs = (urls) => {
    revision++;
    post({ event: { event: "snapshot", snapshot: snapshot(urls) } });
  };
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command } = data.request;
    if (command === "hello")
      return reply(id, { protocol: mode.protocol, extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: mode.caps, contentAccess: true });
    if (command === "snapshot") return reply(id, snapshot(mode.urls));
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    return reply(id, {});
  });
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const results: { name: string; ok: boolean; detail?: unknown }[] = [];
  const soft = async (name: string, fn: () => unknown, timeout = 8000, detail?: () => unknown) => {
    const end = Date.now() + timeout;
    let ok = false;
    let err: string | undefined;
    for (;;) {
      try {
        ok = !!(await fn());
        err = undefined;
      } catch (e) {
        err = String(e).slice(0, 200);
      }
      if (ok || Date.now() > end) break;
      await page.waitForTimeout(150);
    }
    const d = detail ? await Promise.resolve(detail()).catch(() => undefined) : undefined;
    results.push({ name, ok, detail: d ?? err });
    console.log(`${ok ? "✓" : "✗"} ${name}${d !== undefined ? ` ${JSON.stringify(d)}` : ""}`);
    return ok;
  };

  const library: Row[] = (await api.library()).links;
  await check("API: at least 1,500 links (run scripts/seed-perf-library.ts first)", () => library.length >= 1500);
  const requests: { t: number; line: string; body?: string }[] = [];
  const track = (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) requests.push({ t: Date.now(), line: `${r.method()} ${u.pathname}${u.search}`, body: r.postData() ?? undefined });
  };
  page.on("request", track);
  const reqs = (re: RegExp, since = 0) => requests.filter((r) => r.t >= since && re.test(r.line));
  const lookups = (since = 0) => reqs(/^POST \/api\/links\/lookup/, since);

  const list = page.locator("main [role=list]");
  const row = (pos: number) => list.locator(`[role=listitem][aria-posinset="${pos}"]`);
  const header = page.locator("main").getByText(/^· \d+$/).first();
  const aside = page.locator("aside").first();
  const tabs = page.locator("[data-tab-id]");
  const badges = tabs.filter({ has: page.getByText("Saved", { exact: true }) });
  const reload = async () => {
    await page.reload();
    await check("The first row is listed", () => row(1).isVisible(), { timeout: 30_000 });
  };
  const setsize = () => list.locator("[role=listitem]").first().getAttribute("aria-setsize").then(Number);
  const goList = async () => {
    await aside.getByRole("button", { name: /^All links/ }).click();
    await row(1).waitFor({ timeout: 15_000 });
  };
  const goBrowser = async () => {
    await aside.getByRole("button", { name: /^Browser/ }).click();
    await tabs.first().waitFor({ timeout: 15_000 });
  };
  const fresh = (n: number, k = 4) => Array.from({ length: k }, (_, i) => `https://away${n}-${i}.qa.example/p`);
  const down = (route: { fulfill: (o: { status: number; contentType: string; body: string }) => Promise<void> }) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "down" }) });

  await installExtensionBridge(page, fakeBridge);
  await page.route(/https:\/\/[a-z0-9-]+\.(qa\.example|example)\/.*/, (route) => route.abort());

  const only = process.env.QA_ONLY ?? "";
  const run = (group: string) => !only || only.split(",").includes(group);
  // ─── L1 ────────────────────────────────────────────────────────────────────────────────────────────────
  if (run("L")) {
  await step("L1. Working lookups: leaving and entering the Browser view again asks nothing for URLs already looked up");
  const saved = library.slice(400, 408).map((l) => l.url);
  const others = fresh(1, 2);
  const t1 = Date.now();
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: [...saved, ...others] } as never, { openBrowser: true });
  await soft("The Browser view lists 10 tabs", async () => (await tabs.count()) === 10, 20_000);
  await soft("8 tabs show Saved", async () => (await badges.count()) === 8, 10_000);
  await soft("One lookup asked for the 10 URLs", () => lookups(t1).length === 1 && JSON.parse(lookups(t1)[0]!.body ?? "{}").urls.length === 10, 3000, () => lookups(t1).map((r) => JSON.parse(r.body ?? "{}").urls?.length));
  const away = Date.now();
  for (let i = 0; i < 5; i++) {
    await goList();
    await goBrowser();
  }
  await page.waitForTimeout(1500);
  await note("l1-away-back", { lookupsAfterAwayBack: lookups(away).map((r) => ({ at: r.t - away, urls: JSON.parse(r.body ?? "{}").urls?.length })) });
  await soft("Leaving and entering 5 times asked for no known URL again (0 lookups)", () => lookups(away).length === 0, 100, () => lookups(away).map((r) => JSON.parse(r.body ?? "{}").urls?.length));
  await soft("The 8 Saved badges are still there", async () => (await badges.count()) === 8, 5000);
  await page.evaluate((urls) => (window as unknown as { fakeTabs: (u: string[]) => void }).fakeTabs(urls), [...saved, ...others, ...fresh(2, 2)]);
  await soft("2 new tabs are listed", async () => (await tabs.count()) === 12, 10_000);
  await page.waitForTimeout(1200);
  const asked = lookups(away);
  await soft("…and the next lookup asks only for those 2", () => asked.length === 1 && JSON.parse(asked[0]!.body ?? "{}").urls.length === 2, 100, () => asked.map((r) => JSON.parse(r.body ?? "{}").urls?.length));
  await shot("L1-browser-after-away-back");

  // ─── L2 ────────────────────────────────────────────────────────────────────────────────────────────────
  await step("L2. A refused lookup: nothing is asked after leaving the view, and leaving and entering fast does not multiply the retry");
  await reload();
  await page.route(/\/api\/links\/lookup$/, down);
  const t2 = Date.now();
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: fresh(3) } as never, { openBrowser: true });
  await soft("The first lookup was asked (refused)", () => lookups(t2).length >= 1, 20_000);
  await goList();
  const left = Date.now();
  await page.waitForTimeout(36_000);
  await note("l2-after-leaving", { lookups: lookups(left).map((r) => r.t - left) });
  await soft("After leaving the view: no lookup in 36 s (longer than the 30 s retry)", () => lookups(left).length === 0, 100, () => lookups(left).map((r) => r.t - left));
  await reload();
  const t2b = Date.now();
  await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], urls: fresh(4) } as never, { openBrowser: true });
  await soft("A fresh view asks once (refused)", () => lookups(t2b).length >= 1, 20_000);
  for (let i = 0; i < 6; i++) {
    await goList();
    await goBrowser();
  }
  const thrash = Date.now();
  await page.waitForTimeout(65_000);
  const after = lookups(thrash).map((r) => r.t - thrash);
  await note("l2-thrash", { lookupsInNext65s: after });
  await soft("After 6 away-and-back trips, at most 3 lookups in 65 s (one retry timer, ≈ every 30 s)", () => after.length <= 3, 100, () => after);
  await page.unroute(/\/api\/links\/lookup$/);
  await goList();
  }

  // ─── T1 ────────────────────────────────────────────────────────────────────────────────────────────────
  if (run("T")) try {
  await step("T1. A page read in flight while a link is deleted: the total ends one lower and the older total does not come back");
  await reload();
  const n0 = (await api.library()).links.length;
  await soft(`The header counts ${n0}`, async () => (await header.textContent())?.trim() === `· ${n0}`, 10_000);
  const first = (await list.locator("[data-pick-id]").first().getAttribute("data-pick-id"))!;
  const victim = library.find((l) => l.id === first)!;
  // Open the link first: the inspector stays open while the list scrolls to the end.
  await page.getByText(victim.title, { exact: true }).first().click({ timeout: 10_000 });
  const inspector = page.getByRole("button", { name: "Close inspector" }).locator("xpath=ancestor::*[.//button[@aria-label='Link actions']][1]");
  await inspector.getByRole("button", { name: "Link actions" }).waitFor({ timeout: 10_000 });
  const cursor = /\/api\/links\?.*cursor=/;
  await page.route(cursor, async (route) => {
    await new Promise((r) => setTimeout(r, 6000));
    await route.continue().catch(() => undefined);
  });
  await list.evaluate((el) => el.parentElement!.scrollTo({ top: el.parentElement!.scrollHeight }));
  await soft("A page read is in flight (the loading row is showing)", () => page.locator("main [role=list] [role=status]").isVisible(), 5000);
  await inspector.getByRole("button", { name: "Link actions" }).click({ timeout: 10_000 });
  await page.getByRole("menuitem", { name: "Delete" }).click({ timeout: 10_000 });
  await page.getByRole("alertdialog", { name: "Delete this link?" }).getByRole("button", { name: "Delete" }).click({ timeout: 10_000 });
  await soft(`The header counts ${n0 - 1} right after the delete`, async () => (await header.textContent())?.trim() === `· ${n0 - 1}`, 5000, async () => (await header.textContent())?.trim());
  await page.waitForTimeout(7000);
  await soft(`…and still ${n0 - 1} once the held page arrives`, async () => (await header.textContent())?.trim() === `· ${n0 - 1}`, 100, async () => (await header.textContent())?.trim());
  await soft(`aria-setsize is ${n0 - 1}`, async () => (await setsize()) === n0 - 1, 100, setsize);
  await soft(`The sidebar's All links says ${n0 - 1}, as the header must`, async () => new RegExp(`All links\\s*${n0 - 1}(?!\\d)`).test((await aside.textContent()) ?? ""), 100, async () => ((await aside.textContent()) ?? "").match(/All links\s*\d+/)?.[0]);
  await page.unroute(cursor);
  await list.evaluate((el) => el.parentElement!.scrollTo({ top: 0 }));
  await page.waitForTimeout(500);
  await soft("The deleted link did not come back into the list", async () => (await list.locator(`[data-pick-id="${first}"]`).count()) === 0, 100, async () => ({ rowsWithThatId: await list.locator(`[data-pick-id="${first}"]`).count() }));
  await shot("T1-total-after-delete-with-page-in-flight");
  await reload();
  await soft(`After a reload the header says ${n0 - 1} (the server agrees)`, async () => (await header.textContent())?.trim() === `· ${n0 - 1}`, 10_000);
  } catch (e) {
    results.push({ name: "T1 ran", ok: false, detail: String(e).slice(0, 300) });
  }

  // ─── T2 ────────────────────────────────────────────────────────────────────────────────────────────────
  if (run("T")) try {
  await step("T2. A filter's first page held while another filter is picked: the header ends with the last filter's total");
  const lib2: Row[] = (await api.library()).links;
  const counts = new Map<string, number>();
  for (const l of lib2) for (const t of l.tags) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
  const named = [...counts].filter(([n, c]) => c > 60 && !n.startsWith("qa"));
  const [tagA, tagB] = [named[0]!, named[1]!];
  await reload();
  let held = 0;
  const tagged = /\/api\/links\?(?!ids=).*tags=/;
  await page.route(tagged, async (route) => {
    if (held++ === 0) await new Promise((r) => setTimeout(r, 4000));
    await route.continue().catch(() => undefined);
  });
  await aside.getByRole("button", { name: new RegExp(`^${esc(tagA[0])}\\s*\\d*$`) }).first().click();
  await aside.getByRole("button", { name: /^All links/ }).click();
  await aside.getByRole("button", { name: new RegExp(`^${esc(tagB[0])}\\s*\\d*$`) }).first().click();
  await soft(`"${tagB[0]}" is listed with ${tagB[1]}`, async () => (await header.textContent())?.trim() === `· ${tagB[1]}`, 10_000);
  await page.waitForTimeout(5000);
  await soft(`…and the late answer for "${tagA[0]}" (${tagA[1]}) did not change it`, async () => (await header.textContent())?.trim() === `· ${tagB[1]}` && (await setsize()) === tagB[1], 100, async () => ({ header: (await header.textContent())?.trim(), setsize: await setsize() }));
  await page.unroute(tagged);
  await shot("T2-last-filter-wins");
  } catch (e) {
    results.push({ name: "T2 ran", ok: false, detail: String(e).slice(0, 300) });
  }

  // ─── T3 ────────────────────────────────────────────────────────────────────────────────────────────────
  if (run("T")) try {
  await step("T3. The count read held while a link is added and another deleted: header and aria-setsize end right");
  await reload();
  const base = (await api.library()).links.length;
  const one = /\/api\/links\?.*limit=1(&|$)/;
  await page.route(one, async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue().catch(() => undefined);
  });
  const palette = page.getByRole("dialog", { name: "Commands" });
  await page.getByRole("button", { name: "Add link" }).first().click();
  await palette.getByRole("combobox").fill(fixture("article", "totals"));
  await page.keyboard.press("Enter");
  await palette.getByRole("option", { name: /^Save 1 link to Library/ }).waitFor();
  await page.keyboard.press("Enter");
  await palette.waitFor({ state: "hidden" });
  const rows2 = (await api.library()).links as Row[];
  const doomedId = (await list.locator("[data-pick-id]").nth(3).getAttribute("data-pick-id"))!;
  const doomed = rows2.find((l) => l.id === doomedId)!;
  await page.getByText(doomed.title, { exact: true }).first().click();
  const inspector3 = page.getByRole("button", { name: "Close inspector" }).locator("xpath=ancestor::*[.//button[@aria-label='Link actions']][1]");
  await inspector3.getByRole("button", { name: "Link actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog", { name: "Delete this link?" }).getByRole("button", { name: "Delete" }).click();
  const del = true;
  await page.waitForTimeout(6000);
  const truth = (await api.library()).links.length;
  await note("t3", { base, truth, header: (await header.textContent())?.trim(), setsize: await setsize(), deleted: !!del });
  await soft(`Header equals the server's count (${truth})`, async () => (await header.textContent())?.trim() === `· ${truth}`, 15_000, async () => (await header.textContent())?.trim());
  await soft("aria-setsize equals it", async () => (await setsize()) === truth, 5000, setsize);
  await page.unroute(one);
  await reload();
  await soft("After a reload the same count", async () => (await header.textContent())?.trim() === `· ${truth}`, 10_000);
  await shot("T3-count-read-held");
  } catch (e) {
    results.push({ name: "T3 ran", ok: false, detail: String(e).slice(0, 300) });
  }

  page.off("request", track);
  await note("results", results);
  const failed = results.filter((r) => !r.ok);
  await check(`Every recorded check passed (${results.length - failed.length}/${results.length})${failed.length ? `, failed: ${failed.map((f) => f.name).join(" | ")}` : ""}`, () => failed.length === 0);
}) satisfies Journey;
