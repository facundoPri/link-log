// free-plan-notice (FAC-176): the simulated move to Free, on the real sign-up screens. Made-up dates, a fake Google, no email but
// the usual sign-in ones, and no limit turned on.
//
// Run it on two fresh instances. The first has its clock exactly 14 days before the limits; the second, like any other server, no simulation:
//   bun $V up --var FREE_PLAN_SIMULATION=2031-03-01T00:00:00Z@2031-02-15T00:00:00Z
//   bun $V up
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { waitForMail } from "../../../../scripts/lib/local-mail";
import { freePlanNotice } from "../../../../worker/free-plan-simulation";
import { fakeGoogle } from "../scripts/google";
import { settle, widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

const RUN = resolve(readFileSync(".cache/verify-linklog/current", "utf8").trim());
const MAIL = resolve(RUN, ".wrangler/tmp/email");

export default (async ({ page, ui, step, check, shot, aria, note, d1 }) => {
  process.env.LINKLOG_MAIL_DIR = MAIL;
  const sweep = { page, check, shot, note };
  const stamp = Date.now() % 1_000_000;
  const nora = { sub: `nora-${stamp}`, email: `nora-${stamp}@linklog.test` };
  const google = await fakeGoogle(page, ui, [nora]);
  const heading = page.getByText(/the Free plan has limits/);
  const create = page.getByRole("button", { name: "Create account" });
  const email = page.getByRole("textbox", { name: "Email" });
  const signUp = () => page.getByRole("button", { name: "Create an account" }).click();
  const describes = (name: string) => page.getByRole("button", { name }).evaluate((el) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? "");
  await page.context().clearCookies();

  const methods = (await (await page.context().request.get(`${ui}/api/sign-in-methods`)).json()) as { freePlan?: unknown };
  if (!methods.freePlan) {
    await step("Without a simulation, nothing in the address turns it on");
    for (const query of ["", "?FREE_PLAN_SIMULATION=2031-03-01T00:00:00Z@2031-02-15T00:00:00Z&freePlan=1&now=2031-02-15"]) {
      const told = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/sign-in-methods");
      await page.goto(`${ui}/${query}`);
      await (await told).finished();
      await signUp();
      await settle(page);
      await check(`Sign-up says nothing of it (${query ? "with parameters" : "plain"})`, async () => (await create.isVisible()) && (await heading.count()) === 0);
    }
    await shot("off-sign-up");
    return;
  }

  await step("The notice arrives while someone is already typing");
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/api/sign-in-methods", async (route) => (await held, route.continue()));
  await page.goto(ui);
  await signUp();
  await email.fill("someone@linklog.test");
  await settle(page);
  const before = await create.boundingBox();
  release();
  await check("It shows the date and says it is UTC", () => page.getByText("From March 1, 2031 (UTC), the Free plan has limits").isVisible());
  await check("With each limit", async () => (await page.getByText("Each month: 100 new links, 100 auto-tags and 200 lens evaluations").isVisible()) && (await page.getByText("In total: 1,000 links and 10 tags").isVisible()));
  await check("The keyboard and what was typed stay, and the form doesn't move", async () => {
    const after = await create.boundingBox();
    return (await email.evaluate((el) => el === document.activeElement)) && (await email.inputValue()) === "someone@linklog.test" && after!.y === before!.y;
  });
  await page.unroute("**/api/sign-in-methods");
  await check("Create account and Continue with Google are described by it", async () => (await describes("Create account")).includes("Free plan") && (await describes("Continue with Google")).includes("Free plan"));
  await aria("01-sign-up");
  await email.fill("");
  await widthSweep(sweep, "01-sign-up");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    await check(`At ${width} px it covers nothing: the next control starts below it`, async () => {
      const [box, next] = [await heading.locator("..").boundingBox(), await page.getByRole("button", { name: "Continue with Google" }).boundingBox()];
      const submit = await create.boundingBox();
      return box!.y >= submit!.y + submit!.height && next!.y >= box!.y + box!.height;
    });
  }
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("Every form that can make an account has it, and the others don't");
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  await check("The email link's form does", () => heading.isVisible());
  await settle(page);
  await shot("02-email-link");
  await page.getByRole("button", { name: "Sign in with a password" }).click();
  await check("Sign-in does, because Google signs up from there", async () => (await heading.isVisible()) && !(await describes("Sign in")).includes("Free plan"));
  await settle(page);
  await widthSweep(sweep, "03-sign-in");
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await check("A password reset doesn't", async () => (await page.getByRole("button", { name: "Send password link" }).isVisible()) && (await heading.count()) === 0);
  await page.getByRole("button", { name: "Back to sign in" }).click();

  await step("Signing up goes on as always: by email");
  await signUp();
  const ana = `ana-${stamp}@linklog.test`;
  const since = Date.now();
  await email.fill(ana);
  await page.getByLabel("Password", { exact: true }).fill("correct horse battery");
  await page.keyboard.press("Enter");
  await page.goto(await waitForMail(ana, "verify", since));
  await check("The library opens", () => page.getByRole("button", { name: ana }).isVisible());
  await check("No limit is on: Usage has no plan", async () => !("plan" in ((await page.evaluate(() => fetch("/api/usage/summary").then((r) => r.json()))) as object)));

  await step("And with Google");
  await page.context().clearCookies();
  await page.goto(ui);
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await google.pick(nora.email);
  await check("The library opens too", () => page.getByRole("button", { name: nora.email }).isVisible());

  await step("Nothing was sent or kept about the notice");
  await check("The only emails are the ones that confirm an address", () => {
    const mails = readdirSync(MAIL).flatMap((s) => readdirSync(join(MAIL, s, "email-text")).map((f) => readFileSync(join(MAIL, s, "email-text", f), "utf8")));
    return mails.length > 0 && mails.every((text) => text.includes("Confirm email: ") && !/Free plan|limits/i.test(text));
  });
  await check("And both accounts have no plan row", () => d1("SELECT 1 FROM user_plans").length === 0);

  await step("The same form at other moments of the simulation");
  await page.context().clearCookies();
  // The server has one clock, so the page gets what the same code answers at another one.
  for (const [name, now, said] of [["04-just-before", "2031-02-14T23:59:59.999Z", null], ["05-last-moment", "2031-02-28T23:59:59.999Z", "From March 1, 2031"], ["06-day-1", "2031-03-01T00:00:00.000Z", "Since March 1, 2031"]] as const) {
    const freePlan = freePlanNotice({ APP_ENV: "local", FREE_PLAN_SIMULATION: `2031-03-01T00:00:00Z@${now}` } as Env) ?? undefined;
    await page.route("**/api/sign-in-methods", (route) => route.fulfill({ json: { google: true, freePlan } }));
    await page.goto(ui);
    await page.getByRole("button", { name: "Continue with Google" }).waitFor();
    await signUp();
    await check(`${name.slice(3)}: ${said ?? "nothing"}`, async () => (await create.isVisible()) && (said ? await page.getByText(said).isVisible() : (await heading.count()) === 0));
    await settle(page);
    await shot(name);
    await page.unroute("**/api/sign-in-methods");
  }
  await check("Google and everyone else heard nothing more", () => [...google.blocked].every((host) => !/google/.test(host)));
}) satisfies Journey;
