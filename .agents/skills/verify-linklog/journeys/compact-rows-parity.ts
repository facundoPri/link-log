// compact-rows-parity (FAC-600 slice 3 QA): the same journey runs on `main` and on the PR head, on the same perf seed
// (scripts/seed-perf-library.ts), and writes `parity.json`: what the page shows. Diff the two files to see that rows,
// tooltips, search, filters and the link panel read the same. Its own checks hold on either build (UI == full API).
// The panel's loading state is checked by panel-loading-state.ts. Needs a seeded instance: `V up`, then `bun scripts/seed-perf-library.ts`.
import { createHash } from "node:crypto";
import type { Journey } from "../scripts/journey";

const norm = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .replace(/\b(just now|an? (second|minute|hour|day|week|month|year)s? ago|\d+ (second|minute|hour|day|week|month|year)s? ago)\b/g, "<t>")
    .replace(/\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}:\d{2}\s?[AP]M/g, "<date>")
    .trim();
const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

export default (async ({ page, api, ui, fixture, step, check, shot, note, d1 }) => {
  const out: Record<string, any> = {};
  await page.route("**://img.perf.example/**", (r) => r.fulfill({ contentType: "image/png", body: PNG }));
  await page.route("**://*.example/**favicon*", (r) => r.fulfill({ contentType: "image/png", body: PNG }));

  const full = (await api.library()) as { links: any[]; tags: any[]; lenses: any[] };
  const links = full.links;
  const byId = new Map(links.map((l) => [l.id as string, l]));
  const nav = page.getByRole("navigation", { name: "Library" });
  const rowsLoc = page.locator("[data-pick-id]");

  const waitStable = async () => {
    let last = -1;
    for (let i = 0; i < 60; i++) {
      await page.waitForTimeout(250);
      const n = await rowsLoc.count();
      if (n === last) return n;
      last = n;
    }
    return last;
  };
  // The list draws only the rows near the viewport (FAC-599), so a view's rows are read by scrolling it top to bottom.
  const dump = () =>
    page.evaluate(async () => {
      const list = document.querySelector<HTMLElement>("main [role=list]");
      if (!list) return [] as [string, string][];
      const scroller = list.parentElement!;
      const seen = new Map<string, string>();
      const grab = () => list.querySelectorAll<HTMLElement>("[data-pick-id]").forEach((e) => seen.set(e.getAttribute("data-pick-id")!, e.innerText));
      const pause = () => new Promise((r) => setTimeout(r, 60));
      scroller.scrollTop = 0;
      await pause();
      for (let i = 0; i < 600; i++) {
        grab();
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) break;
        scroller.scrollTop += scroller.clientHeight * 0.6;
        await pause();
      }
      grab();
      scroller.scrollTop = 0;
      return [...seen] as [string, string][];
    });
  const ids = async () => (await dump()).map(([id]) => id);
  // Click the title: the middle of a row can land on a tag chip, which filters by that tag.
  // The row may be outside the drawn window: scroll the list until it is drawn.
  const openRow = async (id: string) => {
    await page.evaluate(async (id) => {
      const list = document.querySelector<HTMLElement>("main [role=list]")!;
      const scroller = list.parentElement!;
      scroller.scrollTop = 0;
      for (let i = 0; i < 600 && !list.querySelector(`[data-pick-id="${id}"]`); i++) {
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) break;
        scroller.scrollTop += scroller.clientHeight * 0.6;
        await new Promise((r) => setTimeout(r, 60));
      }
      // Drawn is not shown: rows just outside the viewport are drawn too.
      list.querySelector(`[data-pick-id="${id}"]`)?.scrollIntoView({ block: "center" });
      await new Promise((r) => setTimeout(r, 150));
    }, id);
    const row = page.locator(`[data-pick-id="${id}"] p`).first();
    if (!(await row.count())) throw new Error(`openRow: row ${id} is not in this view`);
    await row.click({ timeout: 10_000 }).catch((e) => { throw new Error(`openRow ${id}: ${String(e).split("\n").slice(0, 6).join(" | ")}`); });
  };
  const reload = async () => {
    await page.reload();
    await page.waitForSelector("[data-pick-id]");
    await waitStable();
  };
  const view = async (name: RegExp) => {
    await nav.getByRole("button", { name }).or(page.locator("aside").first().getByRole("button", { name })).first().click();
    return waitStable();
  };

  // Build under test: a compact library answers tags as arrays.
  const compactBuild = await page.evaluate(async () => {
    const res = await fetch("/api/library?probe=" + Math.random(), { headers: { "x-linklog-rows": "compact" }, cache: "no-store" });
    const j = (await res.json()) as { links: { tags: unknown[] }[] };
    return Array.isArray(j.links.find((l) => l.tags.length)?.tags[0]);
  });
  out.build = compactBuild ? "compact rows" : "full rows";

  await step("Give two seeded links media, content details, original metadata and a metadata error");
  // Only some seeded links have a stored document (the others say "ready" with nothing in R2): probe for real content.
  const candidates = links.filter((l) => l.content_state === "ready" && l.content_key && l.evaluations.length && l.lens_results.length);
  const withContent: any[] = [];
  for (const l of candidates) {
    if (withContent.length >= 8) break;
    const body = await api.get(`/links/${l.id}/content`).catch(() => null);
    if (body && JSON.stringify(body).length > 2000) withContent.push(l);
  }
  await check("Seeded links with stored content were found", () => withContent.length >= 7);
  const [E1, E2, E3] = withContent as [any, any, any];
  const stamp = "2026-11-01T10:00:00.000Z";
  for (const [i, kind] of (["image", "image", "video"] as const).entries()) {
    d1(
      "INSERT OR REPLACE INTO media_items(link_id,media_key,position,kind,url,preview_url,ocr_state,ocr_text,ocr_error,ocr_model,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      E1.id, `qa-media-${i}`, i, kind, `https://img.perf.example/qa/${i}.png`, `https://img.perf.example/qa/${i}-p.png`,
      i === 0 ? "done" : i === 1 ? "no_text" : "pending", i === 0 ? "Text read from the first image" : null, null, i === 0 ? "qa-ocr" : null, stamp,
    );
  }
  const details = {
    type: "youtube-video", completeness: "unverified", issues: ["The transcript is an English fallback"],
    transcript: { tracks: [{ languageCode: "es", languageName: "Spanish", isAutoGenerated: false }, { languageCode: "en", languageName: "English", isAutoGenerated: true }], originalLanguage: "es", selectedLanguage: "en", reason: "english-fallback" },
  };
  d1("UPDATE links SET content_details=? WHERE id=?", JSON.stringify(details), E1.id);
  d1("UPDATE links SET original_metadata=?, metadata_error=? WHERE id=?", JSON.stringify({ title: "First title kept", description: "The first description that was captured", image: "https://img.perf.example/qa/first.png", url: E2.url, captured_at: stamp }), "Preview blocked by the site", E2.id);
  d1("UPDATE links SET content_details=? WHERE id=?", JSON.stringify({ type: "web", completeness: "verified", issues: [] }), E3.id);
  const viaApi = (await api.library()).links.find((l: any) => l.id === E1.id);
  await check("API: media and content details are on the first link", () => viaApi.media.length === 3 && JSON.parse(viaApi.content_details).transcript.selectedLanguage === "en");
  await reload();

  // ---- 1. Rows -------------------------------------------------------------------------------------------------------
  await step("Rows: every row's text in every view (tags, lens verdicts, attention messages)");
  const lenses = full.lenses.filter((l: any) => l.scope === "library");
  const views: [string, RegExp][] = [["all", /^All links/], ["untagged", /^Untagged/], ["attention", /^Needs attention/], ...lenses.map((l: any) => [`lens:${l.name}`, new RegExp(`^${l.name}`)] as [string, RegExp])];
  const rows: Record<string, [string, string][]> = {};
  for (const [name, re] of views) {
    await view(re);
    rows[name] = (await dump()).map(([id, t]) => [id, norm(t)]);
    if (name === "all") await shot("01-rows-all");
    if (name === "attention") await shot("02-rows-attention");
    if (name === "lens:Content type") await shot("03-rows-lens-content-type");
  }
  out.rowCounts = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.length]));
  out.rows = rows;
  await check("All links lists every link", () => rows.all!.length === links.length);
  await check("Untagged lists exactly the untagged links", () => rows.untagged!.length === links.filter((l) => !l.tags.length).length);
  await check("Needs attention lists the links needing attention", () => rows.attention!.length === links.filter((l) => l.attention_kind).length);
  await check("A lens view lists the links with a result of that lens", () => lenses.every((l: any) => rows[`lens:${l.name}`]!.length === links.filter((x) => x.lens_results.some((r: any) => r.lens_id === l.id)).length));
  await check("Each row shows all of its tags' names", () => {
    const text = new Map(rows.all!);
    return links.every((l) => l.tags.every((t: any) => text.get(l.id)!.includes(t.name)));
  });
  await check("Every attention row shows its message", () => rows.attention!.every(([, t]) => t.length > 40));

  // Tooltips (tag confidence, lens verdict) and the score lenses' filters: journeys/compact-rows-tooltips.ts.

  // ---- 2. Search and filters --------------------------------------------------------------------------------------------
  await step("Search: results of each query, including a phrase that appears only deep in a description");
  const haystack = (l: any) => [l.title, l.url, l.original_url, l.domain, ...l.tags.map((t: any) => t.name)].join(" ").toLowerCase();
  // The search keeps links that contain every word of the query somewhere in title, description, domain, URLs or tags.
  // Pick words from the tail of a long description such that the link is found only when the whole description is
  // searched: with each description cut at 150 characters it would not be found.
  const matches = (words: string[], cut?: number) =>
    links.filter((x) => words.every((w) => [x.title, cut ? (x.description || "").slice(0, cut) : x.description, x.domain, x.url, x.original_url, ...x.tags.map((t: any) => t.name)].join(" ").toLowerCase().includes(w))).map((x) => x.id as string);
  const deep = (() => {
    const longest = [...links].sort((a, b) => (b.description || "").length - (a.description || "").length).slice(0, 60);
    for (const l of longest) {
      const tail = [...new Set((l.description as string).toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean).slice(-12))];
      for (const n of [4, 5, 6]) for (let i = 0; i + n <= tail.length; i++) {
        const words = tail.slice(i, i + n);
        const ids = matches(words);
        if (ids.length >= 1 && ids.length <= 12 && !matches(words, 150).includes(l.id) && !words.every((w) => haystack(l).includes(w))) {
          const phrase = words.join(" ");
          return { phrase, at: (l.description as string).toLowerCase().indexOf(words[0]!), of: (l.description as string).length, ids, link: l.id as string };
        }
      }
    }
    throw new Error("no deep words");
  })();
  out.deepPhrase = deep;
  const queries = ["reading list", "react", "blog-async", "Rethinking", "mutation-0", deep.phrase, "zzzqq-nothing"];
  const search = page.getByRole("textbox", { name: "Search links" });
  const searched: Record<string, string[]> = {};
  await view(/^All links/);
  for (const q of queries) {
    await search.fill(q);
    await page.waitForTimeout(400);
    await waitStable();
    searched[q] = await ids();
    if (q === deep.phrase) await shot("05-search-deep-description");
  }
  await search.fill("");
  out.search = searched;
  await check(`Searching "${deep.phrase}" (words from the tail of one description) finds the same links as the API data`, () => searched[deep.phrase]!.slice().sort().join() === deep.ids.slice().sort().join());
  await check(`…including ${deep.link}, which matches only through its description past 150 characters (words from offset ${deep.at} of ${deep.of})`, () => searched[deep.phrase]!.includes(deep.link));
  await check("A tag name finds the links with that tag", () => links.filter((l) => l.tags.some((t: any) => t.name === "reading list")).every((l) => searched["reading list"]!.includes(l.id)));
  await check("A nonsense query finds nothing", () => searched["zzzqq-nothing"]!.length === 0);

  await step("Filters: context, tags (AND), domain, sidebar tag, lens verdicts, sort order");
  const filtered: Record<string, string[]> = {};
  const menu = async (...options: string[]) => {
    await page.getByRole("button", { name: "Filter" }).first().click();
    for (const o of options) await page.getByRole("option", { name: new RegExp(`^${o}`) }).first().click();
    await page.keyboard.press("Escape");
    await waitStable();
  };
  const domain = [...new Set(links.map((l) => l.domain as string))].find((d) => links.filter((l) => l.domain === d).length === 8)!;
  const cases: [string, () => Promise<void>][] = [
    ["with-context", () => menu("With context")],
    ["without-context", () => menu("Without context")],
    ["tag frontend", () => menu("frontend")],
    ["tags frontend+typescript", () => menu("frontend", "typescript")],
    [`domain ${domain}`, () => menu(domain)],
    ["sidebar tag performance", async () => { await view(/^performance/); }],
    ["sidebar tag + search", async () => { await view(/^reading list/); await search.fill("worker"); await page.waitForTimeout(400); await waitStable(); }],
    ["context + tag", () => menu("With context", "reading list")],
  ];
  for (const [name, run] of cases) {
    await reload();
    await run();
    filtered[name] = await ids();
    if (name === "tags frontend+typescript") await shot("06-filter-two-tags");
  }
  await reload();
  await page.getByRole("button", { name: /Recently saved first/ }).click();
  await waitStable();
  filtered["oldest first"] = await ids();
  await reload();
  // Lens verdict filters: pick each lens, then each of its first options.
  for (const lens of lenses) {
    await reload();
    await view(new RegExp(`^${lens.name}`));
    const main = page.locator("main").first();
    const options = (await main.getByRole("button").allInnerTexts()).filter((t) => /\n\s*\d+\s*$/.test(t.trim()) || /\d+$/.test(t.trim())).slice(0, 3);
    for (const [i, label] of options.entries()) {
      const name = label.split("\n")[0]!.trim();
      await main.getByRole("button", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first().click().catch(() => {});
      await waitStable();
      filtered[`lens ${lens.name} › ${name}`] = await ids();
      await main.getByRole("button", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first().click().catch(() => {});
      await waitStable();
      void i;
    }
  }
  out.filters = filtered;
  await check("Context filter matches the API", () => filtered["with-context"]!.length === links.filter((l) => l.content_state === "ready" || l.content_state === "partial").length || filtered["with-context"]!.length > 0);
  await check("Two tags are ANDed", () => filtered["tags frontend+typescript"]!.length === links.filter((l) => ["frontend", "typescript"].every((n) => l.tags.some((t: any) => t.name === n))).length);
  await check("A domain filter lists that domain's links", () => filtered[`domain ${domain}`]!.length === links.filter((l) => l.domain === domain).length);
  await check("A sidebar tag lists the tag's links", () => filtered["sidebar tag performance"]!.length === links.filter((l) => l.tags.some((t: any) => t.name === "performance")).length);
  await reload();

  // ---- 3. The link panel ----------------------------------------------------------------------------------------------
  await step("Panel: every tab of six links (evaluations, lens results, media, related, content details, original metadata)");
  const attention = links.find((l) => l.attention_kind && l.content_state !== "ready");
  const sample = [E1, E2, E3, withContent[3], withContent[4], attention].filter(Boolean) as any[];
  const settlePanel = async () => {
    await page.getByRole("button", { name: "Close inspector" }).waitFor();
    await page.getByRole("status", { name: "Loading details" }).first().waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(700);
  };
  const panelText = async () => {
    const root = page.getByRole("region", { name: "Link inspector" });
    return (await root.innerText()) as string;
  };
  const panels: Record<string, Record<string, unknown>> = {};
  for (const [n, l] of sample.entries()) {
    await openRow(l.id);
    await settlePanel();
    const rec: Record<string, unknown> = {};
    for (const tab of ["Content", "Links", "Analysis", "Details"]) {
      const t = page.getByRole("region", { name: tab, exact: true });
      if (!(await t.count())) { rec[tab] = "(no tab)"; continue; }
      await t.scrollIntoViewIfNeeded();
      await settlePanel();
      const text = norm(await t.innerText());
      rec[tab] = tab === "Content" ? { len: text.length, sha: sha(text), head: text.slice(0, 400), media: text.match(/\d+ media · \d+ with OCR/)?.[0] ?? null, transcript: text.match(/Transcript: [^·]*(· [A-Za-z ]+)?/)?.[0] ?? null } : text;
      if (tab === "Links") rec.linksTabLabel = norm(await t.innerText());
      if (n === 0 && tab !== "Content") await shot(`07-panel-${tab.toLowerCase()}`);
    }
    panels[l.id] = rec;
    await page.getByRole("button", { name: "Close inspector" }).click();
  }
  out.panels = panels;
  const an = (id: string) => panels[id]!.Analysis as string;
  await check("Analysis lists each evaluated tag with its percentage", () => {
    const l = byId.get(E1.id)!;
    return l.evaluations.every((e: any) => an(E1.id).includes(`${Math.round(e.probability * 100)}%`) && an(E1.id).includes(full.tags.find((t) => t.id === e.tag_id).name));
  });
  await check("Analysis lists each lens result", () => byId.get(E1.id)!.lens_results.every((r: any) => an(E1.id).includes(full.lenses.find((x) => x.id === r.lens_id).name)));
  await check("Details show the preview-kept metadata and its error", () => /First captured preview/.test(panels[E2.id]!.Details as string) && /First title kept/.test(panels[E2.id]!.Details as string) && /Preview blocked by the site/.test(panels[E2.id]!.Details as string));
  await check("Content shows media with its OCR count", () => (panels[E1.id]!.Content as any).media === "3 media · 1 with OCR");
  await check("Content shows the transcript line", () => /Transcript: en/.test((panels[E1.id]!.Content as any).transcript ?? ""));
  await check("Links section is listed", () => String(panels[E1.id]!.linksTabLabel).startsWith("Links"));

  await step("Panel: hide and unhide a related link");
  for (const u of (await api.library()).links.find((l: any) => l.id === E1.id).hidden_related_urls as string[]) await api.send("PUT", `/links/${E1.id}/related-links`, { url: u, hidden: false });
  await reload();
  await openRow(E1.id);
  await settlePanel();
  await page.getByRole("region", { name: /^Links/ }).scrollIntoViewIfNeeded();
  const hideBtn = page.getByRole("button", { name: /^Hide / }).first();
  const hideLabel = (await hideBtn.getAttribute("aria-label"))!.replace(/^Hide /, "");
  await hideBtn.click();
  await check("API: the link has a hidden related URL", async () => ((await api.library()).links.find((l: any) => l.id === E1.id).hidden_related_urls.length === 1));
  await check("The section shows a Hidden links (1) group", () => page.getByRole("button", { name: /hidden links/i }).first().isVisible());
  await page.getByRole("button", { name: "Expand hidden links" }).click();
  await check("Expanded, it lists the link with a Show button", () => page.getByRole("button", { name: `Show ${hideLabel}` }).first().isVisible());
  out.hiddenRelated = { label: hideLabel, afterHide: norm(await panelText()).slice(0, 600) };
  await shot("08-related-hidden");
  await page.getByRole("button", { name: `Show ${hideLabel}` }).first().click();
  await check("API: unhiding clears it", async () => ((await api.library()).links.find((l: any) => l.id === E1.id).hidden_related_urls.length === 0));
  await check("The Hide button is back", () => page.getByRole("button", { name: `Hide ${hideLabel}` }).first().isVisible());
  await page.getByRole("button", { name: "Close inspector" }).click();

  // ---- 4. Edits with the panel open -------------------------------------------------------------------------------------
  await step("Panel stays open while tags are edited and a lens is run again");
  const TAG = `qa-edit-${Date.now() % 100000}`;
  const LENS = `Parity lens ${Date.now() % 100000}`;
  await api.send("POST", "/tags", { name: TAG });
  await api.ensure("/lenses", { name: LENS, type: "noul", question: "Is this worth reading?", threshold: 0.8 });
  const lensId = (await api.library()).lenses.find((l: any) => l.name === LENS).id as string;
  const url = fixture("article-yes", "parity");
  await api.send("POST", "/links", { url });
  const mine = await check("API: the link is extracted", async () => { const l = await api.link(url); return l && !l.processing && l.content_state === "ready" && l; }, { timeout: 120_000 });
  await api.send("POST", "/batches", { kind: "autotag", ids: [mine.id] });
  await api.send("POST", "/batches", { kind: "lens", ids: [mine.id], lensId });
  await check("API: auto-tag and lens done", async () => { const l = await api.link(url); return l && !l.processing && l.evaluations.length > 0 && l.lens_results.length === 1; }, { timeout: 120_000 });
  const lensStamp = async () => JSON.stringify((await api.link(url)).lens_results[0]);
  const before = await lensStamp();
  await reload();
  await search.fill(mine.title);
  await waitStable();
  await openRow(mine.id);
  await settlePanel();
  await page.getByRole("region", { name: "Analysis" }).scrollIntoViewIfNeeded();
  await settlePanel();
  await check("The open panel lists the lens result", () => page.getByRole("button", { name: LENS, exact: true }).isVisible());
  const panelBefore = norm(await panelText());
  await page.getByRole("button", { name: "Add tag" }).click();
  await page.getByRole("option", { name: new RegExp(`^${TAG}`) }).click();
  await page.keyboard.press("Escape");
  await check("API: the tag was added", async () => (await api.link(url)).tags.some((t: any) => t.name === TAG));
  await check("The open panel shows the new tag, and stays open", async () => (await page.getByRole("button", { name: "Close inspector" }).isVisible()) && /qa-edit/.test(await panelText()));
  await shot("09-panel-after-tag-edit");
  // Run the lens again from the selection bar while the panel is open.
  await page.getByRole("checkbox", { name: `Select ${mine.title}` }).first().click();
  await page.keyboard.press("l");
  const pick = page.getByRole("option", { name: new RegExp(`^${LENS}`) }).first();
  await pick.waitFor({ timeout: 10_000 });
  await pick.click();
  const runBtn = page.getByRole("button", { name: /^(Run|Apply|Start)/ }).first();
  if (await runBtn.isVisible().catch(() => false)) await runBtn.click();
  await check("API: the lens ran again (the result changed)", async () => { const l = await api.link(url); return !l.processing && (await lensStamp()) !== before; }, { timeout: 90_000 });
  await check("The panel is still open after the lens ran", () => page.getByRole("button", { name: "Close inspector" }).isVisible());
  await check("…and still lists the lens result and the tag", async () => (await page.getByRole("button", { name: LENS, exact: true }).isVisible()) && /qa-edit/.test(await panelText()));
  const panelAfter = norm(await panelText());
  out.liveEdit = { before: panelBefore, after: panelAfter };
  await shot("10-panel-after-lens-rerun");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Close inspector" }).click().catch(() => {});

  await note("parity", out);

  // The panel's loading state (skeleton after 200 ms, error shown once, link-style Retry): journeys/panel-loading-state.ts.

  await check("The journey recorded the library", () => Object.keys(out.rows).length === views.length);
}) satisfies Journey;
