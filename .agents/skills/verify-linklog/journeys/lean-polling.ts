// lean-polling (FAC-600 slice 2): while an auto-tag batch runs, the page polls GET /api/batches?active (a few hundred
// bytes), never the whole library, reads each settled link by id (GET /api/links?ids=), and reads the counts again only
// when a job settled. Rows still go from "In progress…" to their tag, the toast and the sidebar's tag count follow, and a
// read answered with the ETag it was sent gets a 304.
import type { Journey } from "../scripts/journey";

const TAG = "topic";
const COUNT = 5;

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const urls = Array.from({ length: COUNT }, (_, i) => fixture("article-yes", `lp${i}`));

  await step("Seed taggable links and a tag, and wait for extraction");
  await api.send("POST", "/tags", { name: TAG });
  for (const url of urls) await api.send("POST", "/links", { url });
  const links = await check(
    "API: every link extracted, none tagged yet",
    async () => {
      const found = await Promise.all(urls.map((u) => api.link(u)));
      return found.every((l) => l && !l.processing && l.content_state === "ready" && !l.tags.length) && found;
    },
    { timeout: 120_000 },
  );
  // Each link answers after a different delay, so jobs settle one by one across several polls.
  for (const [i, l] of links.entries()) await api.send("PUT", `/links/${l.id}/content`, { markdown: `# ${l.title}\n\nA page Jev tags. jev:yes jev:slow=${1500 + i * 2500}` });
  await page.reload();
  for (const l of links) {
    const box = page.getByRole("checkbox", { name: `Select ${l.title}` }).first();
    await check(`Row "${l.title}" is listed`, () => box.isVisible());
    await box.click();
  }
  await check(`Bar shows ${COUNT} selected`, () => page.getByLabel("Selected link actions").getByRole("button", { name: `${COUNT} selected` }).isVisible());

  await step("Count what the page asks for from the moment auto-tag starts");
  const asked = { library: 0, active: [] as string[], links: [] as string[], counts: 0, jobs: 0 };
  const sizes: number[] = [];
  const revalidated: number[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname === "/api/library") asked.library++;
    else if (u.pathname === "/api/batches" && u.searchParams.has("active")) asked.active.push(u.search);
    else if (u.pathname === "/api/links" && r.method() === "GET") asked.links.push(u.searchParams.get("ids") ?? "");
    else if (u.pathname === "/api/counts") asked.counts++;
    else if (/^\/api\/batches\/[^/]+$/.test(u.pathname) && r.method() === "GET") asked.jobs++;
  });
  page.on("response", async (r) => {
    const u = new URL(r.url());
    if (u.pathname === "/api/batches" && u.searchParams.has("active")) sizes.push((await r.body().catch(() => Buffer.alloc(0))).length);
    if (/^\/api\/(library|counts|batches)/.test(u.pathname) && r.request().headers()["if-none-match"]) revalidated.push(r.status());
  });
  await page.keyboard.press("t");
  const batch = await check(`API: an auto-tag batch of ${COUNT} started`, async () =>
    (await api.library()).batches.find((b) => b.kind === "autotag" && b.total === COUNT));
  await check("UI: rows read In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) > 0);
  await shot("01-running");

  await step("The batch settles and every row shows the tag");
  await check("API: the batch settled with every link tagged", async () => {
    const b = (await api.library()).batches.find((x) => x.id === batch.id);
    const tagged = (await Promise.all(urls.map((u) => api.link(u)))).every((l) => l.tags.some((t: { name: string }) => t.name === TAG));
    return b && b.active === 0 && b.done === COUNT && tagged;
  }, { timeout: 120_000 });
  const chips = (title: string) =>
    page.locator(`[aria-label="Select ${title}"]`).locator("xpath=ancestor::article[1]").locator("span", { hasText: new RegExp(`^${TAG}$`) });
  for (const l of links) await check(`UI: "${l.title}" shows the tag and not In progress…`, async () => (await chips(l.title).count()) > 0, { timeout: 15_000 });
  await check("UI: no row reads In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) === 0);
  await page.waitForTimeout(2500);
  await shot("02-settled");

  await step("What the page asked for");
  const idsAsked = asked.links.flatMap((s) => s.split(","));
  await note("asked", { library: asked.library, active: asked.active.length, links: asked.links, counts: asked.counts, jobs: asked.jobs, activeBytes: sizes, revalidated });
  await check("No poll read the whole library", () => asked.library === 0);
  await check("The page polled the active batches while it ran", () => asked.active.length >= 2);
  await check("Each active-batches answer is under 5 KB", () => sizes.length > 0 && sizes.every((n) => n < 5000));
  await check("Settled links were read by id, in small requests, for the links of the batch only", () =>
    asked.links.length >= 1 && asked.links.every((s) => s.split(",").length <= COUNT) && idsAsked.every((id) => links.some((l) => l.id === id)));
  await check("Every link of the batch was read after its job settled", () => links.every((l) => idsAsked.includes(l.id)));
  await check("The counts were read again for settled jobs and the first write, not once per poll", () => asked.counts <= asked.links.length + 1);

  await step("The sidebar's tag count and the API's counts agree");
  const counts = (await api.get("/counts")) as { tags: Record<string, number> };
  const tagId = (await api.library()).tags.find((t: { name: string }) => t.name === TAG).id as string;
  await check(`API: /counts says ${COUNT} links carry the tag`, () => counts.tags[tagId] === COUNT);
  const nav = page.getByRole("navigation", { name: "Library" });
  await check(`Sidebar: the tag shows ${COUNT}`, async () => {
    const button = nav.getByRole("button", { name: new RegExp(`^${TAG}`) }).first();
    return (await button.isVisible()) && Number((await button.innerText()).replace(/\D+/g, "")) === COUNT;
  });

  await step("A read sent with its ETag answers 304 with no body");
  const counts304 = `${new URL(page.url()).origin}/api/counts`;
  const first = await page.request.get(counts304);
  const etag = first.headers()["etag"];
  await check("The counts answer an ETag and may be revalidated", () => !!etag && /no-cache/.test(first.headers()["cache-control"] ?? "") && !/no-store/.test(first.headers()["cache-control"] ?? ""));
  const again = await page.request.get(counts304, { headers: { "If-None-Match": etag! } });
  await check("The same ETag gets 304 and an empty body", async () => again.status() === 304 && (await again.body()).length === 0);
}) satisfies Journey;
