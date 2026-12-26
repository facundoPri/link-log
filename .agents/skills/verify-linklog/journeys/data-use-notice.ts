// data-use-notice (FAC-176): the simulated notice in the app for accounts the first privacy email didn't settle. Made-up
// dates and accounts, no email but the usual sign-in ones, and no limit turned on.
//
// Needs a fresh instance, between the two dates, with Demo A in review and an earlier account that verifies its address now:
//   bun $V up --var PRIVACY_REVIEW_SIMULATION=2031-03-01T00:00:00Z@2031-02-20T00:00:00Z,demo-a@linklog.test=bounced,late@linklog.test=2031-02-20T00:00:00Z
// A server without the simulation: data-use-notice-off.ts.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "playwright-core";
import { waitForMail } from "../../../../scripts/lib/local-mail";
import { dataUseChange } from "../../../../worker/privacy-review-simulation";
import { settle, widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const RUN = resolve(readFileSync(".cache/verify-linklog/current", "utf8").trim());
const MAIL = resolve(RUN, ".wrangler/tmp/email");
const LATE = "late@linklog.test";

/** In the page: every text put in a live region, and whether the region was polite, exposed and already there. No screen reader runs: this is what one would be given. */
type Said = { text: string; polite: boolean; hidden: boolean; known: boolean };
function recordLiveRegions() {
  const said: Said[] = ((window as unknown as { said: Said[] }).said = []);
  const last = new Map<Element, string>();
  new MutationObserver(() => {
    for (const region of document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')) {
      const text = region.textContent!.trim(), before = last.get(region);
      last.set(region, text);
      if (!text || text === before) continue;
      // `known`: the region was there, empty or with something else, before this text.
      said.push({ text, polite: region.getAttribute("aria-live") === "polite", hidden: !!region.closest('[aria-hidden="true"], [inert]'), known: before !== undefined });
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
}

export default (async ({ page, pageAs, apiAs, api, accounts, ui, step, check, shot, aria, note, d1 }) => {
  process.env.LINKLOG_MAIL_DIR = MAIL;
  const ana = accounts[0]!;
  const noticeOf = (on: Page) => on.getByRole("region", { name: /using account data in two new ways/ });
  const notice = noticeOf(page);
  const dismiss = notice.getByRole("button", { name: "Dismiss notice" });
  const search = page.getByRole("textbox", { name: "Search links" });
  const toggle = page.getByRole("button", { name: "Toggle sidebar" });
  const focused = (name: string) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "").then((label) => label === name);
  const libraryRead = (on: Page) => on.waitForResponse((r) => new URL(r.url()).pathname === "/api/library" && r.ok());
  const visit = async (on: Page, path = "/") => {
    const read = libraryRead(on);
    await on.goto(`${ui}${path}`);
    await (await read).finished();
    await settle(on);
  };
  const stored = () => page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
  const bruno = await pageAs(1);
  for (const on of [page, bruno]) await on.addInitScript(recordLiveRegions);
  /** What this load of the page announced about the notice. */
  const saidOf = (on: Page) => on.evaluate(() => (window as unknown as { said: Said[] }).said.filter((s) => /account data/.test(s.text)));
  const HEARD = "Linklog started using account data in two new ways on February 15, 2031 (UTC). The full notice is at the start of the main content.";
  /** Longer than it takes to announce: for what must not be said (again). */
  const listen = (on = page) => on.waitForTimeout(1500);
  const once = async (text = HEARD) => {
    await listen();
    const said = await saidOf(page);
    return said.length === 1 && said[0]!.text === text && said[0]!.polite && !said[0]!.hidden && said[0]!.known;
  };
  /** The live regions with text in Chromium's accessibility tree, which is what it gives a screen reader. */
  const cdp = await page.context().newCDPSession(page);
  const exposed = async () => {
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const text = (id: string): string => ((n) => (n?.role?.value === "StaticText" ? String(n.name?.value) : (n?.childIds ?? []).map(text).join("")))(byId.get(id));
    return nodes.filter((n) => !n.ignored && n.role?.value === "status").map((n) => ({ text: text(n.nodeId), live: n.properties?.find((p) => p.name === "live")?.value.value })).filter((n) => n.text);
  };

  await step("The notice arrives while Demo A, in review, is already typing");
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/api/library?links=0", async (route) => (await held, route.continue()));
  await page.goto(ui);
  await search.fill("design");
  release();
  await notice.waitFor();
  await check("The keyboard and what was typed stay", async () => (await focused("Search links")) && (await search.inputValue()) === "design");
  await page.unroute("**/api/library?links=0");
  await check("Chromium's accessibility tree has it in a polite status", async () => (await exposed()).some((s) => s.text === HEARD && s.live === "polite"));
  await note("announced-ax", await exposed());
  await check("It was announced once, in a region that was already there", () => once());
  await note("announced", await saidOf(page));
  await check("And the keyboard is still in Search", () => focused("Search links"));
  await check("Then the region is empty again, so nothing repeats it", async () => !(await exposed()).some((s) => /account data/.test(s.text)));
  await search.fill("");
  await check("The new uses are past and the limits are still to come", async () => {
    const text = (await notice.textContent())!;
    return text.includes("Linklog started using account data in two new ways on February 15, 2031 (UTC)") && text.includes("Plan limits start on March 1, 2031 (UTC)");
  });
  await check("It says neither why this account has it nor its address", async () => !/review|bounce|verif|deliver|fail|@/i.test((await notice.textContent())!));
  await check("Nor does the server's answer", async () => !/review|bounced|linklog\.test/.test(JSON.stringify(await api.get("/library?links=0"))));
  await aria("01-notice");
  await widthSweep({ page, check, shot, note }, "01-notice");
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    await settle(page);
    await check(`At ${width} px it covers nothing, and most of the screen is still the library's`, async () => {
      const [box, below] = [(await notice.boundingBox())!, (await toggle.boundingBox())!];
      return below.y >= box.y + box.height && box.height < 820 / 3;
    });
  }
  await page.setViewportSize({ width: 320, height: 256 });
  await settle(page);
  await check("At 400% zoom (320 by 256) it can still be dismissed", async () => {
    const box = (await dismiss.boundingBox())!;
    return box.y >= 0 && box.y + box.height <= 256;
  });
  await shot("02-zoom-400");
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("While it stays on the page, nothing announces it again");
  await page.getByRole("button", { name: /^Untagged/ }).click();
  await page.getByRole("button", { name: /^Browser/ }).first().click();
  await page.getByRole("button", { name: /^All links/ }).click();
  const again = libraryRead(page);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  await (await again).finished();
  await page.getByRole("button", { name: ana.email }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("dialog", { name: "Settings" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Settings" }).waitFor({ state: "detached" });
  await check("Not another view, Browser, a new read of the library, Settings or the widths before", async () => (await notice.isVisible()) && (await once()));

  await step("Demo B, on the same server, doesn't have it");
  await visit(bruno);
  await check("Not on the page", async () => (await bruno.getByRole("button", { name: "Toggle sidebar" }).isVisible()) && (await noticeOf(bruno).count()) === 0);
  await listen(bruno);
  await check("Nothing was announced to it", async () => (await bruno.evaluate(() => Array.isArray((window as unknown as { said?: Said[] }).said))) && (await saidOf(bruno)).length === 0);
  await check("Nor in the answer", async () => !("dataUse" in (await apiAs(1).get("/library?links=0"))));
  await shot("03-demo-b", bruno);

  await step("Dismissed from the keyboard, it goes for this visit only");
  const before = await stored();
  const writes: string[] = [];
  page.on("request", (r) => r.method() !== "GET" && writes.push(`${r.method()} ${new URL(r.url()).pathname}`));
  await dismiss.focus();
  await page.keyboard.press("Enter");
  await check("It goes, and the keyboard goes on below it", async () => (await notice.count()) === 0 && (await focused("Toggle sidebar")));
  await settle(page);
  await shot("04-dismissed");
  await check("Nothing was sent or kept in the browser", async () => writes.length === 0 && (await stored()) === before);
  await page.getByRole("button", { name: /^Browser/ }).first().click();
  await check("It doesn't come back in Browser", async () => (await page.getByRole("heading", { name: /^Browser/ }).first().isVisible()) && (await notice.count()) === 0);
  await check("Closing it announced nothing", () => once());
  await visit(page);
  await check("The next visit has it again: dismissing isn't being told", () => notice.isVisible());
  await check("And announces it, once", () => once());
  await page.getByRole("button", { name: /^Browser/ }).first().click();
  await check("In Browser too", () => notice.isVisible());
  await settle(page);
  await shot("05-browser");
  await dismiss.click();
  await settle(page);
  await check("Dismissed with the mouse, it goes and opens nothing", async () => (await notice.count()) === 0 && (await page.getByRole("tooltip").count()) === 0);

  await step("Signing out and in again doesn't take the account out of review");
  await visit(page);
  await page.getByRole("button", { name: ana.email }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await check("The sign-in screen doesn't have it", async () => (await page.getByRole("button", { name: "Sign in", exact: true }).isVisible()) && (await notice.count()) === 0);
  // By email: `up` may have used up the password sign-ins of this minute.
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  const asked = Date.now();
  await page.getByRole("textbox", { name: "Email" }).fill(ana.email);
  await page.keyboard.press("Enter");
  await page.goto(await waitForMail(ana.email, "magic", asked));
  await check("It is there again", () => notice.isVisible());
  await check("And announced once more, to who signed in", () => once());

  await step("Where it would reach nobody it waits, and on a phone it is the same");
  await visit(page, "/settings/account");
  await listen();
  await check("Nothing while Settings covers it", async () => (await page.getByRole("dialog", { name: "Settings" }).isVisible()) && (await saidOf(page)).length === 0);
  await page.keyboard.press("Escape");
  await check("Once when Settings closes", () => once());
  /** Opens the page and gives back what lets the library, and the notice with it, arrive. */
  const beforeItArrives = async () => {
    let arrive = () => {};
    const coming = new Promise<void>((done) => (arrive = done));
    await page.route("**/api/library?links=0", async (route) => (await coming, route.continue()));
    await page.goto(ui);
    await toggle.waitFor();
    return arrive;
  };
  const arrived = () => page.locator("h2", { hasText: "using account data" }).waitFor({ state: "attached" }).then(() => page.unroute("**/api/library?links=0"));
  await page.setViewportSize({ width: 390, height: 820 });
  const menu = page.getByRole("dialog", { name: "Menu" });
  const underMenu = await beforeItArrives();
  await toggle.click();
  await menu.waitFor();
  underMenu();
  await arrived();
  await listen();
  await check("Nothing while the menu, open since before, covers it", async () => (await menu.isVisible()) && (await saidOf(page)).length === 0);
  await page.keyboard.press("Escape");
  await check("Once when the menu closes", () => once());
  await visit(page);
  await toggle.click();
  await menu.waitFor();
  await check("A menu opened after it leaves the region exposed, so closing it brings nothing back", async () => (await exposed()).some((s) => s.text === HEARD));
  await page.keyboard.press("Escape");
  await check("And it was announced once", () => once());
  const inBackground = await beforeItArrives();
  await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
  inBackground();
  await arrived();
  await listen();
  await check("Nothing in a tab nobody is on", async () => (await saidOf(page)).length === 0);
  await page.evaluate(() => delete (document as { hidden?: boolean }).hidden);
  await check("Once when they come to it", () => once());
  const closedAtOnce = await beforeItArrives();
  await page.evaluate(() => {
    const seen = new MutationObserver(() => {
      const button = document.querySelector<HTMLElement>('[aria-label="Dismiss notice"]');
      if (button) seen.disconnect(), button.click();
    });
    seen.observe(document, { childList: true, subtree: true });
  });
  const read = libraryRead(page);
  closedAtOnce();
  await (await read).finished();
  await listen();
  await check("Closed before it was announced, it says nothing", async () => (await toggle.isVisible()) && (await notice.count()) === 0 && (await saidOf(page)).length === 0);
  await page.unroute("**/api/library?links=0");
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("The same account at other moments");
  // The server has one clock, so the page gets what the same code answers at another one.
  for (const [name, now, uses, limits] of [
    ["06-before-the-first-notice", "2031-01-31T23:59:59.999Z", null, null],
    ["07-first-notice", "2031-02-01T00:00:00.000Z", "starts", "start"],
    ["08-last-moment-before", "2031-02-14T23:59:59.999Z", "starts", "start"],
    ["09-in-force", "2031-02-15T00:00:00.000Z", "started", "start"],
    ["10-day-1", "2031-03-01T00:00:00.000Z", "started", "started"],
  ] as const) {
    const env = { APP_ENV: "local", PRIVACY_REVIEW_SIMULATION: `2031-03-01T00:00:00Z@${now},${ana.email}=bounced` } as Env;
    await page.route("**/api/library?links=0", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), dataUse: dataUseChange(env, ana.email) ?? undefined } });
    });
    await visit(page);
    await check(`${name.slice(3)}: ${uses ? `${uses} / ${limits}` : "nothing"}`, async () =>
      uses ? (await notice.textContent())!.includes(`Linklog ${uses} using`) && (await notice.textContent())!.includes(`Plan limits ${limits} on March 1, 2031`) : (await toggle.isVisible()) && (await notice.count()) === 0,
    );
    if (!uses) await listen();
    await check(`${name.slice(3)}: announced ${uses ? "once, in the same words" : "nothing"}`, async () => (uses ? once(HEARD.replace("started", uses)) : (await saidOf(page)).length === 0));
    await shot(name);
    await page.unroute("**/api/library?links=0");
  }

  await step("An address verified late is not told of the past as if it were to come");
  await page.context().clearCookies();
  await page.goto(ui);
  await page.getByRole("button", { name: "Create an account" }).click();
  const since = Date.now();
  await page.getByRole("textbox", { name: "Email" }).fill(LATE);
  await page.getByLabel("Password", { exact: true }).fill("correct horse battery");
  await page.keyboard.press("Enter");
  await page.goto(await waitForMail(LATE, "verify", since));
  await check("Its first library has the notice: started, and the limits to come", async () => {
    const text = (await notice.textContent())!;
    return (await page.getByRole("button", { name: LATE }).isVisible()) && text.includes("Linklog started using") && text.includes("Plan limits start on March 1, 2031");
  });
  await settle(page);
  await shot("11-verified-late");
  // As if the clock were before the new uses.
  const sooner = { APP_ENV: "local", PRIVACY_REVIEW_SIMULATION: `2031-03-01T00:00:00Z@2031-02-05T00:00:00Z,${LATE}=2031-02-05T00:00:00Z` } as Env;
  await page.route("**/api/library?links=0", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), dataUse: dataUseChange(sooner, LATE) } });
  });
  await visit(page);
  await check("Verified late but before the new uses: also in review, and both dates are to come", async () => (await notice.textContent())!.includes("Linklog starts using") && (await notice.textContent())!.includes("Plan limits start on"));
  await shot("12-verified-late-before");
  await page.unroute("**/api/library?links=0");
  await check("No limit is on: Usage has no plan", async () => !("plan" in ((await page.evaluate(() => fetch("/api/usage/summary").then((r) => r.json()))) as object)));

  await step("Accounts that take turns in one tab, with their passwords");
  await visit(page);
  await check("Announced once to the first", () => once());
  // `up` and this journey may have used up this minute's sign-ins.
  d1('DELETE FROM "rateLimit"');
  const swap = async (from: string, to: { email: string; password: string }) => {
    await page.getByRole("button", { name: from }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.getByRole("textbox", { name: "Email" }).fill(to.email);
    await page.getByLabel("Password", { exact: true }).fill(to.password);
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: to.email }).waitFor();
    await listen();
  };
  await swap(LATE, accounts[1]!);
  await check("Demo B, not in review, has nothing, and nothing is announced", async () => (await toggle.isVisible()) && (await notice.count()) === 0 && (await saidOf(page)).length === 0);
  await swap(accounts[1]!.email, { email: LATE, password: "correct horse battery" });
  await check("The first one, back, has it, announced once", async () => (await notice.isVisible()) && (await once()));
  await shot("13-signed-in-again");

  await step("Nothing was sent or kept about it");
  await check("The only emails are the ones that confirm an address and the sign-in link", () => {
    const mails = readdirSync(MAIL).flatMap((s) => readdirSync(join(MAIL, s, "email-text")).map((f) => readFileSync(join(MAIL, s, "email-text", f), "utf8")));
    return mails.length > 0 && mails.every((text) => /Confirm email: |Sign in: /.test(text) && !/account data|limits/i.test(text));
  });
  await check("And no account has a plan row", () => d1("SELECT 1 FROM user_plans").length === 0);
}) satisfies Journey;
