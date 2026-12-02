// compact-rows (FAC-600 slice 3): the list carries compact rows and the link panel loads its own details.
// A request with `x-linklog-rows: compact` (the web app's) gets rows without evaluations, media, hidden URLs, content
// details or original metadata, with each tag as [id, origin, p]; the panel reads those from
// GET /api/links/:id/details (a short loading state, then the same details), keeps them per link, and reads them
// again when a write names the link. Rows still show the same tags, confidences and lens verdicts.
import type { Journey } from "../scripts/journey";

// Names unique to this run: other journeys count a tag called "topic" and a lens in the library.
const RUN = Date.now() % 100000;
const TAG = `qa-compact-${RUN}`;
const LENS = `Worth reading ${RUN}`;
const DETAIL_KEYS = ["evaluations", "media", "hidden_related_urls", "content_details", "original_metadata", "metadata_error", "content_updated_at", "metadata_started_at"];

export default (async ({ page, api, fixture, step, check, shot, aria, note }) => {
  const urls = [fixture("article-yes", "cr0"), fixture("article-yes", "cr1"), fixture("article", "cr2")];

  await step("Seed a tag, a lens and three links, auto-tag and run the lens on them");
  await api.send("POST", "/tags", { name: TAG });
  await api.ensure("/lenses", { name: LENS, type: "noul", question: "Is this worth reading?", threshold: 0.8 });
  const lensId = (await api.library()).lenses.find((l: { name: string }) => l.name === LENS).id as string;
  for (const url of urls) await api.send("POST", "/links", { url });
  const links = await check("API: every link extracted", async () => {
    const found = await Promise.all(urls.map((u) => api.link(u)));
    return found.every((l) => l && !l.processing && l.content_state === "ready") && found;
  }, { timeout: 120_000 });
  const ids = links.map((l) => l.id);
  await api.send("POST", "/batches", { kind: "autotag", ids });
  await check("API: auto-tag settled", async () => {
    const found = await Promise.all(urls.map((u) => api.link(u)));
    return found.every((l) => !l.processing && l.evaluations.length > 0);
  }, { timeout: 120_000 });
  await api.send("POST", "/batches", { kind: "lens", ids, lensId });
  await check("API: the lens ran on every link", async () => (await Promise.all(urls.map((u) => api.link(u)))).every((l) => !l.processing && l.lens_results.length === 1), { timeout: 120_000 });
  const tagged = (await api.link(urls[0]!))!;
  await note("tagged-link", { tags: tagged.tags, evaluations: tagged.evaluations.length, lens_results: tagged.lens_results.length });
  await page.reload();
  await check("Rows are listed", () => page.getByText(tagged.title, { exact: true }).first().isVisible());

  await step("The library the page downloads carries compact rows");
  const read = (compact: boolean) =>
    page.evaluate(async (compact) => {
      const res = await fetch("/api/library?probe=" + Math.random(), { headers: compact ? { "x-linklog-rows": "compact" } : {}, cache: "no-store" });
      const text = await res.text();
      return { bytes: text.length, library: JSON.parse(text) as { links: Record<string, unknown>[]; tags: { id: string }[] } };
    }, compact);
  const compact = await read(true);
  const full = await read(false);
  await note("sizes", { compact: compact.bytes, full: full.bytes });
  const row = compact.library.links.find((l) => l.id === tagged.id)!;
  await check("No row carries detail data", () => DETAIL_KEYS.every((k) => !(k in row)));
  await check("A tag is [id, origin, p] with the confidence of its evaluation", () => {
    const tag = (row.tags as [string, string, number | null][])[0]!;
    const evaluation = tagged.evaluations.find((e: { tag_id: string }) => e.tag_id === tag[0]);
    return Array.isArray(tag) && tag[1] === "auto" && evaluation && tag[2] === evaluation.probability;
  });
  await check("A lens result is the lens and its answer only", () => {
    const r = (row.lens_results as Record<string, unknown>[])[0]!;
    return Object.keys(r).sort().join() === "answer,lens_id";
  });
  await check("The compact library is smaller than the full one", () => compact.bytes < full.bytes);

  await step("Rows show the same tag, its confidence and the lens verdict");
  const article = (title: string) => page.locator("[data-pick-id]", { hasText: title }).first();
  const chip = article(tagged.title).getByRole("button", { name: TAG, exact: true });
  await check("Row shows the tag", () => chip.isVisible());
  await chip.hover();
  const confidence = Math.round(tagged.evaluations.find((e: { tag_id: string }) => e.tag_id === (row.tags as string[][])[0]![0]).probability * 100);
  await check(`Hovering the chip says ${confidence}% confidence`, () => page.getByText(`Auto-tagged · ${confidence}% confidence`).first().isVisible());
  await page.locator("aside").first().getByRole("button", { name: new RegExp(`^${LENS}`) }).first().click();
  await check("The lens view shows a verdict on the row", async () => /Yes|Unsure|No/.test(await article(tagged.title).innerText()));
  await shot("01-lens-view");

  await step("Opening a link shows the panel at once and its details after a short loading state");
  let detailRequests = 0;
  let slow = true;
  await page.route("**/api/links/*/details", async (route) => {
    detailRequests++;
    if (slow) await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await article(tagged.title).click();
  await check("The panel opens with the link's title", () => page.getByRole("button", { name: "Close inspector" }).isVisible());
  await page.getByRole("tab", { name: "Analysis" }).click();
  await check("A loading state stands where the details go", () => page.getByRole("status", { name: "Loading details" }).first().isVisible());
  await check("It does not claim there is nothing yet", async () => (await page.getByText("No lenses applied yet.").count()) === 0 && (await page.getByText("Not auto-tagged yet.").count()) === 0);
  await shot("02-loading");
  await check("Then the lens result and the tag evaluations show", async () => (await page.getByRole("button", { name: LENS, exact: true }).isVisible()) && (await page.getByText(`${confidence}%`).first().isVisible()), { timeout: 10_000 });
  await check("The loading state is gone", async () => (await page.getByRole("status", { name: "Loading details" }).count()) === 0);
  await shot("03-details");
  await aria("04-analysis");
  await check("One details request was made", () => detailRequests === 1);

  await step("The same link opens again with no loading state, then revalidates");
  await page.getByRole("button", { name: "Close inspector" }).click();
  await article(links[1]!.title).click();
  await page.getByRole("tab", { name: "Analysis" }).click();
  await check("The other link loads its own details", () => page.getByRole("status", { name: "Loading details" }).first().isVisible());
  await check("…and shows them", () => page.getByRole("button", { name: LENS, exact: true }).isVisible(), { timeout: 10_000 });
  await page.getByRole("button", { name: "Close inspector" }).click();
  await article(tagged.title).click();
  await page.getByRole("tab", { name: "Analysis" }).click();
  await check("The first link's details are already there", () => page.getByRole("button", { name: LENS, exact: true }).isVisible());
  await check("No loading state this time", async () => (await page.getByRole("status", { name: "Loading details" }).count()) === 0);
  slow = false;

  await step("Removing a lens result patches the link: the panel and the row follow");
  await page.getByRole("button", { name: `Remove ${LENS} result` }).click({ force: true });
  await check("The panel no longer lists the result", async () => (await page.getByText("No lenses applied yet.").isVisible()), { timeout: 10_000 });
  await check("API: the details no longer hold it", async () => (await api.get(`/links/${tagged.id}/details`)).lens_results.length === 0);
  await check("The lens view no longer lists the link, which has no result", async () => (await page.locator("[data-pick-id]", { hasText: tagged.title }).count()) === 0);
  await check("The other links keep their verdict", async () => (await page.locator("[data-pick-id]", { hasText: links[1]!.title }).count()) === 1);
  await shot("05-removed");

  await step("Search, tag filter and selection still work on compact rows");
  await page.getByRole("button", { name: "Close inspector" }).click();
  await page.getByRole("navigation", { name: "Library" }).getByRole("button", { name: /^All links/ }).click();
  const search = page.getByPlaceholder(/Search/);
  await search.fill(TAG);
  await check("Searching for the tag's name lists the tagged links", async () => (await page.locator("[data-pick-id]").count()) >= 2);
  await search.fill("");
  await page.getByRole("checkbox", { name: `Select ${tagged.title}` }).first().click();
  await check("Selecting a row shows the bar", () => page.getByLabel("Selected link actions").getByRole("button", { name: "1 selected" }).isVisible());
  await shot("06-selected");
}) satisfies Journey;
