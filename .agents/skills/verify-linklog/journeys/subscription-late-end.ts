// subscription-late-end (FAC-176): what someone sees who chose to pay by the other interval and leaves Settings > Usage open
// when their time ends. The end is told many hours later, as `subscription.expired`. The browser's clock is
// moved on, an hour at a time; the server's isn't. Demo A, on a desktop: a month to a year. Demo B, on a phone: a year to a
// month, Creem doesn't answer the first times it is asked. Neither page is reloaded.
// Start with: V up --ops --var PLAN_LIMITS=1, where the server takes feedback, and without --ops, where there is nowhere
// to ask for help. Use a fresh instance.
import type { Page } from "playwright-core";
import { creemSubscription, postCreemEvent, SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { isCreem } from "../../../../qa/video/fake-creem";
import type { Journey } from "../scripts/journey";
import { settle } from "../scripts/helpers";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const LATE = "The payment provider hasn’t confirmed it yet. Waiting for it keeps you from being charged twice.";

export default (async (ctx) => {
  const { page, pageAs, api, apiAs, ui, d1, step, check, shot, note } = ctx;
  const phone = await pageAs(1), apiB = apiAs(1);
  await phone.setViewportSize({ width: 390, height: 844 });
  const outside: string[] = [], calls = new Map<Page, string[]>([[page, []], [phone, []]]);
  for (const p of [page, phone]) {
    await p.context().route((url) => isCreem(url.hostname), (route) => (outside.push(route.request().url()), route.abort()));
    p.on("request", (r) => void (r.method() === "POST" && r.url().includes("/api/payments/") && calls.get(p)!.push(new URL(r.url()).pathname.split("/").at(-1)!)));
    await p.clock.install();
  }
  const block = (p: Page) => p.getByRole("region", { name: "Usage" }).locator("[data-option=subscription]");
  const says = (p: Page, text: string | RegExp) => block(p).getByText(text).first().isVisible();
  const button = (p: Page, name: string) => block(p).getByRole("button", { name, exact: true });
  const buttons = async (p: Page) => (await block(p).getByRole("button").allInnerTexts()).join();
  const count = (p: Page, call: string) => calls.get(p)!.filter((c) => c === call).length;
  const creem = async (fields: Record<string, string>) => {
    const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
    if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
  };
  const of = (email: string) => `(SELECT id FROM "user" WHERE email='${email}')`;
  const subscription = (email: string) => d1(`SELECT id FROM payment_subscriptions WHERE user_id=${of(email)}`)[0]!.id as string;
  const refused = async (who: typeof api, code: string) => (await Promise.all(["month", "year"].map((every) => who.send("POST", "/payments/checkout", { plan: "plus", every }).then(() => "opened", (e: Error) => e.message)))).every((m) => m.includes("→ 409") && m.includes(code));
  const A = { p: page, who: api, email: "demo-a@linklog.test", plan: "Plus", now: "month", next: "year" }, B = { p: phone, who: apiB, email: "demo-b@linklog.test", plan: "Pro", now: "year", next: "month" };

  await step("Both pay for a period that ends in a minute, and choose the other interval");
  for (const { p, plan, now, next } of [A, B]) {
    await p.goto(`${ui}/settings/usage`);
    if (now === "year") await block(p).getByRole("radio", { name: "yearly" }).click();
    await button(p, `Choose ${plan}`).click();
    await p.getByLabel(`The paid ${now} ends in`).selectOption("short");
    await p.getByRole("button", { name: "Pay", exact: true }).click();
    await button(p, `Switch to ${next}ly`).click();
    await p.getByRole("alertdialog").getByRole("button", { name: `Switch to ${next}ly` }).click();
    await check(`${plan}: it ends, and the ${next} is paid by hand`, () => says(p, /^Ends on .*\. It won’t renew\.$/));
  }

  await step("It ends with the pages open");
  const waits = (plan: string, next: string) => new RegExp(`^Your plan ended\\. You can pay for ${plan}, paid ${next}ly, once it’s confirmed that your last subscription is over\\.$`);
  for (const { p, plan, next } of [A, B]) await check(`${plan}: the page says so by itself, and has nothing to press`, async () => (await says(p, waits(plan, next))) && (await says(p, /^Waiting for the end of your last subscription/)) && (await buttons(p)) === "", { timeout: 90_000 });
  await settle(page);
  await shot("01-just-ended");

  await step("13 hours go by in the browser, with nothing heard");
  for (const { p, plan, next, who } of [A, B]) {
    await p.clock.fastForward(MINUTE + 1000);
    for (let hour = 1; hour <= 13; hour++) {
      await p.clock.fastForward(HOUR);
      if (hour % 6 === 1) await check(`${plan}, ${hour} h: the same, and only "Check again" to press`, async () => (await says(p, waits(plan, next))) && (await says(p, LATE)) && (await buttons(p)) === "Check again" && refused(who, "already-subscribed"));
    }
    await check(`${plan}: no page asked for a payment page`, () => count(p, "checkout") === 1);
  }
  await settle(page);
  await shot("02-13-hours");
  await settle(phone);
  await shot("03-phone-13-hours", phone);
  await button(page, "Check again").click();
  await check("Check again: it looks for another minute, and offers nothing", async () => (await says(page, /^Waiting for the end/)) && (await says(page, waits("Plus", "year"))) && (await block(page).getByRole("button", { name: /Choose/ }).count()) === 0);
  await page.clock.fastForward(MINUTE + 1000);
  const takesFeedback = await api.get("/feedback").then(() => true, () => false), help = /^If checking again doesn’t help, send feedback and let us email you, so that someone can find your subscription\.$/;
  const asks = async (p: Page) => (await says(p, LATE)) && (await block(p).getByText(help).count()) === (takesFeedback ? 1 : 0) && (await buttons(p)) === (takesFeedback ? "Check again,send feedback" : "Check again");
  await check(`And then it says again that it isn't confirmed, ${takesFeedback ? "and where to ask for help, once" : "with nowhere to ask for help"}`, () => asks(page));
  await button(phone, "Check again").click();
  await check("Phone: another minute, without that", async () => (await says(phone, /^Waiting for the end/)) && (await buttons(phone)) === "");
  await phone.clock.fastForward(MINUTE + 1000);
  await check("Phone: the same as on the desktop", () => asks(phone));
  await settle(page);
  await shot("03b-help");
  await settle(phone);
  await shot("03c-phone-help", phone);
  if (takesFeedback) {
    for (const p of [page, phone]) {
      await button(p, "send feedback").click();
      await check("It opens the private form, with the keyboard at its title", async () => new URL(p.url()).pathname === "/settings/feedback" && (await p.getByLabel("Message").isVisible()) && (await p.evaluate(() => document.activeElement?.textContent)) === "Send feedback");
      if (p === phone) await p.goBack();
      else await p.getByRole("navigation").getByRole("button", { name: "Usage", exact: true }).click();
      await says(p, /^Waiting for the end/);
      await p.clock.fastForward(MINUTE + 1000);
      await check("Back in Usage it only offers to check again", async () => (await says(p, LATE)) && (await buttons(p)) === "Check again");
    }
  }
  await check("Nothing was cancelled or paid for meanwhile", () => [page, phone].every((p) => count(p, "cancel") === 0 && count(p, "checkout") === 1));

  /** Creem doesn't answer the next `times` it is asked from a page. */
  const silent = (p: Page, times: number) => p.route("**/api/payments/check", (route) => route.fulfill({ status: 502, json: { error: "It couldn't be checked that your last subscription is over. Try again.", code: "payments-unavailable" } }), { times });

  await step("Demo A: the end is told as subscription.expired just before another minute of looking is over, and Creem fails twice");
  // Its answer first: one that comes after the end would already confirm it.
  await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/payments/check")), button(page, "Check again").click()]);
  await says(page, /^Waiting for the end/);
  await page.clock.fastForward(45_000);
  await silent(page, 2);
  await creem({ action: "end", id: subscription(A.email) });
  await check("D1: what arrived", () => d1("SELECT type FROM payment_events ORDER BY rowid DESC LIMIT 1")[0]!.type === "subscription.expired");
  await page.clock.fastForward(4000);
  await check("It says that it couldn't be checked", () => block(page).getByRole("alert").filter({ hasText: "couldn't be checked" }).isVisible());
  for (let i = 0; i < 3; i++) await page.clock.fastForward(10_000);
  await check("Left alone, it asks again: the plans, with the year set, and nothing charged", async () => (await says(page, /^Your plan ended and nothing was charged\. Pay for Plus below to go on, yearly as you chose/)) && (await block(page).getByRole("radio", { name: "yearly" }).isChecked()));
  await settle(page);
  await shot("04-on-offer");
  const old = subscription(A.email), { ends_at: ended } = d1("SELECT ends_at FROM payment_periods WHERE subscription_id=?", old)[0] as { ends_at: number };
  await button(page, "Choose Plus").click();
  await page.getByText("Total today: USD 50, for a year.").waitFor();

  await step("Demo A leaves that page unpaid, and Creem tells late of another charge of the old one, also over");
  const left = page.url();
  await page.goto(`${ui}/settings/usage`);
  await button(page, "Continue to payment").waitFor();
  await postCreemEvent(ui, creemSubscription(left, { subscriptionId: old }).paid(ended, { start: ended, end: ended + 1000 }));
  await check("API: its end isn't confirmed any more, and the page is still open", async () => { const s = await api.get("/payments/subscription"); return s.settling === true && s.checkout.open === true; });
  await page.clock.fastForward(31_000);
  const before = count(page, "check");
  for (let i = 0; i < 9; i++) await page.clock.fastForward(10_000), await page.waitForTimeout(200);
  const first = count(page, "check") - before;
  for (let i = 0; i < 24; i++) await page.clock.fastForward(10_000), await page.waitForTimeout(200);
  const later = count(page, "check") - before - first;
  await note("04b-asked", { firstMinuteAndHalf: first, next4Minutes: later });
  await check("Left alone, it has Creem asked for a minute, and then no more", () => first >= 3 && first <= 8 && later === 0);
  await check("The page left open is still the only thing on offer", async () => (await buttons(page)) === "Continue to payment,Check again");
  await button(page, "Check again").click();
  await page.waitForTimeout(500);
  for (let i = 0; i < 8; i++) await page.clock.fastForward(10_000), await page.waitForTimeout(200);
  const again = count(page, "check") - before - first - later;
  for (let i = 0; i < 12; i++) await page.clock.fastForward(10_000), await page.waitForTimeout(200);
  await check("Check again gives it another minute, and no more", () => again >= 3 && again <= 8 && count(page, "check") === before + first + later + again);
  await button(page, "Continue to payment").click();
  await page.getByText("Total today: USD 50, for a year.").waitFor();
  await page.getByRole("button", { name: "Pay", exact: true }).click();
  await check("Paid once, by hand: Plus by the year", async () => (await block(page).getByText("Plus, paid yearly", { exact: true }).isVisible()) && d1(`SELECT 1 FROM payment_periods WHERE subscription_id IN (SELECT id FROM payment_subscriptions WHERE user_id=${of(A.email)})`).length === 3);

  await step("Demo B: the same, but Creem doesn't answer for most of a minute");
  await silent(phone, 8);
  await creem({ action: "end", id: subscription(B.email) });
  await phone.clock.fastForward(31_000);
  await check("It says so, and nothing is on offer", async () => (await block(phone).getByRole("alert").filter({ hasText: "couldn't be checked" }).isVisible()) && (await block(phone).getByRole("button", { name: /Choose/ }).count()) === 0);
  await settle(phone);
  await shot("05-phone-no-answer", phone);
  // It looks every 10 seconds for a minute, and "Check again" near its end starts another one.
  for (let i = 0; i < 4; i++) await phone.clock.fastForward(10_000), await phone.waitForTimeout(200);
  await button(phone, "Check again").click();
  await phone.waitForTimeout(500);
  for (let i = 0; i < 5; i++) await phone.clock.fastForward(10_000), await phone.waitForTimeout(200);
  await check("Left alone, it asks again and puts the month on offer", async () => (await says(phone, /^Your plan ended and nothing was charged\. Pay for Pro below to go on, monthly as you chose/)) && (await block(phone).getByRole("radio", { name: "monthly" }).isChecked()) && !(await says(phone, /couldn't be checked/)));
  await settle(phone);
  await shot("06-phone-on-offer", phone);
  await button(phone, "Choose Pro").click();
  await phone.getByText("Total today: USD 10, for a month.").waitFor();
  await phone.getByRole("button", { name: "Pay", exact: true }).click();
  await check("Paid once, by hand: Pro by the month", async () => (await block(phone).getByText("Pro, paid monthly", { exact: true }).isVisible()) && d1(`SELECT 1 FROM payment_periods WHERE subscription_id IN (SELECT id FROM payment_subscriptions WHERE user_id=${of(B.email)})`).length === 2);

  await step("One page each before and one after, and nobody asked for a Creem host");
  await check("Two payment pages each", () => d1("SELECT 1 FROM payment_subscriptions").length === 4 && count(page, "checkout") === 3 && count(phone, "checkout") === 2);
  await check("No Creem host, and no alert", () => outside.length === 0 && d1("SELECT 1 FROM alerts").length === 0);
  await note("07-rows", { calls: { desktop: calls.get(page), phone: calls.get(phone) }, subscriptions: d1("SELECT plan,every,status,asked_every,confirmed_end FROM payment_subscriptions"), periods: d1("SELECT starts_at,ends_at FROM payment_periods ORDER BY starts_at"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type") });
}) satisfies Journey;
