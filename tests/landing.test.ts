import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home: string;
let missing: string;

beforeAll(() => {
  const out = mkdtempSync(join(tmpdir(), "linklog-landing-"));
  try {
    const result = Bun.spawnSync(["bun", "run", "build", "--outDir", out], {
      cwd: join(import.meta.dir, "../apps/landing"),
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1", LANDING_SITE: "https://landing.test", PUBLIC_APP_URL: "https://app.test" },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    home = readFileSync(join(out, "index.html"), "utf8");
    missing = readFileSync(join(out, "404.html"), "utf8");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 60_000);

test("the public pages omit metering from copy, demos, accessible names and metadata", () => {
  for (const html of [home, missing]) {
    expect(html.match(/\b(?:tokens?|costs?|pricing|billing|credits?|USD)\b|[$€£]\s*\d/gi)).toBeNull();
  }
});

test("visitors learn when to run Auto-tag and where to inspect the project", () => {
  const text = visibleCopy(home);
  expect(/select (?:your |the )?links[^.]{0,50}run Auto-tag/i.test(text)).toBe(true);
  expect(text).toContain("View on GitHub");
  expect(/open source on GitHub|files? itself|auto tags it/i.test(home)).toBe(false);
});

async function attributes(html: string, selector: string, attribute: string) {
  const values: string[] = [];
  await new HTMLRewriter().on(selector, {
    element(element) {
      const value = element.getAttribute(attribute);
      if (value !== null) values.push(value);
    },
  }).transform(new Response(html)).text();
  return values;
}

function visibleCopy(html: string) {
  return html.split("<body")[1]!.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

test("the landing keeps the production walkthrough and examples in reading order", () => {
  const copy = visibleCopy(home);
  let cursor = 0;
  for (const phrase of [
    "Sorts your open Chrome tabs too", "Your links and tabs, sorted the way you think",
    "Start your library", "Private to your account", "Chrome extension for open tabs",
    "Local first software: you own your data", "One pan lemon orzo with spinach",
    "Manifest V3 service workers, explained", "Designing calm interfaces for dense data",
    "D1 prepared statements and batching", "Weeknight dal with crispy shallots",
    "How diffusion models learn to denoise", "Reads the page, not just the link",
    "YouTube captions", "Posts on X", "Instagram posts", "Text in images", "Open Chrome tabs",
    "Pasted transcripts", "One library for links and tabs", "One pan lemon orzo",
    "Auto tags by your rules", "Lenses", "Reads the whole page", "Keyboard first",
    "Private by default", "Activity", "Chrome extension", "Your open tabs, sorted too",
    "Ultralight tents compared", "Crispy chickpea salad", "Debounce inside a service worker",
    "Autogroup", "Apply groups", "Close saved", "Describe it once. Linklog keeps it in order.",
    "Questions, answered", "Anything else? Ask on GitHub.", "Log it once. Find it whenever you need it.",
    "Start your library", "Get the Chrome extension",
    "A personal library for links and open tabs, organized by rules you write.",
    "Product", "Get started", "Project", "Made with Astro. Runs on Cloudflare.",
  ]) {
    const position = copy.indexOf(phrase, cursor);
    expect(position, phrase).toBeGreaterThanOrEqual(cursor);
    cursor = position + phrase.length;
  }
  expect(visibleCopy(missing)).toContain("Not every link leads somewhere");
});

test("the hero leads to the Browser walkthrough and both install links go to the published item", async () => {
  const store = "https://chromewebstore.google.com/detail/dphcomddfjbbdbhddjloojgpccephpfo";
  expect(await attributes(home, "main > section:first-child a", "href")).toContain("#browser");
  expect(await attributes(home, "#browser", "id")).toEqual(["browser"]);
  const links = await attributes(home, "a", "href");
  expect(links.filter(url => url === store)).toHaveLength(2);
  expect(links).toContain("https://github.com/facundoPri/link-log/blob/main/docs/install-extension.md");
});

test("the six production questions and their answers match the search metadata", () => {
  const json = home.match(/<script[^>]*type="application\/ld\+json"[^>]*>(.*?)<\/script>/s)?.[1];
  const schema = JSON.parse(json!);
  const faq = schema.find((item: { "@type": string }) => item["@type"] === "FAQPage");
  expect(faq.mainEntity.map((q: { name: string }) => q.name)).toEqual([
    "What happens when I save a link?", "How does auto tagging decide?", "What is a lens?",
    "Do I need the Chrome extension?", "Who can see my library?", "Is it open source?",
  ]);
  const copy = visibleCopy(home);
  for (const question of faq.mainEntity) {
    expect(copy).toContain(question.name);
    expect(copy).toContain(question.acceptedAnswer.text);
  }
  expect(copy).toContain("It never changes your tags.");
  expect(copy).toContain("after you allow it");
  expect(copy).toContain("public GitHub repository");
});

test("canonical and social URLs belong to the landing, app actions to the configured app", async () => {
  expect(await attributes(home, 'link[rel="canonical"]', "href")).toEqual(["https://landing.test/"]);
  expect(await attributes(home, 'meta[property="og:url"]', "content")).toEqual(["https://landing.test/"]);
  const [image] = await attributes(home, 'meta[property="og:image"]', "content");
  expect(image).toStartWith("https://landing.test/");
  expect(await attributes(home, 'meta[name="twitter:image"]', "content")).toEqual([image!]);
  for (const section of ["header", "main", "footer"]) {
    expect(await attributes(home, `${section} a`, "href")).toContain("https://app.test");
  }
  expect(await attributes(home, "a", "href")).toContain("https://app.test/privacy");
  expect(await attributes(missing, 'meta[name="robots"]', "content")).toEqual(["noindex"]);
  expect(await attributes(missing, "main a", "href")).toContain("/");
});
