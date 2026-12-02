// compact-rows-tooltips (FAC-600 slice 3 QA): the tooltips a row shows (tag confidence, "Added manually", lens verdict
// probabilities) and the score lenses' filters (Min level, Score sort) read the same on `main` and on the PR head.
// Run it on both, on the same perf seed (`V up`, `bun scripts/seed-perf-library.ts`), and diff `tooltips.json`.
// Companion of compact-rows-parity.ts.
import type { Locator } from "playwright-core";
import type { Journey } from "../scripts/journey";

const norm = (s: string) => s.replace(/\s+/g, " ").replace(/\b(just now|\d+ (second|minute|hour|day|week|month|year)s? ago)\b/g, "<t>").trim();

export default (async ({ page, api, step, check, shot, note }) => {
  const out: Record<string, any> = {};
  const lib = (await api.library()) as { links: any[]; lenses: any[] };
  const links = lib.links;
  const lenses = lib.lenses.filter((l: any) => l.scope === "library");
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
  const ids = () => rowsLoc.evaluateAll((els) => els.map((e) => e.getAttribute("data-pick-id")!));
  const view = async (name: RegExp) => {
    await page.locator("aside").first().getByRole("button", { name }).first().click();
    return waitStable();
  };
  await page.waitForSelector("[data-pick-id]");
  await waitStable();

  // Every row of the current list, in order: the list draws only the rows near the viewport and reads 50 a page
  // (FAC-599), so scroll it from the top to the end, letting each page arrive, and collect the rows drawn on the way.
  const listedIds = () =>
    page.evaluate(async () => {
      const list = document.querySelector<HTMLElement>("main [role=list]")!;
      const scroller = list.parentElement!;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const seen: string[] = [];
      const grab = () => {
        for (const el of list.querySelectorAll<HTMLElement>("[data-pick-id]")) if (!seen.includes(el.dataset.pickId!)) seen.push(el.dataset.pickId!);
      };
      scroller.scrollTop = 0;
      await sleep(100);
      for (let i = 0; i < 5000; i++) {
        grab();
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
          const height = scroller.scrollHeight;
          for (let w = 0; w < 50 && scroller.scrollHeight === height; w++) await sleep(100);
          if (scroller.scrollHeight === height) break;
        }
        scroller.scrollTop += scroller.clientHeight * 0.6;
        await sleep(40);
      }
      grab();
      scroller.scrollTop = 0;
      return seen;
    });
  // The list draws only the rows near the viewport and reads 50 a page (FAC-599): scroll from the top until the row is
  // drawn, letting a page arrive at the end of the loaded rows, then bring it on screen.
  const drawRow = async (id: string) => {
    await page.evaluate(async (id) => {
      const list = document.querySelector<HTMLElement>("main [role=list]")!;
      const scroller = list.parentElement!;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      scroller.scrollTop = 0;
      for (let i = 0; i < 2000 && !list.querySelector(`[data-pick-id="${id}"]`); i++) {
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
          const height = scroller.scrollHeight;
          for (let w = 0; w < 50 && scroller.scrollHeight === height; w++) await sleep(100);
          if (scroller.scrollHeight === height) break;
        }
        scroller.scrollTop += scroller.clientHeight * 0.6;
        await sleep(60);
      }
      list.querySelector(`[data-pick-id="${id}"]`)?.scrollIntoView({ block: "center" });
      await sleep(150);
    }, id);
    const row = page.locator(`[data-pick-id="${id}"]`);
    if (!(await row.count())) throw new Error(`row ${id} is not in this view`);
    return row;
  };
  // Radix marks an open tooltip's trigger with aria-describedby, which names the tooltip: read that one, never "the first".
  const tooltipOf = async (t: Locator) => {
    if (!(await t.hover({ timeout: 2500 }).then(() => true, () => false))) return "(not hoverable)";
    let id: string | null = null;
    for (let i = 0; i < 8 && !id; i++) {
      id = await t.getAttribute("aria-describedby");
      if (!id) await page.waitForTimeout(100);
    }
    const text = id ? await page.locator(`[id="${id}"]`).first().innerText().catch(() => "") : "(no tooltip)";
    await page.mouse.move(0, 0);
    for (let i = 0; i < 20 && (await t.getAttribute("aria-describedby")); i++) await page.waitForTimeout(100);
    return norm(text);
  };
  const tipsOf = async (id: string) => {
    const row = await drawRow(id);
    const triggers = row.locator("[data-slot=tooltip-trigger]");
    const found: [string, string][] = [];
    for (let i = 0; i < (await triggers.count()); i++) {
      const t = triggers.nth(i);
      const label = norm(await t.innerText().catch(() => "")) || (await t.getAttribute("aria-label")) || `#${i}`;
      found.push([label, await tooltipOf(t)]);
    }
    return found;
  };

  await step("Tooltips of 12 auto-tagged rows and of 4 rows in each lens view");
  const tips: Record<string, [string, string][]> = {};
  await view(/^All links/);
  const autoRows = links.filter((l) => l.tags.some((t: any) => t.origin === "auto") && l.tags.some((t: any) => t.origin !== "auto")).slice(0, 4)
    .concat(links.filter((l) => l.tags.some((t: any) => t.origin === "auto")).slice(0, 4));
  for (const l of autoRows) tips[`all:${l.id}`] = await tipsOf(l.id);
  for (const lens of lenses) {
    await view(new RegExp(`^${lens.name}`));
    for (const l of links.filter((x) => x.lens_results.some((r: any) => r.lens_id === lens.id)).slice(0, 3)) tips[`${lens.name}:${l.id}`] = await tipsOf(l.id);
  }
  out.tooltips = tips;
  await note("tooltips", out);
  const all = Object.entries(tips);
  await check("An auto tag chip explains its confidence as the API holds it", () => {
    const l = autoRows.find((x) => x.evaluations.length)!;
    const auto = l.tags.find((t: any) => t.origin === "auto" && l.evaluations.some((e: any) => e.tag_id === t.id));
    const e = l.evaluations.find((x: any) => x.tag_id === auto.id);
    return tips[`all:${l.id}`]!.some(([label, tip]) => label === auto.name && tip === `Auto-tagged · ${Math.round(e.probability * 100)}% confidence`);
  });
  await check("A manual tag chip says it was added manually", () => all.some(([k, v]) => k.startsWith("all:") && v.some(([, t]) => t === "Added manually")));
  await check("Lens verdicts list probabilities in their tooltip", () => all.filter(([k]) => !k.startsWith("all:")).some(([, v]) => v.some(([, t]) => /\d+%/.test(t))));

  // A capture of the confidence tooltip and of a lens verdict's tooltip.
  await view(/^All links/);
  {
    const l = autoRows[autoRows.length - 1]!;
    const row = await drawRow(l.id);
    const chip = row.locator("span[role=button][data-slot=tooltip-trigger]", { hasText: l.tags.find((t: any) => t.origin === "auto").name }).first();
    await chip.hover();
    await page.locator("[role=tooltip]").first().waitFor();
    await shot("tag-confidence-tooltip");
    await page.mouse.move(0, 0);
  }
  await view(/^Content type/);
  {
    const first = (await ids())[0]!;
    const verdict = page.locator(`[data-pick-id="${first}"] [data-slot=tooltip-trigger]`).last();
    await verdict.hover();
    await page.locator("[role=tooltip]").first().waitFor();
    await shot("lens-verdict-tooltip");
    await page.mouse.move(0, 0);
  }

  await step("Score lenses: Min level filter and Score sort");
  const scored: Record<string, string[]> = {};
  for (const lens of lenses.filter((l: any) => l.type === "score")) {
    await view(new RegExp(`^${lens.name}`));
    scored[`${lens.name} › any`] = await listedIds();
    for (const level of lens.levels as { label: string }[]) {
      await page.getByRole("button", { name: /^Min level:/ }).click();
      await page.getByRole("menuitem", { name: `Min level: ≥ ${level.label}` }).click();
      await waitStable();
      scored[`${lens.name} › ≥ ${level.label}`] = await listedIds();
    }
    await page.getByRole("button", { name: /^Min level:/ }).click();
    await page.getByRole("menuitem", { name: "Min level: Any" }).click();
    await page.getByRole("button", { name: /^(Newest|Score)$/ }).click();
    await page.getByRole("menuitem", { name: "Score" }).click();
    await waitStable();
    scored[`${lens.name} › sorted by score`] = await listedIds();
    await page.getByRole("button", { name: /^(Newest|Score)$/ }).click();
    await page.getByRole("menuitem", { name: "Newest" }).click();
    await waitStable();
  }
  out.scoreFilters = scored;
  await check("Min level keeps the links whose score reaches it, as the API data says", () =>
    lenses.filter((l: any) => l.type === "score").every((lens: any) =>
      (lens.levels as { label: string }[]).every((level, i) => {
        const expected = new Set(links.filter((x) => x.lens_results.some((r: any) => r.lens_id === lens.id && r.answer.type === "score" && r.answer.score >= i)).map((x) => x.id));
        const listed = scored[`${lens.name} › ≥ ${level.label}`]!;
        return listed.length === expected.size && listed.every((id) => expected.has(id));
      }),
    ));
  await note("tooltips", out);
}) satisfies Journey;
