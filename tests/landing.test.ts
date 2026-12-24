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
  const text = home.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(/select (?:your |the )?links[^.]{0,50}run Auto-tag/i.test(text)).toBe(true);
  expect(text).toContain("View on GitHub");
  expect(/open source|files itself|auto tags it/i.test(home)).toBe(false);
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

test("install links go directly to the published item from the hero and the Browser section", async () => {
  const store = "https://chromewebstore.google.com/detail/dphcomddfjbbdbhddjloojgpccephpfo";
  for (const section of ["main > section:first-child", "#browser", "footer"]) {
    expect(await attributes(home, `${section} a`, "href")).toContain(store);
  }
  expect(await attributes(home, "a", "href")).toContain("https://github.com/facundoPri/link-log/blob/main/docs/install-extension.md");
});

test("the visible FAQ and search results explain Chrome consent in the same words", () => {
  const json = home.match(/<script[^>]*type="application\/ld\+json"[^>]*>(.*?)<\/script>/s)?.[1];
  const schema = JSON.parse(json!);
  const faq = schema.find((item: { "@type": string }) => item["@type"] === "FAQPage");
  const body = home.split("<body")[1]!.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(body.includes("Accept and connect")).toBe(true);
  expect(faq.mainEntity.length).toBeGreaterThan(0);
  for (const question of faq.mainEntity) {
    expect(body).toContain(question.name);
    expect(body).toContain(question.acceptedAnswer.text);
  }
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
