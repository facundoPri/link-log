// data-use-notice (FAC-176): the simulated notice in the app for accounts the first privacy email didn't settle. Made-up
// dates and accounts, no email but the usual sign-in ones, and no limit turned on.
//
// Run it on two fresh instances. The first is between the two dates and has Demo A in review; the second, like any other server, no simulation:
//   bun $V up --var PRIVACY_REVIEW_SIMULATION=2031-03-01T00:00:00Z@2031-02-20T00:00:00Z,bounced:demo-a@linklog.test,late:late@linklog.test
//   bun $V up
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

  if (!(await api.get("/library?links=0")).dataUse) {
    await step("Without a simulation nobody has it, and nothing in the address turns it on");
    for (const on of [page, bruno])
      for (const path of ["/", "/?PRIVACY_REVIEW_SIMULATION=2031-03-01T00:00:00Z@2031-02-20T00:00:00Z,bounced:demo-a@linklog.test&dataUse=1"]) {
        await visit(on, path);
        await check(`${on === page ? "Demo A" : "Demo B"}: nothing (${path === "/" ? "plain" : "with parameters"})`, async () => (await on.getByRole("button", { name: "Toggle sidebar" }).isVisible()) && (await noticeOf(on).count()) === 0);
      }
    await shot("off-library");
    return;
  }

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
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.emulateMedia({ colorScheme: "dark" });
  await settle(page);
  await shot("02-dark");
  await page.emulateMedia({ colorScheme: "light" });

  await step("Demo B, on the same server, doesn't have it");
  await visit(bruno);
  await check("Not on the page", async () => (await bruno.getByRole("button", { name: "Toggle sidebar" }).isVisible()) && (await noticeOf(bruno).count()) === 0);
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
  await visit(page);
  await check("The next visit has it again: dismissing isn't being told", () => notice.isVisible());
  await page.getByRole("button", { name: /^Browser/ }).first().click();
  await check("In Browser too", () => notice.isVisible());
  await settle(page);
  await shot("05-browser");
  await dismiss.click();
  await check("Where dismissing it also leaves the keyboard below", async () => (await notice.count()) === 0 && (await focused("Toggle sidebar")));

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

  await step("The same account at other moments");
  // The server has one clock, so the page gets what the same code answers at another one.
  for (const [name, now, uses, limits] of [
    ["06-before-the-first-notice", "2031-01-31T23:59:59.999Z", null, null],
    ["07-first-notice", "2031-02-01T00:00:00.000Z", "starts", "start"],
    ["08-last-moment-before", "2031-02-14T23:59:59.999Z", "starts", "start"],
    ["09-in-force", "2031-02-15T00:00:00.000Z", "started", "start"],
    ["10-day-1", "2031-03-01T00:00:00.000Z", "started", "started"],
  ] as const) {
    const env = { APP_ENV: "local", PRIVACY_REVIEW_SIMULATION: `2031-03-01T00:00:00Z@${now},bounced:${ana.email}` } as Env;
    await page.route("**/api/library?links=0", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), dataUse: dataUseChange(env, ana.email) ?? undefined } });
    });
    await visit(page);
    await check(`${name.slice(3)}: ${uses ? `${uses} / ${limits}` : "nothing"}`, async () =>
      uses ? (await notice.textContent())!.includes(`Linklog ${uses} using`) && (await notice.textContent())!.includes(`Plan limits ${limits} on March 1, 2031`) : (await toggle.isVisible()) && (await notice.count()) === 0,
    );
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
  const sooner = { APP_ENV: "local", PRIVACY_REVIEW_SIMULATION: `2031-03-01T00:00:00Z@2031-02-05T00:00:00Z,late:${LATE}` } as Env;
  await page.route("**/api/library?links=0", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), dataUse: dataUseChange(sooner, LATE) } });
  });
  await visit(page);
  await check("Verified late but before the new uses: also in review, and both dates are to come", async () => (await notice.textContent())!.includes("Linklog starts using") && (await notice.textContent())!.includes("Plan limits start on"));
  await shot("12-verified-late-before");
  await page.unroute("**/api/library?links=0");
  await check("No limit is on: Usage has no plan", async () => !("plan" in ((await page.evaluate(() => fetch("/api/usage/summary").then((r) => r.json()))) as object)));

  await step("Nothing was sent or kept about it");
  await check("The only emails are the ones that confirm an address and the sign-in link", () => {
    const mails = readdirSync(MAIL).flatMap((s) => readdirSync(join(MAIL, s, "email-text")).map((f) => readFileSync(join(MAIL, s, "email-text", f), "utf8")));
    return mails.length > 0 && mails.every((text) => /Confirm email: |Sign in: /.test(text) && !/account data|limits/i.test(text));
  });
  await check("And no account has a plan row", () => d1("SELECT 1 FROM user_plans").length === 0);
}) satisfies Journey;
