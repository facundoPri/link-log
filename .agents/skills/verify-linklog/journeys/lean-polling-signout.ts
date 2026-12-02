// lean-polling-signout (FAC-600 slice 2, QA): the reads are cached by the browser (ETag, `private, no-cache`), so a completed
// sign-out must empty that cache (Clear-Site-Data: "cache"). Before: the page's reads (the library without links, the
// list's first page since FAC-599 pages it, and /api/counts) are in the browser's HTTP cache. The sign-out response carries
// Clear-Site-Data. After: none can be read from the cache any more.
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  await step("Load the library twice, so the browser's HTTP cache holds the reads");
  await api.send("POST", "/links", { url: fixture("article", "so1") });
  await check("The library has loaded", () => page.getByRole("button", { name: "Add link" }).first().isVisible());
  const libraryHeaders: Record<string, string>[] = [];
  page.on("response", (r) => {
    const p = new URL(r.url()).pathname;
    if (p === "/api/library" || p === "/api/counts") void r.allHeaders().then((h) => libraryHeaders.push({ path: p, status: String(r.status()), ...h }));
  });
  await page.reload();
  await check("The library has loaded again", () => page.getByRole("button", { name: "Add link" }).first().isVisible());
  const cached = () => page.evaluate(async () => {
    const out: Record<string, string> = {};
    for (const path of ["/api/library?links=0", "/api/links?limit=50", "/api/counts"]) {
      out[path] = await fetch(path, { cache: "only-if-cached", mode: "same-origin" }).then((r) => String(r.status), () => "not in cache");
    }
    return out;
  });
  const before = await cached();
  await note("cache-before", before);
  await check("Before: the library, the list's first page and /api/counts are readable from the browser cache", () => Object.values(before).every((s) => s === "200"));
  const first = libraryHeaders.find((h) => h.path === "/api/library")!;
  await check("The library read says private, no-cache and sends an ETag", () => /private, no-cache/.test(first["cache-control"] ?? "") && !!first["etag"]);

  await step("Sign out from the account menu");
  await page.getByRole("button", { name: /demo-a@linklog\.test/ }).first().click();
  await shot("01-account-menu");
  const signOut = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/sign-out");
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  const res = await signOut;
  const headers = await res.allHeaders();
  await note("sign-out-response", { url: res.url(), status: res.status(), headers });
  await check("The sign-out response is 200", () => res.status() === 200);
  await check('The sign-out response carries Clear-Site-Data: "cache"', () => headers["clear-site-data"] === '"cache"');
  await check("The page returns to the sign-in screen", () => page.getByRole("button", { name: /sign in|continue|send/i }).first().isVisible(), { timeout: 15_000 });
  await shot("02-signed-out");

  await step("Nothing of the library is left in the browser cache");
  const after = await cached();
  await note("cache-after", after);
  await check("After: the library is not in the browser cache", () => after["/api/library?links=0"] === "not in cache");
  await check("After: the list's first page is not in the browser cache", () => after["/api/links?limit=50"] === "not in cache");
  await check("After: /api/counts is not in the browser cache", () => after["/api/counts"] === "not in cache");
  const anon = await page.evaluate(() => fetch("/api/library").then((r) => r.status));
  await check("After: a fresh read of /api/library is 401", () => anon === 401);
  await note("library-headers", libraryHeaders);
}) satisfies Journey;
