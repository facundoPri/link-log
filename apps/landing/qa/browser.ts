/// <reference types="bun" />
// Run against the production build. No login, extension, Worker or external services.
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { measureOverflow, settle } from "../../../.agents/skills/verify-linklog/scripts/helpers";

const dist = join(import.meta.dir, "../dist");
const files = new Set(new Bun.Glob("**/*").scanSync({ cwd: dist, onlyFiles: true }));
assert(files.has("index.html"), "Run bun run landing:build first");
using server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname.slice(1) || "index.html";
    if (!files.has(path)) return new Response(Bun.file(join(dist, "404.html")), { status: 404 });
    return new Response(Bun.file(join(dist, path)));
  },
});
const errors: string[] = [];
const evidence = join(import.meta.dir, "../../../.cache/landing-qa");

async function visit(page: Page, { path = "/", scripts = true } = {}) {
  page.setDefaultTimeout(4000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (!response.ok() && response.request().resourceType() !== "document") errors.push(response.url());
  });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === server.url.origin) return route.continue();
    errors.push(url.href);
    return route.abort();
  });
  const response = await page.goto(new URL(path, server.url).href);
  assert.equal(response?.status(), path === "/" ? 200 : 404);
  if (scripts) await settle(page);
}

async function checkWidths(page: Page, motion: "live" | "still") {
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [768, 1024], [640, 800], [390, 844], [360, 780], [320, 640]] as const) {
    await page.setViewportSize({ width, height });
    await settle(page);
    const { scrollWidth, offenders } = await page.evaluate(measureOverflow);
    assert(scrollWidth <= width, `${width}px overflow at ${offenders.join(", ")}`);
    const main = page.getByRole("main");
    for (const name of ["Start your library", "Sorts your open Chrome tabs too"]) {
      const box = await main.getByRole("link", { name }).first().boundingBox();
      assert(box && box.y >= 0 && box.y + box.height <= height && box.height >= 44, `${name} at ${width}px`);
    }
    assert.equal(await page.getByRole("button", { name: /Pause/ }).count(), motion === "live" ? 4 : 0);
    await page.screenshot({ path: `${evidence}/${motion}-${width}.png` });
  }
}

