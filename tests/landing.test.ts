// The landing page as visitors and crawlers receive it: the real Astro build, read as HTML.
// Layout, keyboard and motion need a browser and live in apps/landing/checks/browser.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SITE = "https://landing.example";
const STORE = "https://chromewebstore.google.com/detail/dphcomddfjbbdbhddjloojgpccephpfo";

let out = "";
let home = "";

type Found = { attrs: Record<string, string>; text: string };

/** Elements matching a CSS selector, with their attributes and collapsed text. */
function find(html: string, selector: string): Found[] {
  const found: Found[] = [];
  const rewriter = new HTMLRewriter().on(selector, {
    element: (el) => void found.push({ attrs: Object.fromEntries(el.attributes as unknown as Iterable<[string, string]>), text: "" }),
    text: (t) => void (found.at(-1)!.text += t.text),
  });
  // Bun transforms strings synchronously; the Workers types only know responses.
  (rewriter as unknown as { transform(html: string): string }).transform(html);
  return found.map((f) => ({ ...f, text: f.text.replace(/\s+/g, " ").trim() }));
}
const hrefs = (html: string, selector: string) => find(html, selector).map((a) => a.attrs.href);

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), "linklog-landing-"));
  const build = Bun.spawn(["bun", "run", "build", "--outDir", out], {
    cwd: "apps/landing",
    env: { ...process.env, LANDING_SITE: SITE, PUBLIC_APP_URL: undefined },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, log, err] = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()]);
  if (code !== 0) throw new Error(`astro build exited ${code}\n${log}\n${err}`);
  home = await Bun.file(join(out, "index.html")).text();
}, 60_000);

afterAll(() => rmSync(out, { recursive: true, force: true }));

test("the section about open tabs links the Chrome Web Store item it needs", () => {
  expect(hrefs(home, "#browser a[href]")).toContain(STORE);
});

test("the first screen offers the app, then the extension", () => {
  expect(hrefs(home, "main > section:first-of-type a[href]").slice(0, 2)).toEqual(["https://linklog.facundopri.com", STORE]);
});

test("every link into the site resolves, and the ways out are the known ones", async () => {
  const missing = await Bun.file(join(out, "404.html")).text();
  const links = [home, missing].flatMap((html) => hrefs(html, "a[href]"));
  const has = (html: string, hash: string) => find(html, "[id]").some((e) => `#${e.attrs.id}` === hash);
  for (const [html, page] of [[home, "/"], [missing, "/nope"]] as const) {
    const broken = hrefs(html, "a[href]").filter((h) => {
      if (h!.startsWith("https://")) return false;
      const to = new URL(h!, `${SITE}${page}`);
      return to.origin !== SITE || (to.pathname === "/" ? to.hash !== "" && !has(home, to.hash) : to.pathname !== page || !has(html, to.hash));
    });
    expect(broken).toEqual([]);
  }
  expect([...new Set(links.filter((h) => h!.startsWith("https://")))].sort()).toEqual([
    STORE,
    "https://github.com/facundoPri/link-log",
    "https://github.com/facundoPri/link-log/blob/main/docs/install-extension.md",
    "https://github.com/facundoPri/link-log/issues",
    "https://linklog.facundopri.com",
    "https://linklog.facundopri.com/privacy",
  ]);
});

test("search and social previews get the page's title, canonical URL and image", async () => {
  expect(find(home, "title")[0]!.text).toBe("Linklog: links and tabs, sorted the way you think");
  expect(find(home, "link[rel=canonical]")[0]!.attrs.href).toBe(`${SITE}/`);
  expect(find(home, "meta[property='og:image']")[0]!.attrs.content).toBe(`${SITE}/og.png`);
  expect(await Bun.file(join(out, "og.png")).exists()).toBe(true);
  expect(find(home, "meta[name=robots]")).toEqual([]);
  expect(find(home, "h1")).toHaveLength(1);
});

test("the published FAQ data matches the questions on the page", () => {
  const data = JSON.parse(find(home, "script[type='application/ld+json']")[0]!.text) as { "@type": string; mainEntity?: { name: string; acceptedAnswer: { text: string } }[] }[];
  const faq = data.find((d) => d["@type"] === "FAQPage")!.mainEntity!;
  expect(faq.map((q) => q.name)).toEqual(find(home, "#faq summary").map((s) => s.text));
  expect(faq.map((q) => q.acceptedAnswer.text)).toEqual(find(home, "#faq details > p").map((p) => p.text));
});

test("the not found page stays out of search and leads home", async () => {
  const missing = await Bun.file(join(out, "404.html")).text();
  expect(find(missing, "meta[name=robots]")[0]!.attrs.content).toBe("noindex");
  expect(hrefs(missing, "main a[href]")).toEqual(["/"]);
});

test("the page shows no provider costs or token counts", async () => {
  for (const page of ["index.html", "404.html"]) {
    const text = (await Bun.file(join(out, page)).text()).replace(/<(style|script)(?![^>]*ld\+json)[\s\S]*?<\/\1>/g, "");
    expect(text.match(/.{0,40}(\btokens?\b|\bcosts?\b|\bbilled\b|\$\d).{0,20}/gi)).toBeNull();
  }
});
