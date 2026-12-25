// protective-headers (FAC-178): the built app, served by the Worker with its real response headers, works under them.
// The dev UI server sends none, so the journey takes every page and asset from the Worker and leaves /api on the UI's
// origin, where the session is. Saves a link, reads it, plays a video, opens Settings and signs out, and no part of
// the app is refused by the Content-Security-Policy. Third parties are answered here: nothing leaves the machine.
// Needs a fresh instance: its YouTube link has one address, so a second run would find it already saved.
import type { Journey } from "../scripts/journey";
import { openSection } from "../scripts/helpers";

const PIXEL = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="teal"/></svg>';

export default (async ({ page, api, ui, worker, fixture, step, check, shot, note, d1 }) => {
  const thirdParty: Record<string, number> = {};
  await page.route(/^https?:\/\//, async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === ui) return url.pathname.startsWith("/api/") ? route.continue() : route.fulfill({ response: await route.fetch({ url: worker + url.pathname + url.search }) });
    thirdParty[url.hostname] = (thirdParty[url.hostname] ?? 0) + 1;
    if (url.hostname === "fonts.googleapis.com") return route.fulfill({ contentType: "text/css", body: '@font-face{font-family:Inter;src:url("https://fonts.gstatic.com/s/inter/qa.woff2") format("woff2")}' });
    if (url.hostname === "www.youtube-nocookie.com") return route.fulfill({ contentType: "text/html", body: "<p>Player stand-in</p>" });
    if (url.hostname === "api.github.com") return route.fulfill({ json: {}, headers: { "access-control-allow-origin": "*" } });
    if (route.request().resourceType() === "image") return route.fulfill({ contentType: "image/svg+xml", body: PIXEL });
    return route.abort();
  });
  await page.addInitScript(() => {
    const seen: string[] = ((window as any).__refused = []);
    document.addEventListener("securitypolicyviolation", (e) => seen.push(`${e.effectiveDirective} ${e.blockedURI.slice(0, 60)}`));
  });
  const refused = () => page.evaluate(() => (window as any).__refused as string[]);
  const all: string[] = [];
  /** Before a page goes away: what its policy refused. */
  const collect = async () => void all.push(...(await refused()));

  await step("Every page and asset comes with the headers, and so does the API");
  await page.goto(ui);
  const asset = (await page.locator('script[type="module"]').first().getAttribute("src"))!;
  const seen: Record<string, Record<string, string | null>> = {};
  for (const path of ["/", "/settings", "/privacy", new URL(asset, ui).pathname, "/api/library"]) {
    const h = (await fetch(worker + path)).headers;
    seen[path] = Object.fromEntries(["content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy", "permissions-policy", "strict-transport-security", "content-type"].map((name) => [name, h.get(name)]));
  }
  await note("headers", seen);
  await check("They are all there, and none is remembered by the browser for the domain", () => Object.values(seen).every((h) => h["content-security-policy"] && h["x-content-type-options"] === "nosniff" && h["x-frame-options"] === "DENY" && h["referrer-policy"] === "strict-origin-when-cross-origin" && !h["strict-transport-security"]));

  await step("Save a link from the palette and read it");
  const save = async (url: string) => {
    await page.getByRole("button", { name: "Add link" }).first().click();
    await page.getByRole("dialog", { name: "Commands" }).getByRole("combobox").fill(url);
    await page.keyboard.press("Enter");
    await page.getByRole("option", { name: /^Save 1 link/ }).waitFor();
    await page.keyboard.press("Enter");
    return check(`API: ${new URL(url).hostname} settled`, async () => { const l = await api.link(url); return l && !l.processing && l; }, { timeout: 60_000 });
  };
  const article = await save(fixture("article", "csp"));
  // The fixture page has no image or favicon; another site's stand in for them.
  d1("UPDATE links SET image=?, favicon=? WHERE id=?", "https://images.example.test/cover.svg", "https://images.example.test/icon.svg", article.id);
  const video = await save("https://www.youtube.com/watch?v=QAwithTrans");
  await collect();
  await page.reload();
  await page.getByText(article.title, { exact: true }).first().click();
  await check("The link's text is shown", () => page.getByText(/deterministic QA article/).first().isVisible());
  await check("An image from another site loads", () => page.evaluate(() => [...document.images].some((i) => i.src.includes("images.example.test") && i.naturalWidth > 0)));
  await shot("01-article");

  await step("The YouTube player loads in the link panel, with the page's origin as its referrer");
  await page.getByText(video.title, { exact: true }).first().click();
  const player = page.locator('iframe[src^="https://www.youtube-nocookie.com/embed/"]');
  const panel = page.getByRole("complementary").filter({ has: page.getByRole("button", { name: "Close inspector" }) });
  if (!(await player.count())) await panel.getByRole("button", { name: video.title }).first().click();
  await check("The player's frame loaded", () => player.contentFrame().getByText("Player stand-in").isVisible());
  await check("It got the origin", async () => (await player.contentFrame().locator("html").evaluate(() => document.referrer)) === `${ui}/`);
  await shot("02-video");

  await step("Fonts, GitHub's release check and the clipboard are allowed");
  await check("The font's stylesheet and file were asked for", () => thirdParty["fonts.googleapis.com"]! > 0 && thirdParty["fonts.gstatic.com"]! > 0);
  await check("GitHub's API answers the page", () => page.evaluate(() => fetch("https://api.github.com/repos/facundoPri/link-log/releases/tags/qa").then((r) => r.ok)));
  await check("The clipboard works", () => page.evaluate(() => navigator.clipboard.writeText("qa").then(() => navigator.clipboard.readText()).then((t) => t === "qa")));

  await step("Settings, by its own address");
  await collect();
  await page.goto(`${ui}/settings`);
  await openSection(page, "API keys");
  await check("API keys is shown", () => page.getByRole("region", { name: "API keys", exact: true }).isVisible());
  await shot("03-settings");

  await step("The privacy policy keeps its style");
  await collect();
  await page.goto(`${ui}/privacy`);
  await check("Its own style applies", () => page.evaluate(() => getComputedStyle(document.querySelector("main")!).maxWidth !== "none"));
  await collect();

  await step("Nothing the app uses was refused, and the policy is on");
  await check("No part of the app was refused", () => all.length === 0 || Promise.reject(new Error(all.join("; "))));
  await page.goto(ui);
  await page.evaluate(() => { const s = document.createElement("script"); s.textContent = "window.__inline = true"; document.head.append(s); });
  await check("A script written into the page does not run", async () => !(await page.evaluate(() => (window as any).__inline)) && (await refused()).some((r) => r.startsWith("script-src")));

  await step("Sign out");
  await page.locator("[data-account]").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await check("The sign-in form is shown", () => page.getByLabel("Password").isVisible());
  await shot("04-signed-out");
  await note("third-parties", thirdParty);
}) satisfies Journey;
