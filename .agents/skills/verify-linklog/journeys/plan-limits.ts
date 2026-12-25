// plan-limits (FAC-176): a Free account reaches each limit through the real screens. A paste that does not fit saves
// nothing and says how many fit; Auto-tag on a selection that does not fit starts nothing; a cancelled one gives its unit
// back; the last toast leads to Usage by keyboard. Demo B is untouched, and a paid plan changes the limits at once.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance: it fills Demo A's month.
import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";

type Limit = { meter: string; used: number; max: number };

export default (async (ctx) => {
  const { page, api, apiAs, d1, fixture, step, check, shot, aria, note } = ctx;
  const plan = async (who = api) => {
    const { plan } = await who.get("/usage/summary");
    if (!plan) throw new Error("Plan limits are off: start the instance with --var PLAN_LIMITS=1");
    return { ...plan, used: Object.fromEntries(plan.limits.map((l: Limit) => [l.meter, l.used])) } as { id: string; resetsAt: string; limits: Limit[]; used: Record<string, number> };
  };
  const user = d1('SELECT id FROM "user" WHERE email=?', "demo-a@linklog.test")[0]!.id as string;
  const month = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
  /** Fills this month's limit up to `n` with finished jobs of links deleted since: the product has no quick path to 98 of them. */
  const fill = async (meter: string, kind: string, n: number) => {
    const missing = n - (await plan()).used[meter]!;
    const batch = `fill-${meter}-${Date.now()}`, now = new Date().toISOString();
    d1("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,?,'{}',?)", batch, user, kind, now);
    for (let i = 0; i < missing; i++) d1("INSERT INTO jobs(id,batch_id,status,step,created_at,completed_at,quota_key) VALUES(?,?,'done','Done',?,?,?)", `${batch}-${i}`, batch, now, now, `${user}:${meter}:${month}`);
  };
  const toast = (text: RegExp) => page.locator("[data-sonner-toast]").filter({ hasText: text });
  const paste = async (urls: string[]) => {
    await page.getByRole("button", { name: "Add link" }).first().click();
    const palette = page.getByRole("dialog", { name: "Commands" });
    await palette.getByRole("combobox").fill(urls.join(" "));
    await page.keyboard.press("Enter");
    await palette.getByRole("option", { name: /^Save \d+ links? to Library/ }).waitFor();
    await page.keyboard.press("Enter");
  };

  await step("Three links with content, one tag, and a month with room for two more links and two auto-tags");
  const urls = ["one", "two", "three"].map((p) => fixture("article", p));
  await api.send("POST", "/import", { urls });
  await api.ensure("/tags", { name: "reading" });
  const links = await check("API: the three links have content", async () => {
    const found = await Promise.all(urls.map((u) => api.link(u)));
    return found.every((l) => l && !l.processing && l.content_key) && found;
  }, { timeout: 60_000 });
  await fill("links", "extract", 98);
  await fill("autotags", "autotag", 98);
  await page.reload();

  await step("Save three links with room for two: nothing is saved, and the message says how many fit");
  const more = ["four", "five", "six"].map((p) => fixture("article", p));
  await paste(more);
  await check("The toast says it", () => toast(/Not enough room on your plan.*These links were not saved\. Your plan has room for 2 more until/s).isVisible());
  await settle(page);
  await shot("01-save-refused");
  await check("API: none of the three was saved", async () => (await Promise.all(more.map((u) => api.link(u)))).every((l) => !l));
  await check("The links that were being saved leave the list", async () => (await page.getByText(more[0]!).count()) === 0);

  await step("Save two: they fit, and the month is full. The same links again are Duplicates, not refused");
  await paste(more.slice(0, 2));
  await check("API: 100 of 100 new links", async () => (await plan()).used.links === 100);
  await paste(more.slice(0, 1));
  await check("The duplicate moves to the top", () => toast(/moved to the top/).first().isVisible());
  await check("API: still 100", async () => (await plan()).used.links === 100);

  await step("Auto-tag three selected links with room for two: no job starts");
  const jobs = () => d1("SELECT count(*) n FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE b.kind='autotag' AND j.link_id IS NOT NULL")[0]!.n;
  const rowBox = (title: string) => page.getByRole("checkbox", { name: `Select ${title}` }).first();
  for (const l of links) await rowBox(l.title).click();
  const autotag = page.getByLabel("Selected link actions").getByRole("button", { name: /^Auto-tag/ });
  await autotag.click();
  await check("The toast says how many it needs and how many are left", () => toast(/This needs 3 auto-tags and your plan has 2 left until .*Nothing was started/s).isVisible());
  await settle(page);
  await shot("02-autotag-refused");
  await check("D1: no auto-tag job", () => jobs() === 0);

  await step("Two of them fit; one more is refused, and the toast's See usage opens Usage with the keyboard");
  await rowBox(links[2].title).click();
  await autotag.click();
  await check("API: 100 of 100 auto-tags, both done", async () => (await plan()).used.autotags === 100 && (await api.library()).batches.some((b) => b.kind === "autotag" && b.done === 2), { timeout: 30_000 });
  await check("The selection is cleared", async () => (await page.getByLabel("Selected link actions").count()) === 0 || !(await autotag.isVisible()));
  await rowBox(links[2].title).click();
  await page.keyboard.press("t");
  const full = toast(/Monthly auto-tag limit reached.*You have used this month's 100 auto-tags/s);
  await check("The toast says the month is used up", () => full.isVisible());
  await full.getByRole("button", { name: "See usage" }).focus();
  await page.keyboard.press("Enter");
  const usage = page.getByRole("region", { name: "Usage" });
  await check("Usage opens on the plan", () => usage.getByRole("heading", { name: "Your plan: Free" }).isVisible());
  const text = await check("Usage shows each limit", async () => {
    const t = (await usage.innerText()).replace(/\s+/g, " ");
    return ["100 of 100", "0 of 200", "5 of 1,000", "1 of 10", "Monthly limits start over on"].every((part) => t.includes(part)) && t;
  });
  await check("Usage has no price, cost or token", () => !/\$|USD|token|cost|upgrade/i.test(text));
  await note("03-usage-text", text);
  await aria("03-usage");
  await widthSweep(ctx, "03-usage");
  await page.keyboard.press("Escape");
  await check("Escape goes back to the library", () => page.url().endsWith("/"));
  await check("Nothing about the plan shows outside Settings", async () => !/your plan|of 100/i.test(await page.locator("body").innerText()));

  await step("On a phone the refusal is readable and inside the screen");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await paste([fixture("article", "phone")]);
  const phone = toast(/Monthly link limit reached.*This link was not saved\. Your plan has room again after/s);
  await check("The toast says the month is used up", () => phone.isVisible());
  await settle(page);
  await shot("04-phone-refused");
  await check("It fits the screen", async () => { const b = await phone.boundingBox(); return !!b && b.x >= 0 && b.x + b.width <= 390; });
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("Over the limit, reading and deleting work; deleting gives back room in the library only");
  await check("API: a link's content reads", async () => (await api.get(`/links/${links[0].id}/content`)).markdown.length > 0);
  await api.send("DELETE", `/links/${links[0].id}`);
  await check("API: 4 links in the library, still 100 this month", async () => { const { used } = await plan(); return used.saved === 4 && used.links === 100; });

  await step("An eleventh tag is refused inside its dialog, which leads to Usage");
  for (let i = 2; i <= 10; i++) await api.ensure("/tags", { name: `tag ${i}` });
  await page.reload();
  await page.getByRole("button", { name: "New tag" }).first().click();
  const newTag = page.getByRole("dialog", { name: "New tag" });
  await newTag.getByLabel("Name").fill("one too many");
  await page.keyboard.press("Enter");
  if (await newTag.getByText(/up to 10 tags/).count() === 0) await newTag.getByRole("button", { name: /^Create/ }).click();
  await check("The dialog says the plan keeps up to 10 tags", () => newTag.getByText(/Your plan keeps up to 10 tags and this would make 11/).isVisible());
  await settle(page);
  await shot("05-tag-refused");
  await newTag.getByRole("button", { name: "See usage" }).click();
  await check("Usage opens and the dialog closes", async () => (await usage.getByRole("heading", { name: "Your plan: Free" }).isVisible()) && (await newTag.count()) === 0);
  await page.keyboard.press("Escape");

  await step("Demo B has used nothing. With Plus, Demo A goes on at once");
  await check("API: Demo B is on Free with nothing used", async () => { const b = await plan(apiAs(1)); return b.id === "free" && b.limits.every((l) => l.used === 0); });
  d1("INSERT INTO user_plans(user_id,plan,started_at) VALUES(?,'plus',?)", user, Date.now() - 1000);
  await page.reload();
  await paste([fixture("article", "plus")]);
  await check("API: 1 of 1,000 new links on Plus", async () => { const p = await plan(); return p.id === "plus" && p.used.links === 1 && p.limits.find((l) => l.meter === "links")!.max === 1000; });
  await page.goto(`${ctx.ui}/settings/usage`);
  await check("Usage says Plus", () => usage.getByRole("heading", { name: "Your plan: Plus" }).isVisible());
  await settle(page);
  await shot("06-usage-plus");
}) satisfies Journey;
