// write-counts-reload (FAC-600 slice 1 QA): after every write the list and every count (sidebar, rail, lens header) must
// already be right WITHOUT a reload. Each write is: action -> let the page settle -> read the UI -> read the real totals
// from GET /library -> full reload -> read the UI again -> expect all three equal. Any difference is a bug.
//
// The library list is virtualized (FAC-599), so the DOM holds only the rows near the viewport: the list is read at the top
// (`aria-setsize` is the size the page announces) and rows are found by scrolling (`reveal`), never by assuming they are drawn.
// Launch with `V up --fast-retries`. The journey fails (exit 1) when any write's counts or list differ, and its
// `matrix.json` / `matrix.md` evidence is what the QA comment's table is made from. A write whose control could not
// be driven is reported as `not run`, never as a pass.
import type { Journey } from "../scripts/journey";
// By path, like infinite-scroll: CI's Browser journeys job selects journeys by the package name, and this one (restored by
// QA for #112) fails on main too ("list≠library": it compares the list with the whole library), so it is run by hand.
import { PROTOCOL_VERSION, lensBucket, lensSelectedKeys } from "../../../../packages/browser-protocol/src/index";
import { connectExtension, installExtensionBridge } from "../scripts/helpers";

type Counts = Record<string, number | null>;
// The list is virtualized (FAC-599): the DOM holds the rows near the viewport, so `list` is the window at the top of the
// list and `total` is what the list announces (aria-setsize on every row) -- the number of links the page has loaded.
type Snap = { mode: "sidebar" | "rail"; list: string[]; total: number | null; counts: Counts; header: Counts | null };
type Row = {
  write: string;
  rows: number;
  before: string; // UI right after the write, no reload
  after: string; // UI after a full reload
  truth: string; // totals counted from GET /library
  diffs: string[];
  result: "pass" | "FAIL" | "not run";
  note?: string;
  ms?: number;
};

const fmt = (c: Counts, header?: Counts | null) =>
  Object.entries(c)
    .filter(([k]) => k !== "Browser")
    .map(([k, v]) => `${k}=${v ?? "·"}`)
    .join(" ") + (header ? ` | header ${Object.entries(header).map(([k, v]) => `${k}=${v ?? "·"}`).join(" ")}` : "");

/** The extension stand-in, run inside the page: one window with the tabs the journey stored in sessionStorage. */
function fakeBridge() {
  const raw = sessionStorage.getItem("fakeBridge");
  if (!raw) return;
  const mode = JSON.parse(raw);
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  const tabs = () =>
    (JSON.parse(sessionStorage.getItem("fakeTabs") || "[]") as string[]).map((url, i) => ({
      tabId: 100 + i, tabInstanceId: `fake-${i}`, documentRevision: 1, windowId: 1, index: i, groupId: null, title: `Tab ${i + 1}`, url,
      favIconUrl: null, status: "complete", active: i === 0, pinned: false, audible: false, discarded: false, frozen: false,
      content: "available", sleep: null, capturedAt: null, load: null, firstSeenAt: 1,
    }));
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command } = data.request;
    if (command === "hello")
      return reply(id, { protocol: mode.protocol, extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: mode.caps, contentAccess: true });
    if (command === "snapshot") return reply(id, { revision: 1, windowId: 1, tabs: tabs(), groups: [], linklogTabs: 1, loadRun: null });
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    if (command === "capture") return reply(id, { captures: [] });
    if (command === "clean") return reply(id, { removed: 0, requests: [] });
    if (command === "loadSettings") return reply(id, { concurrency: 1 });
    return reply(id, { items: [], loadRun: null, groups: 0, removed: 0 });
  });
}

