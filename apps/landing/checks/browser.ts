// What only a browser can tell about the built landing page: layout, keyboard, motion, contrast.
// Runs locally with `bun run landing:check` (it builds first), in headless Chromium on a free port. CI has no browser and
// skips it, so the file name keeps it out of `bun test`. CHROME_PATH overrides Playwright's Chromium.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";

const DIST = join(import.meta.dir, "../dist");
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const file = Bun.file(join(DIST, path === "/" ? "index.html" : path));
      if (await file.exists()) return new Response(file);
      // As Workers assets answer with not_found_handling "404-page".
      return new Response(Bun.file(join(DIST, "404.html")), { status: 404 });
    },
  });
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
}, 30_000);
afterAll(async () => {
  await browser?.close();
  server?.stop(true);
}, 30_000);

const size = (width: number, height: number) => ({ viewport: { width, height } });

/** Opens a path in a fresh context, runs `fn` and closes it. */
async function visit(options: BrowserContextOptions, fn: (page: Page) => Promise<void>, path = "/", prepare?: (page: Page) => Promise<void>) {
  const context = await browser.newContext(options);
  try {
    const page = await context.newPage();
    await prepare?.(page);
    await page.goto(new URL(path, server.url).href);
    await fn(page);
  } finally {
    await context.close();
  }
}

for (const path of ["/", "/nope"]) {
  test(`${path} never scrolls sideways, from 320 px up`, async () => {
    // Reduced motion shows the tab demo in its widest state, with every group labelled.
    await visit({ ...size(320, 640), reducedMotion: "reduce" }, async (page) => {
      await page.waitForTimeout(300);
      for (const width of [320, 360, 390, 640, 768, 1024, 1440, 1920]) {
        await page.setViewportSize({ width, height: 800 });
        const extra = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect({ width, extra }).toEqual({ width, extra: 0 });
      }
    }, path);
  });
}

test("the sample library opens a link from the keyboard, as the app does", async () => {
  await visit(size(1440, 900), async (page) => {
    const library = page.getByRole("tablist", { name: "Sample library" });
    const reader = page.getByRole("tabpanel");
    expect(await reader.innerText()).toContain("seven ideals");

    await library.getByRole("tab", { name: /Local-first software/ }).focus();
    await page.keyboard.press("ArrowDown");
    expect(await library.getByRole("tab", { selected: true }).innerText()).toContain("One pan lemon orzo");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-selected"))).toBe("true");
    expect(await reader.innerText()).toContain("Toast the orzo in butter");
    expect(await reader.innerText()).not.toContain("seven ideals");

    await page.keyboard.press("End");
    expect(await reader.innerText()).toContain("week 1, dense tables");
    await page.keyboard.press("ArrowDown");
    expect(await reader.innerText()).toContain("seven ideals");
  });
});

test("on a wide screen, where the reader sits beside the list, opening a link does not move the page", async () => {
  await visit(size(1440, 800), async (page) => {
    await page.getByRole("tab", { name: /diffusion models/ }).click();
    expect(await page.getByRole("tabpanel").innerText()).toContain("clean photo");
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => scrollY)).toBe(0);
  });
});

test("tapping a sample link on a phone shows its text without scrolling to look for it", async () => {
  await visit({ ...size(390, 844), hasTouch: true, isMobile: true }, async (page) => {
    await page.getByRole("tab", { name: /chrome.tabGroups/ }).tap();
    const reader = page.getByRole("tabpanel");
    expect(await reader.innerText()).toContain("rename, recolor, collapse");
    await page.waitForTimeout(600);
    const { y } = (await reader.boundingBox())!;
    expect(y).toBeGreaterThan(64);
    expect(y).toBeLessThan(844 - 120);
  });
});

test("the looping tab demo can be paused and resumed", async () => {
  await visit(size(1440, 900), async (page) => {
    const demo = page.locator("[data-browser]");
    await demo.scrollIntoViewIfNeeded();
    const pause = page.getByRole("button", { name: "Pause animation" });
    await pause.focus();
    // The longest step has just begun: placeholders are shimmering and no suggestion is in yet.
    await demo.locator("[data-browser-status]", { hasText: "Autogroup suggests" }).waitFor();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(900); // a chip that was entering takes 500 ms
    const still = await demo.innerText();
    const moving = () => demo.evaluate((el) => el.querySelector(".window")!.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length);
    expect(await moving()).toBe(0);
    await page.waitForTimeout(2500);
    expect(await demo.innerText()).toBe(still);

    await page.getByRole("button", { name: "Play animation" }).click();
    await page.waitForTimeout(3500);
    expect(await demo.innerText()).not.toBe(still);
  });
}, 20_000);