async function keyboard(page: Page) {
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  assert(await skip.evaluate(el => el === document.activeElement && el.getBoundingClientRect().top >= 0));
  await page.keyboard.press("Enter");
  assert(await page.getByRole("main").evaluate(el => el === document.activeElement));

  const toggle = page.getByRole("button", { name: "Open menu" });
  await toggle.focus();
  await page.keyboard.press("Enter");
  const close = page.getByRole("button", { name: "Close menu" });
  assert.equal(await close.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Tab");
  const menu = page.getByRole("navigation", { name: "Mobile" });
  assert(await menu.getByRole("link", { name: "Features" }).evaluate(el => el === document.activeElement));
  await page.keyboard.press("Escape");
  assert(await toggle.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  assert.equal(new URL(page.url()).hash, "#features");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  const badge = page.getByRole("link", { name: "Sorts your open Chrome tabs too" });
  await badge.focus();
  await page.keyboard.press("Enter");
  assert.equal(new URL(page.url()).hash, "#browser");
  assert.equal(await page.locator("#browser [data-row]:visible").count(), 12);
  assert.equal(await page.locator("#browser [data-glabel]:visible").count(), 4);
  const questions = page.locator("summary");
  assert.equal(await questions.count(), 6);
  for (const question of await questions.all()) {
    await question.focus();
    await page.keyboard.press("Enter");
    const answer = question.locator("..").locator("p");
    assert(await answer.isVisible());
    await page.keyboard.press("Space");
    assert(!(await answer.isVisible()));
  }
  await page.screenshot({ path: `${evidence}/keyboard.png` });
}

function demoFor(control: Locator) {
  return control.locator("xpath=ancestor::*[@data-demo][1]");
}

function loopStates(control: Locator) {
  return demoFor(control).evaluate(el => el.getAnimations({ subtree: true })
    .filter(a => a.effect?.getTiming().iterations === Infinity).map(a => a.playState));
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await visit(page);
  await checkWidths(page, "still");
  await keyboard(page);
  assert.equal(await page.getByRole("button", { name: /Pause/ }).count(), 0);
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  await page.close();
  console.log("PASS · responsive layout, keyboard navigation, Browser groups, FAQ disclosures and reduced motion");

  const passive = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  await visit(passive, { scripts: false });
  assert(await passive.getByRole("heading", { level: 1 }).isVisible());
  assert(await passive.getByRole("main").getByRole("link", { name: "Start your library" }).isVisible());
  await passive.getByText("What is a lens?").click();
  assert(await passive.getByText(/It never changes your tags/).isVisible());
  assert(await passive.getByText(/Manifest V3 service workers/).isVisible());
  assert.equal(await passive.getByRole("button").count(), 0);
  await passive.close();
  const missing = await browser.newPage({ viewport: { width: 320, height: 640 } });
  await visit(missing, { path: "/unknown-page" });
  await missing.getByRole("link", { name: "Back to the home page" }).click();
  assert.equal(missing.url(), server.url.href);
  await missing.close();
  console.log("PASS · no-script page and 404 recovery");

  const live = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "no-preference" });
  await visit(live);
  await checkWidths(live, "live");
  await live.setViewportSize({ width: 1440, height: 900 });
  for (const subject of ["library demo", "sources", "feature demos", "browser demo"]) {
    const pause = live.getByRole("button", { name: `Pause ${subject}` });
    await pause.focus();
    // Focusing a control can scroll its demo back into view.
    await settle(live);
    if (subject === "library demo") {
      await live.locator("[data-typed]").filter({ hasText: /https/ }).waitFor({ timeout: 12000 });
    }
    if (subject === "browser demo") await live.getByText(/Autogroup picks/).waitFor({ timeout: 10000 });
    await live.keyboard.press("Space");
    const play = live.getByRole("button", { name: `Play ${subject}` });
    await play.waitFor();
    const frozen = await loopStates(play);
    const demo = demoFor(play);
    assert(frozen.every(state => state === "paused"));
    if (subject === "sources" || subject === "feature demos") assert(frozen.length);
    const before = await demo.textContent();
    await live.waitForTimeout(850);
    assert.equal(await demo.textContent(), before, subject);
    await live.keyboard.press("Enter");
    if (subject === "browser demo") {
      await live.getByText(/You check the suggestions/).waitFor();
      assert.equal(await live.locator("#browser [data-dest] .chip").count(), 12);
      assert.equal(await live.locator("#browser [data-glabel]:visible").count(), 0);
      await live.getByText(/Four tab groups/).waitFor();
      assert.equal(await live.locator("#browser [data-glabel]:visible").count(), 4);
      await live.getByText(/Closed 4 saved tabs/).waitFor();
      assert.equal(await live.locator("#browser [data-row]:visible").count(), 8);
    } else {
      assert((await loopStates(pause)).includes("running"), `${subject} should resume`);
    }
    if (subject === "library demo") {
      await live.getByText("3 selected", { exact: true }).waitFor({ timeout: 12000 });
      const firstTag = live.locator("[data-incoming] .chip").first();
      assert.equal(await firstTag.evaluate(el => getComputedStyle(el).opacity), "0");
      await live.getByText("Auto tagging", { exact: true }).first().waitFor();
      await live.waitForFunction(() => {
        const chips = Array.from(document.querySelectorAll("[data-incoming] .chip"));
        return chips.length === 4 && chips.every(el => getComputedStyle(el).opacity === "1");
      });
    }
  }
  await live.emulateMedia({ reducedMotion: "reduce" });
  await settle(live);
  assert.equal(await live.evaluate(() => document.getAnimations().length), 0);
  assert.equal(await live.locator("[data-row]:visible").count(), 12);
  assert.equal(await live.locator("[data-incoming]:visible").count(), 3);
  assert.deepEqual(errors, []);
  console.log("PASS · pause, resume, live motion preference and offline assets");
} finally {
  await browser.close();
}