export default (async (ctx) => {
  const { page, api, fixture, step, check, shot, note } = ctx;
  const rows: Row[] = [];
  const prefix = `qa${Date.now() % 100000}`;
  const palette = page.getByRole("dialog", { name: "Commands" });
  const art = (p: string) => fixture("article", p);

  // In-flight API requests the page itself made, so "settled" means the page stopped talking to the server.
  let inflight = 0;
  page.on("request", (r) => /\/api\//.test(r.url()) && inflight++);
  page.on("requestfinished", (r) => /\/api\//.test(r.url()) && inflight--);
  page.on("requestfailed", (r) => /\/api\//.test(r.url()) && inflight--);
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => { pageErrors.push(e.message); console.log(`  ! page error: ${e.message.split("\n")[0]}`); });
  const writes: { method: string; path: string; status: number; bytes: number; whole: boolean }[] = [];
  page.on("response", async (r) => {
    const q = new URL(r.url());
    if (q.pathname.startsWith("/api/") && r.request().method() !== "GET") {
      const body = await r.body().catch(() => Buffer.alloc(0));
      // The whole library carries `capabilities`; a patch (what a write now answers) never does.
      const whole = r.status() < 400 && "capabilities" in (JSON.parse(body.toString() || "{}") as object);
      writes.push({ method: r.request().method(), path: q.pathname, status: r.status(), bytes: body.length, whole });
    }
  });

  // ---- the virtualized list -----------------------------------------------------------------------------------------
  /** Scrolls the element that scrolls the list (the closest scrolling ancestor of role=list) to the top, or by a step. */
  const scrollList = async (to: "top" | "step") => {
    const moved = await page.evaluate((how) => {
      const list = document.querySelector('[role="list"]');
      let el = list?.parentElement ?? null;
      while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = how === "top" ? 0 : before + el.clientHeight * 0.7;
      return how === "top" ? true : Math.abs(el.scrollTop - before) >= 1;
    }, to);
    await Bun.sleep(to === "top" ? 250 : 150);
    return moved;
  };
  /** Only the rows near the viewport are in the DOM: scroll from the top until the locator matches (the pages load as it scrolls). */
  const reveal = async (loc: ReturnType<typeof page.locator>) => {
    await scrollList("top");
    for (let i = 0; i < 80; i++) {
      if (await loc.count()) {
        await loc.first().scrollIntoViewIfNeeded();
        return loc;
      }
      if (!(await scrollList("step"))) await Bun.sleep(700); // at the end: give the next page a moment to arrive
    }
    return loc;
  };

  // ---- reading -----------------------------------------------------------------------------------------------------
  /** What the page shows: the rows, every count in the sidebar or the rail, and the open lens's header chips. */
  const read = async (lensName?: string): Promise<Snap> => {
    await scrollList("top");
    return page.evaluate((lens) => {
      const counts: Record<string, number | null> = {};
      const num = (t: string | null | undefined) => (t && /^\d+$/.test(t.trim()) ? Number(t.trim()) : null);
      let mode: "sidebar" | "rail" = "sidebar";
      const labels = [...document.querySelectorAll("[data-label]")];
      if (labels.length) {
        for (const el of labels) {
          const v = num(el.nextElementSibling?.textContent);
          if (v !== null && el.textContent!.trim() !== "Browser") counts[el.textContent!.trim()] = v;
        }
      } else {
        mode = "rail";
        const nav = document.querySelector('nav[aria-label="Library"]');
        for (const b of nav?.parentElement?.querySelectorAll("button[aria-label]") ?? []) {
          const m = /^(.*), (\d+)$/.exec(b.getAttribute("aria-label")!);
          if (m && m[1] !== "Browser") counts[m[1]!] = Number(m[2]);
        }
      }
      let header: Record<string, number | null> | null = null;
      if (lens) {
        const h2 = [...document.querySelectorAll("h2")].find((h) => h.textContent?.trim() === lens);
        const box = h2?.closest("div.space-y-1\\.5");
        if (box) {
          header = {};
          for (const b of box.querySelectorAll("button")) {
            const n = b.querySelector("span.tabular");
            if (n) header[b.textContent!.replace(n.textContent!, "").trim()] = num(n.textContent);
          }
        }
      }
      const items = [...document.querySelectorAll('[role="listitem"][aria-setsize]')];
      const total = items.length ? Number(items[0]!.getAttribute("aria-setsize")) : null;
      return { mode, list: [...document.querySelectorAll("[data-pick-id]")].map((e) => e.getAttribute("data-pick-id")!), total, counts, header };
    }, lensName);
  };

  /** The real totals, counted from the whole library by the rules each number states. */
  const truth = async (lensName?: string) => {
    const lib = await api.library();
    const counts: Counts = {
      "All links": lib.links.length,
      Untagged: lib.links.filter((l: any) => !l.tags.length).length,
    };
    const attention = lib.links.filter((l: any) => l.attention_kind !== null).length;
    if (attention) counts["Needs attention"] = attention;
    for (const t of lib.tags) counts[t.name] = lib.links.filter((l: any) => l.tags.some((x: any) => x.id === t.id)).length;
    let header: Counts | null = null;
    for (const lens of (lib as any).lenses.filter((x: any) => x.scope !== "browser")) {
      const mine = lib.links.flatMap((l: any) => l.lens_results.filter((r: any) => r.lens_id === lens.id));
      counts[lens.name] = mine.length;
      if (lensName === lens.name && lens.type !== "score") {
        const h: Counts = {};
        const keys = lens.type === "noul" ? ["yes", "unsure", "no"] : lens.options.map((o: any) => o.key);
        const label = (k: string) => (lens.type === "noul" ? { yes: "Yes", unsure: "Unsure", no: "No" }[k]! : lens.options.find((o: any) => o.key === k)?.label ?? k);
        for (const k of keys) h[label(k)] = 0;
        if (lens.type === "multi") h.None = 0;
        for (const r of mine) {
          if (lens.type === "multi") {
            const sel = lensSelectedKeys(lens, r);
            if (!sel.length) h.None!++;
            for (const k of sel) h[label(k)]!++;
          } else h[label(lensBucket(lens, r))]!++;
        }
        header = mine.length ? h : null;
      }
    }
    return { counts, header, ids: lib.links.map((l: any) => l.id), batches: lib.batches };
  };

  /** The server's own /counts, which the page reads, checked against the totals above. */
  const serverCounts = async () => {
    const c = await api.get("/counts");
    const lib = await api.library();
    const out: Counts = { "All links": c.all, Untagged: c.untagged };
    if (c.attention) out["Needs attention"] = c.attention;
    for (const t of lib.tags) out[t.name] = c.tags[t.id] ?? 0;
    for (const l of (lib as any).lenses.filter((x: any) => x.scope !== "browser")) out[l.name] = c.lenses[l.id]?.total ?? 0;
    return out;
  };

  // ---- settling ----------------------------------------------------------------------------------------------------
  /** The server has no work left, and the page has been quiet for a moment (replies and the counts read after them). */
  const settle = async () => {
    const t0 = Date.now();
    let quiet = Date.now();
    while (Date.now() - t0 < 90_000) {
      const lib = await api.library();
      const idle = !lib.links.some((l: any) => l.processing) && lib.batches.every((b: any) => b.active === 0);
      if (inflight > 0 || !idle) quiet = Date.now();
      if (idle && Date.now() - quiet > 1500) return Date.now() - t0;
      await Bun.sleep(250);
    }
    return Date.now() - t0;
  };
  /** After a reload, wait until the page shows its numbers and they stop changing. */
  const stable = async (lensName?: string) => {
    let last = "";
    for (let i = 0; i < 80; i++) {
      await Bun.sleep(300);
      const s = await read(lensName).catch(() => null);
      const key = JSON.stringify(s);
      if (s && Object.values(s.counts).some((v) => v !== null) && key === last && inflight === 0) return s;
      last = key;
    }
    return read(lensName);
  };
  const open = async (view: "all" | string) => {
    if (view === "all") await page.getByRole("button", { name: /^All links/ }).first().click();
    else if (await page.locator("[data-label]").count()) await page.locator(`button:has([data-label]:text-is("${view}"))`).first().click();
    else await page.getByRole("button", { name: new RegExp(`^${view}, `) }).first().click();
    await Bun.sleep(300);
  };

  // QA_ONLY=lens,rail reruns just those groups (add, tags, attention, delete, cancel, tagadmin, lens, rail, browser).
  const ONLY = process.env.QA_ONLY?.split(",").filter(Boolean);
  let G = "";
  const grp = (g: string) => (G = g);
  const enabled = () => !ONLY || ONLY.includes(G);
  // ---- the matrix --------------------------------------------------------------------------------------------------
  let n = 0;
  /**
   * One write: act through the UI, let the page settle, read the UI and the real totals, reload, read the UI again.
   * `view` is the view to reopen after the reload ("all", or a lens's name for its header counts).
   */
  async function write(name: string, act: () => Promise<void>, view: "all" | string = "all", extra?: () => Promise<string[]>, preopen = view !== "all") {
    if (!enabled()) return;
    const id = String(++n).padStart(2, "0");
    await step(`${id} ${name}`);
    const row: Row = { write: name, rows: 0, before: "", after: "", truth: "", diffs: [], result: "pass" };
    const lensName = view === "all" ? undefined : view;
    try {
      if (preopen) await open(view);
      writes.length = 0;
      await act();
      row.ms = await settle();
      const now = await read(lensName);
      const real = await truth(lensName);
      const srv = await serverCounts();
      await shot(`w${id}-before-reload`);
      row.rows = now.total ?? now.list.length;
      row.before = fmt(now.counts, now.header);
      row.truth = fmt(real.counts, real.header);
      await page.reload();
      await page.waitForSelector("[data-label], nav[aria-label=Library]");
      if (view !== "all") await open(view);
      const after = await stable(lensName);
      await shot(`w${id}-after-reload`);
      row.after = fmt(after.counts, after.header);
      const diffs: string[] = [];
      const cmp = (what: string, a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b) && diffs.push(`${what}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
      cmp("counts before≠after reload", now.counts, after.counts);
      cmp("counts before reload≠real totals", now.counts, real.counts);
      cmp("counts after reload≠real totals", after.counts, real.counts);
      cmp("GET /counts≠real totals", srv, real.counts);
      cmp("list size before≠after reload", now.total, after.total);
      // The drawn window is a few rows past the viewport and its size varies by one or two (overscan, a row kept mounted for focus),
      // so compare the rows both windows drew, from the top.
      const drawn = Math.min(now.list.length, after.list.length);
      cmp("list rows at the top before≠after reload", now.list.slice(0, drawn), after.list.slice(0, drawn));
      if (view === "all") {
        cmp("list size≠library size", now.total, real.ids.length);
        const stray = now.list.filter((id) => !real.ids.includes(id));
        if (stray.length) diffs.push(`rows drawn that are not in the library: ${JSON.stringify(stray)}`);
        if (now.list.length < Math.min(now.total ?? 0, 6)) diffs.push(`only ${now.list.length} of ${now.total} rows drawn at the top`);
      }
      if (lensName) {
        cmp("lens header before≠after reload", now.header, after.header);
        cmp("lens header≠real", now.header, real.header);
      }
      for (const w of writes.filter((x) => x.whole))
        diffs.push(`reply of ${w.method} ${w.path.replace("/api", "")} is the whole library (${(w.bytes / 1024).toFixed(1)} KB), not the rows the write touched`);
      if (extra) diffs.push(...(await extra()));
      row.diffs = diffs;
      row.result = diffs.length ? "FAIL" : "pass";
      row.note = writes.map((w) => `${w.method} ${w.path.replace("/api", "")} ${w.status} ${(w.bytes / 1024).toFixed(1)}KB${w.whole ? " (WHOLE LIBRARY)" : ""}`).join("; ");
    } catch (e) {
      row.result = "not run";
      row.diffs = [`could not drive it: ${String((e as Error).message).split("\n").slice(0, 6).join(" | ")}`];
      await shot(`w${id}-error`).catch(() => {});
      await page.keyboard.press("Escape").catch(() => {});
      await page.reload().catch(() => {});
      await page.waitForSelector("[data-label], nav[aria-label=Library]").catch(() => {});
    }
    rows.push(row);
    console.log(`  ${row.result === "pass" ? "✓" : row.result === "FAIL" ? "✗" : "?"} ${name}  [${row.before}]${row.diffs.length ? "\n      " + row.diffs.join("\n      ") : ""}`);
    if (view !== "all") await open(view).catch(() => {});
    else await open("all").catch(() => {});
  }

  // ---- UI drivers --------------------------------------------------------------------------------------------------
  const titleOf = async (url: string) => (await check(`API: ${url} listed`, () => api.link(url), { timeout: 20_000 })).title as string;
  const rowOf = (id: string) => page.locator(`[data-pick-id="${id}"]`);
  const pasteInto = (urls: string[]) =>
    palette.getByRole("combobox").evaluate((el, list) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", list.join("\n"));
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, urls);
  async function addLinks(urls: string[], tag?: string) {
    await page.getByRole("button", { name: "Add link" }).first().click();
    if (urls.length === 1) {
      await palette.getByRole("combobox").fill(urls[0]!);
      await page.keyboard.press("Enter");
    } else await pasteInto(urls);
    await palette.getByRole("option", { name: new RegExp(`^Save ${urls.length} links? to Library`) }).waitFor();
    if (tag) {
      await page.keyboard.type(tag);
      await palette.getByRole("option", { name: new RegExp(`(Create tag “${tag}”|^${tag})`) }).first().waitFor();
      await page.keyboard.press("Enter");
      await Bun.sleep(200);
    }
    await page.keyboard.press("Enter");
    await palette.waitFor({ state: "hidden" });
  }
  const openInspector = async (title: string) => {
    await (await reveal(page.getByText(title, { exact: true }))).first().click();
    await page.getByRole("button", { name: "Close inspector" }).waitFor();
  };
  const closeInspector = async () => {
    const b = page.getByRole("button", { name: "Close inspector" });
    if (await b.isVisible().catch(() => false)) await b.click();
  };
  const inspectorAddTag = async (tag: string) => {
    await page.getByRole("button", { name: "Add tag" }).first().click();
    await page.getByPlaceholder("Add or create tag…").fill(tag);
    await page.locator("[cmdk-item]").first().waitFor();
    await page.keyboard.press("Enter");
    await Bun.sleep(300);
    await page.keyboard.press("Escape");
    await Bun.sleep(300);
    await closeInspector();
  };
  async function deleteFromInspector() {
    const inspector = page.getByRole("button", { name: "Close inspector" }).locator("xpath=ancestor::*[.//button[@aria-label='Link actions']][1]");
    await inspector.getByRole("button", { name: "Link actions" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog", { name: "Delete this link?" }).getByRole("button", { name: "Delete" }).click();
  }
  const sidebarMenu = async (kind: "Tag" | "Lens", name: string, item: RegExp) => {
    await page.getByRole("button", { name: `${kind} options for ${name}` }).click();
    await page.getByRole("menuitem", { name: item }).click();
  };

  // ---- set-up (through the API: the writes under test are the ones below) -----------------------------------------
  await step("Set up a small library: ready links, links needing attention, a link with related links");
  const ok = ["a", "b", "c", "d", "e", "f"].map((p) => art(`ok-${p}`));
  const gone = ["1", "2", "3"].map((p) => fixture("gone", `g-${p}`));
  const wall = fixture("render-timeout", "rt");
  for (const url of [...ok, ...gone, wall]) await api.send("POST", "/links", { url });
  const links = await check("API: every set-up link settled", async () => {
    const found = await Promise.all([...ok, ...gone, wall].map((u) => api.link(u)));
    return found.every((l) => l && !l.processing) && found;
  }, { timeout: 90_000 });
  const L = Object.fromEntries([...ok, ...gone, wall].map((u, i) => [u, links[i]]));
  const withLinks = L[ok[1]!];
  await api.send("PUT", `/links/${withLinks.id}/content`, { markdown: "# Related\n\n[Alpha](https://alpha.example/one) and [Beta](https://beta.example/two)\n\njev:yes" });
  // Marks the content steering the fixture Jev, so lens results vary: yes / no / unsure / (hash).
  const mark = ["jev:yes", "jev:no", "jev:unsure", "jev:choice=alpha", "jev:choice=beta", "jev:yes"];
  for (const [i, url] of ok.entries()) if (url !== ok[1]) await api.send("PUT", `/links/${L[url].id}/content`, { markdown: `# Mark ${i}\n\n${mark[i]}` });
  // Six links for the lenses, each content steering fixture Jev's yes/no/unsure and its choice.
  const lensMarks = ["jev:yes jev:choice=alpha", "jev:no jev:choice=beta", "jev:unsure jev:choice=alpha", "jev:yes jev:choice=beta", "jev:no jev:choice=alpha", "plain"];
  const lensUrls = lensMarks.map((_, i) => art(`lens-${i}`));
  const railUrls = [art("rail-a"), art("rail-b"), fixture("gone", "rail-g1"), fixture("gone", "rail-g2")];
  for (const url of [...lensUrls, ...railUrls]) await api.send("POST", "/links", { url });
  const extra = await check("API: lens and rail links settled", async () => {
    const found = await Promise.all([...lensUrls, ...railUrls].map((u) => api.link(u)));
    return found.every((l) => l && !l.processing) && found;
  }, { timeout: 90_000 });
  for (const [i, url] of lensUrls.entries()) await api.send("PUT", `/links/${extra[i].id}/content`, { markdown: `# Lens link ${i}\n\n${lensMarks[i]}` });
  const lensLinks = extra.slice(0, 6);
  const railLinks = extra.slice(6);
  await page.reload();
  await check("Page lists the set-up links", async () => (await read()).list.length >= 10);
  await stable();
  const base = await read();
  await note("baseline", { ui: base, tags: "none" });
  const flagged = (u: string) => L[u];

  // ======================================================================================================================
  grp("add");
  // Add a link: new, duplicate, with a new tag
  const n1 = art("new-1");
  await write("Add a link (new)", () => addLinks([n1]));
  await write("Add a link (duplicate of the one just added)", () => addLinks([n1]));
  const n2 = art("new-2");
  await write("Add a link with a new tag", () => addLinks([n2], `${prefix}-t1`));
  // Import with tags (two URLs pasted, one new tag, plus one already saved)
  await write("Import 2 links with tags", () => addLinks([art("imp-1"), art("imp-2")], `${prefix}-t2`));

  grp("tags");
  // Edit tags (inspector): add an existing tag, add a new tag, remove one
  const titleA = L[ok[0]!].title;
  await write("Edit tags: add an existing tag", async () => {
    await openInspector(titleA);
    await inspectorAddTag(`${prefix}-t1`);
  });
  await write("Edit tags: add a new tag", async () => {
    await openInspector(titleA);
    await inspectorAddTag(`${prefix}-t3`);
  });
  await write("Edit tags: remove a tag", async () => {
    await openInspector(titleA);
    // The chips sit next to the inspector's Add tag button (the same chip in a row has no remove button).
    await page.getByRole("button", { name: "Add tag" }).first().locator("xpath=..").getByRole("button", { name: `Remove ${prefix}-t1`, exact: true }).click();
    await Bun.sleep(300);
    await closeInspector();
  });

  grp("attention");
  // Needs attention: Dismiss, Retry, Use preview, hide a related link
  const g1 = flagged(gone[0]!), g2 = flagged(gone[1]!);
  await write("Dismiss a flagged link", async () => {
    await (await reveal(rowOf(g1.id))).getByRole("button", { name: "Dismiss", exact: true }).click();
  }, "all", async () => ((await api.library()).links.find((l: any) => l.id === g1.id).attention_kind === null ? [] : ["the stored link is still flagged"]));
  await write("Retry a flagged link", async () => {
    await (await reveal(rowOf(g2.id))).getByRole("button", { name: "Retry", exact: true }).click();
  });
  // The product falls back to the preview on its own, so the state Use preview is for (content failed for good, preview
  // metadata usable, nothing stored) is written straight into D1; the click and its reply are the real UI and Worker.
  const w = L[ok[2]!];
  ctx.d1("UPDATE links SET content_key=NULL,content_source=NULL,content_state='failed',content_reason='empty',attention_kind='content',attention_reason='empty',attention_at=? WHERE id=?", new Date().toISOString(), w.id);
  await write("Use preview on a content-failed link", async () => {
    await page.reload();
    await (await reveal(rowOf(w.id))).getByRole("button", { name: "Use preview", exact: true }).waitFor();
    await (await reveal(rowOf(w.id))).getByRole("button", { name: "Use preview", exact: true }).click();
  }, "all", async () => {
    const l = (await api.library()).links.find((x: any) => x.id === w.id);
    return l.content_source === "preview" && l.attention_kind === null ? [] : [`Use preview did not store the preview (content_source=${l.content_source}, attention=${l.attention_kind})`];
  });
  await write("Hide a related link", async () => {
    await openInspector(withLinks.title);
    await page.getByRole("tab", { name: /^Links/ }).click();
    await page.getByRole("button", { name: "Hide Alpha" }).click();
    await Bun.sleep(300);
    await closeInspector();
  }, "all", async () => ((await api.library()).links.find((l: any) => l.id === withLinks.id).hidden_related_urls.some((u: string) => u.includes("alpha.example")) ? [] : ["the related link is not hidden in the stored link"]));

  grp("delete");
  // Delete one, delete several
  await write("Delete one link", async () => {
    await openInspector(L[ok[5]!].title);
    await deleteFromInspector();
  });
  await write("Delete several links", async () => {
    await (await reveal(page.getByRole("checkbox", { name: `Select ${L[ok[3]!].title}` }))).first().click({ force: true });
    await (await reveal(page.getByRole("checkbox", { name: `Select ${L[ok[4]!].title}` }))).first().click({ force: true });
    await page.keyboard.press("ControlOrMeta+k");
    await palette.getByRole("option", { name: /^Delete/ }).click();
    await page.getByRole("alertdialog", { name: "Delete 2 links?" }).getByRole("button", { name: "Delete 2 links" }).click();
  });

  grp("cancel");
  // Activity: cancel one job, cancel a batch. Six `slow-ok` links queue behind the Browser pool (2 slots, ~28 s each), so most jobs are still waiting.
  const openActivity = async () => {
    await page.getByRole("button", { name: /^(Activity|Extracting|Auto-tagging|Applying lens)/ }).first().click();
    await page.getByRole("dialog", { name: "Activity" }).waitFor();
  };
  const queuePool = async (tag: string) => {
    const urls = [1, 2, 3, 4, 5, 6].map((i) => fixture("slow-ok", `${tag}-${i}`));
    await api.send("POST", "/import", { urls });
    await page.reload();
    await open("all");
    await openActivity();
    const sheet = page.getByRole("dialog", { name: "Activity" });
    await sheet.getByText("Extract context", { exact: true }).first().click();
    return sheet;
  };
  await write("Cancel one job in a batch", async () => {
    const sheet = await queuePool("cj");
    const cancel = sheet.getByRole("button", { name: "Cancel", exact: true });
    await cancel.last().waitFor();
    await cancel.last().click();
    await Bun.sleep(500);
    await page.keyboard.press("Escape");
  });
  await write("Cancel a whole batch", async () => {
    const sheet = await queuePool("cb");
    await sheet.getByRole("button", { name: "Cancel batch" }).first().click();
    await Bun.sleep(500);
    await page.keyboard.press("Escape");
  });

  grp("tagadmin");
  // Tags: create, rename (a tag with links), delete (a tag with links)
  const tagDialog = page.getByRole("dialog", { name: /tag/i });
  await write("Create a tag", async () => {
    await page.getByRole("button", { name: "New tag" }).click();
    await page.locator("#tag-name").fill(`${prefix}-fresh`);
    await page.getByRole("button", { name: "Create tag" }).click();
    await tagDialog.waitFor({ state: "hidden" });
  });
  await write("Rename a tag", async () => {
    await sidebarMenu("Tag", `${prefix}-t1`, /^Edit tag/);
    await page.locator("#tag-name").fill(`${prefix}-t1-renamed`);
    await page.getByRole("button", { name: "Save changes" }).click();
    await tagDialog.waitFor({ state: "hidden" });
  });
  await write("Delete a tag that has links", async () => {
    await sidebarMenu("Tag", `${prefix}-t2`, /^Delete tag/);
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete tag" }).click();
  });

  grp("lens");
  // Lenses on the six marked links: a yes/no, a pick-one and a pick-many lens, each run on the selection at creation.
  const pick = async () => {
    for (const l of lensLinks) {
      const box = (await reveal(page.getByRole("checkbox", { name: `Select ${l.title}` }))).first();
      if (!(await box.isChecked())) await box.click({ force: true });
    }
  };
  const createLens = async (type: "Yes / No" | "Pick one" | "Pick many", name: string, question: string, options: string[] = []) => {
    await open("all");
    await pick();
    await page.getByRole("button", { name: "New lens" }).click();
    const dialog = page.getByRole("dialog", { name: "New lens" });
    await dialog.getByRole("button", { name: new RegExp(`^${type}`) }).click();
    await dialog.locator("#lens-name").fill(name);
    await dialog.locator("#lens-question").fill(question);
    for (const [i, label] of options.entries()) await dialog.getByPlaceholder("Option", { exact: true }).nth(i).fill(label);
    await dialog.getByRole("button", { name: "Create lens" }).click();
    await dialog.waitFor({ state: "hidden" });
    await settle();
    await page.keyboard.press("Escape");
    await open(name);
  };
  const lensNoul = `${prefix}-yesno`, lensChoice = `${prefix}-pick1`, lensMulti = `${prefix}-pickmany`;
  await write("Create a yes/no lens (runs on 6 links)", () => createLens("Yes / No", lensNoul, "Is this a yes?"), lensNoul, undefined, false);
  await write("Create a pick-one lens (runs on 6 links)", () => createLens("Pick one", lensChoice, "Which one is it?", ["Alpha", "Beta"]), lensChoice, undefined, false);
  await write("Create a pick-many lens (runs on 6 links)", () => createLens("Pick many", lensMulti, "Which apply?", ["Alpha", "Beta"]), lensMulti, undefined, false);
  const raiseThreshold = async (name: string) => {
    await sidebarMenu("Lens", name, /^Edit lens/);
    const dialog = page.getByRole("dialog", { name: "Edit lens" });
    await dialog.getByRole("slider").focus();
    await page.keyboard.press("End");
    await dialog.getByRole("button", { name: "Save lens" }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  await write("Edit the yes/no lens (threshold to 99%)", () => raiseThreshold(lensNoul), lensNoul);
  await write("Edit the pick-many lens (threshold to 99%)", () => raiseThreshold(lensMulti), lensMulti);
  await write("Delete the pick-one lens while its view is open", async () => {
    await open(lensChoice);
    await sidebarMenu("Lens", lensChoice, /^Delete lens/);
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete lens" }).click();
  });

  // The same writes with the sidebar collapsed to the rail: its numbers must follow too.
  grp("rail");
  if (enabled()) {
    await step("Collapse the sidebar to the rail");
    await page.keyboard.press("ControlOrMeta+\\");
    await check("The rail replaces the sidebar", async () => (await read()).mode === "rail");
  }
  await write("[rail] Add a link", () => addLinks([art("rail-new")]));
  await write("[rail] Dismiss a flagged link", async () => {
    await (await reveal(rowOf(railLinks[2].id))).getByRole("button", { name: "Dismiss", exact: true }).click();
  });
  await write("[rail] Edit tags: add a tag", async () => {
    await openInspector(railLinks[0].title);
    await inspectorAddTag(`${prefix}-fresh`);
  });
  await write("[rail] Delete one link", async () => {
    await openInspector(railLinks[1].title);
    await deleteFromInspector();
  });
  if (enabled()) await page.keyboard.press("ControlOrMeta+\\");

  grp("browser");
  // Save from Browser: a scripted stand-in for the extension lists two tabs; Save puts them in the library.
  if (enabled()) {
    await step("Connect the fake extension and open the Browser view");
    await installExtensionBridge(page, fakeBridge);
    await page.evaluate((urls) => sessionStorage.setItem("fakeTabs", JSON.stringify(urls)), [art("tab-1"), art("tab-2")]);
    await connectExtension(page, { protocol: PROTOCOL_VERSION, caps: ["tabs", "groups", "lenses", "capture", "save", "close", "forget", "open"] } as any, { openBrowser: true });
  }
  await write("Save two tabs from Browser", async () => {
    await check("Browser lists the two tabs", async () => (await page.locator("[data-tab-id]").count()) === 2);
    const before = (await read()).counts["All links"] ?? 0;
    for (const t of await page.locator("[data-tab-id]").all()) await t.getByRole("checkbox").first().check({ force: true });
    await page.locator("button", { hasText: /^Save 2/ }).first().click({ timeout: 8000 });
    await check("Sidebar All links rose by 2 while still in Browser", async () => ((await read()).counts["All links"] ?? 0) === before + 2);
    await open("all");
  });

  await note("matrix-so-far", rows);
  await note("matrix", rows);
  const bad = rows.filter((r) => r.result !== "pass");
  await check(`Every write left the list and the counts right without a reload, and answered with a patch (${rows.length - bad.length}/${rows.length})`, () => bad.length === 0 && true);
}) satisfies Journey;