/** Visible text whose contrast with the colors painted behind it is under WCAG AA. */
const lowContrast = () => {
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
  // Painting over the previous color composites translucent ones, whatever color syntax the CSS uses.
  const paint = (colors: string[], text?: { color: string; opacity: number }) => {
    ctx.clearRect(0, 0, 1, 1);
    for (const c of ["#fff", ...colors]) {
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
    }
    if (text) {
      ctx.globalAlpha = text.opacity;
      ctx.fillStyle = text.color;
      ctx.fillRect(0, 0, 1, 1);
      ctx.globalAlpha = 1;
    }
    const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const bad = new Set<string>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const el = walker.currentNode.parentElement!;
    const text = walker.currentNode.textContent!.trim();
    if (!text || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest(".sr-only, script, style")) continue;
    const style = getComputedStyle(el);
    const behind: string[] = [];
    let opacity = 1;
    for (let e: Element | null = el; e; e = e.parentElement) {
      behind.unshift(getComputedStyle(e).backgroundColor);
      opacity *= Number(getComputedStyle(e).opacity);
    }
    const [a, b] = [paint(behind), paint(behind, { color: style.color, opacity })].sort((x, y) => y - x) as [number, number];
    const ratio = (a + 0.05) / (b + 0.05);
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) bad.add(`${ratio.toFixed(2)} "${text.slice(0, 40)}"`);
  }
  return [...bad];
};

for (const [path, width] of [["/", 1440], ["/", 390], ["/nope", 390]] as const) {
  test(`text on ${path} at ${width} px has AA contrast`, async () => {
    await visit({ ...size(width, 900), reducedMotion: "reduce" }, async (page) => {
      await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
      await page.waitForTimeout(400);
      expect(await page.evaluate(lowContrast)).toEqual([]);
    }, path);
  });
}

test("the nav marks the section in view, and none at the top", async () => {
  await visit({ ...size(1440, 900), reducedMotion: "reduce" }, async (page) => {
    const marked = () => page.getByRole("navigation", { name: "Main" }).locator('a[href^="#"][aria-current="true"]').allInnerTexts();
    expect(await marked()).toEqual([]);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "FAQ" }).click();
    await page.waitForTimeout(300);
    expect(await marked()).toEqual(["FAQ"]);
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForTimeout(300);
    expect(await marked()).toEqual([]);
  });
});

test("the phone menu works from the keyboard and gives focus back", async () => {
  await visit(size(390, 844), async (page) => {
    const toggle = page.getByRole("button", { name: "Open menu" });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Features");
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => !!document.activeElement?.closest("main, footer"))).toBe(false);
    }
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Open menu");

    await page.keyboard.press("Enter");
    await page.locator("#mobile-menu").getByRole("link", { name: "FAQ" }).click();
    await page.getByRole("heading", { name: "Questions, answered" }).waitFor();
    expect(new URL(page.url()).hash).toBe("#faq");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.querySelector("main")!.inert)).toBe(false);
  });
});

test("every link in the phone menu can be reached in landscape", async () => {
  await visit(size(568, 320), async (page) => {
    await page.getByRole("button", { name: "Open menu" }).click();
    const store = page.locator("#mobile-menu").getByRole("link", { name: "Get the Chrome extension" });
    await store.scrollIntoViewIfNeeded();
    await page.waitForTimeout(800);
    const box = (await store.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(320);
  });
});

test("the page reads whole without JavaScript, with no control that does nothing", async () => {
  await visit({ ...size(1440, 900), javaScriptEnabled: false }, async (page) => {
    for (const heading of await page.locator("main :is(h1, h2)").all()) expect(await heading.isVisible()).toBe(true);
    expect(await page.getByText("It lists seven ideals").isVisible()).toBe(true);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.locator("button:enabled:visible").count()).toBe(0);
    }
    await page.getByText("Do I need the Chrome extension?").click();
    expect(await page.getByText("The library works in any browser").isVisible()).toBe(true);
  });
});

test("reduced motion leaves nothing moving", async () => {
  await visit({ ...size(1440, 900), reducedMotion: "reduce" }, async (page) => {
    await page.locator("[data-browser]").scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length)).toBe(0);
    expect(await page.getByRole("button", { name: "Pause animation" }).isVisible()).toBe(false);
    expect(await page.locator("[data-browser]").innerText()).toContain("Four tab groups, built from your descriptions.");
  });
});

test("the page stays on its own origin and logs no errors", async () => {
  const errors: string[] = [];
  const outside: string[] = [];
  await visit(size(1440, 900), async (page) => {
    await page.locator("[data-browser]").scrollIntoViewIfNeeded();
    await page.waitForTimeout(1500);
    expect(await page.context().cookies()).toEqual([]);
  }, "/", async (page) => {
    page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
    page.on("pageerror", (e) => void errors.push(String(e)));
    page.on("request", (r) => void (r.url().startsWith(server.url.href) || outside.push(r.url())));
  });
  expect({ errors, outside }).toEqual({ errors: [], outside: [] });
});
