// subscription-yearly (FAC-176): paying by the year in Settings > Usage, against the simulated Creem. Demo A, on a desktop:
// chooses the interval with the keyboard, leaves the page of a year and can open no other for any plan or interval, pays
// for a year of Pro that is confirmed late, twice and out of date, renews it, and cancels at its end. Demo B, on a phone: a
// year of Plus that ends in a minute, already cancelled, back to Free by the clock alone, and then a month. The limits count by
// the month all along. What is the same as with a month is in subscription.ts.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance.
import type { Page } from "playwright-core";
import { creemSubscription, postCreemEvent, SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { isCreem } from "../../../../qa/video/fake-creem";
import { addMonths } from "../../../../worker/plans";
import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";

export default (async (ctx) => {
  const { page, pageAs, api, apiAs, ui, d1, step, check, shot, aria, note } = ctx;
  const phone = await pageAs(1), apiB = apiAs(1);
  await phone.setViewportSize({ width: 390, height: 844 });
  const asked: string[] = [];
  for (const p of [page, phone]) await p.context().route((url) => isCreem(url.hostname), (route) => (asked.push(route.request().url()), route.abort()));

  const block = (p: Page) => p.getByRole("region", { name: "Usage" }).locator("[data-option=subscription]");
  const says = (p: Page, text: string | RegExp) => block(p).getByText(text).first().isVisible();
  const button = (p: Page, name: string) => block(p).getByRole("button", { name, exact: true });
  const every = (p: Page, name: "monthly" | "yearly") => block(p).getByRole("radio", { name });
  const chosen = async (p: Page, name: "monthly" | "yearly") => (await every(p, name).getAttribute("aria-checked")) === "true";
  const usage = async (p: Page) => {
    await p.goto(`${ui}/settings/usage`);
    await block(p).getByRole("heading", { name: "Subscription" }).waitFor();
  };
  const paying = (p: Page) => p.getByRole("heading", { name: "Simulated payment" }).waitFor();
  const state = (who = api) => who.get("/payments/subscription");
  const creem = async (fields: Record<string, string>) => {
    const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
    if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
  };
  const pageId = (address: string) => new URL(address).pathname.split("/").at(-1)!;
  const ALL = [["plus", "month"], ["plus", "year"], ["pro", "month"], ["pro", "year"]] as const;
  /** Which of the four ways to pay are refused with a 409. */
  const refused = async (who = api) => {
    const answers = await Promise.all(ALL.map(([plan, each]) => who.send("POST", "/payments/checkout", { plan, every: each }).then(() => null, (e: Error) => (e.message.includes("→ 409") ? `${plan} ${each}` : e.message))));
    return answers.filter(Boolean).join();
  };
  const NONE = ALL.map((way) => way.join(" ")).join();
  const date = (at: number | string) => new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric" }).format(new Date(at));
  const limits = async (who = api) => (await who.get("/usage/summary")).plan as { id: string; resetsAt: string; limits: { meter: string; max: number }[] };
  const linksOf = async (who = api) => (await limits(who)).limits.find((l) => l.meter === "links")!.max;

  await step("Demo A is on Free: paid by the month unless they choose the year, with the keyboard");
  await usage(page);
  await check("Monthly is chosen, and the limits don't depend on it", async () => (await chosen(page, "monthly")) && (await says(page, /limits are the same, and start over every month/)) && (await says(page, /^Paid every month until you cancel/)));
  await every(page, "monthly").focus();
  await page.keyboard.press("ArrowRight");
  await check("The arrow goes to Yearly", () => every(page, "yearly").evaluate((el) => el === document.activeElement));
  await page.keyboard.press("Space");
  await check("Yearly is chosen, and it says so", async () => (await chosen(page, "yearly")) && !(await chosen(page, "monthly")) && (await says(page, /^Paid once a year until you cancel/)));
  await check("What a year of each plan costs, and what it saves against 12 months", async () => (await says(page, "USD 50 a year")) && (await says(page, "12 monthly payments would be USD 60: you save USD 10 (2 months).")) && (await says(page, "USD 100 a year")) && (await says(page, "12 monthly payments would be USD 120: you save USD 20 (2 months).")) && !/USD\s\d+ a month|\$|Creem/.test(await block(page).innerText()));
  await widthSweep(ctx, "01-yearly-chosen");
  await aria("01-yearly-chosen");

  await step("The page of a year of Plus, left without paying: no other can be opened, for any plan or interval");
  await button(page, "Choose Plus").click();
  await paying(page);
  await check("It sells a year, for that total", async () => (await page.getByText("Linklog Plus, every year.").isVisible()) && (await page.getByText("Total today: USD 50, for a year. Then USD 50 every year until you cancel. 12 monthly payments would be USD 60: a year saves USD 10.").isVisible()));
  await shot("02-simulated-year");
  const first = pageId(page.url());
  await page.getByRole("link", { name: "Leave without paying" }).click();
  await check("Usage says what was left", () => says(page, /^You started a payment of USD\s50 for Plus, paid yearly, that isn’t confirmed/));
  await check("Nothing else can be chosen", async () => (await button(page, "Choose Pro").count()) === 0 && (await block(page).getByRole("radio").count()) === 0);
  await check("API: only a year of Plus is not refused", async () => (await refused()) === "plus month,pro month,pro year");
  await widthSweep(ctx, "03-year-left-open");
  await page.reload();
  await button(page, "Continue to payment").click();
  await paying(page);
  await check("Continuing opens the same page, also after a reload", () => pageId(page.url()) === first);

  await step("Once it expired, a year of Pro: the payment is confirmed late");
  await creem({ action: "expire", id: first });
  await usage(page);
  await every(page, "yearly").click();
  await button(page, "Choose Pro").click();
  await paying(page);
  const sale = page.url(), sold = pageId(sale).replace("ch_", "sub_");
  await page.getByRole("button", { name: "Pay, and confirm later" }).click();
  await check("Back on Usage, waiting, with nothing to pay", async () => page.url() === `${ui}/settings/usage` && (await says(page, /Waiting for the payment to be confirmed/)) && (await says(page, /^The payment of USD\s100 for Pro, paid yearly, hasn’t been confirmed yet/)) && (await button(page, "Continue to payment").count()) === 0);
  await check("API: Free, and every way to pay is refused", async () => (await state()).plan === "free" && (await refused()) === NONE);
  await creem({ action: "next" });
  await creem({ action: "next" });
  await check("Pro, paid yearly, with the day it renews next year", async () => (await block(page).getByText("Pro, paid yearly", { exact: true }).isVisible()) && (await says(page, new RegExp(`^Renews on ${date((await state()).endsAt)}, `))));
  const { started_at: started, ends_at: ends } = d1("SELECT started_at,ends_at FROM user_plans")[0] as { started_at: number; ends_at: number };
  await check("D1: exactly a year", () => ends === addMonths(started, 12));
  await check("API: the limits of Pro, that start over in a month", async () => { const l = await limits(); return l.id === "pro" && (await linksOf()) === 2500 && Date.parse(l.resetsAt) === addMonths(started, 1); });
  await check("Usage shows them, and the month they start over", async () => (await page.getByRole("heading", { name: "Your plan: Pro" }).isVisible()) && (await page.getByText(/^Monthly limits start over on /).isVisible()));
  await check("API: every way to pay is refused", async () => (await refused()) === NONE);
  await widthSweep(ctx, "04-pro-yearly");

  await step("The same payment again, and a renewal: a repeated one adds nothing, the renewal adds a year");
  const sub = creemSubscription(sale, { subscriptionId: sold }), paid = sub.paid(started, { start: started, end: ends });
  await check("Both are accepted", async () => (await postCreemEvent(ui, paid)).status === 200 && (await postCreemEvent(ui, paid)).status === 200);
  await check("D1: one period, the same end", () => d1("SELECT 1 FROM payment_periods").length === 1 && d1("SELECT ends_at FROM user_plans")[0]!.ends_at === ends);
  // The simulator renews nothing before the paid year ends, so the payment comes signed by hand.
  await postCreemEvent(ui, sub.paid(Date.now(), { start: ends, end: addMonths(ends, 12) }));
  await page.reload();
  await check("It renews a year later", () => says(page, new RegExp(`^Renews on ${date(addMonths(ends, 12))}, `)));
  await check("The month of the limits goes on as it was", async () => Date.parse((await limits()).resetsAt) === addMonths(started, 1));

  await step("Demo A cancels: Pro stays until the end of what was paid for");
  await button(page, "Cancel subscription").click();
  const dialog = page.getByRole("alertdialog", { name: "Cancel your subscription?" });
  await check("The dialog says until when, with the year", () => dialog.getByText(new RegExp(`You keep Pro until ${date(addMonths(ends, 12))}, .* then your account is on Free`)).isVisible());
  await widthSweep(ctx, "05-cancel-dialog");
  await dialog.getByRole("button", { name: "Cancel subscription" }).click();
  await check("Usage says it ends, and offers nothing", async () => (await block(page).getByText("Pro, paid yearly", { exact: true }).isVisible()) && (await says(page, new RegExp(`^Ends on ${date(addMonths(ends, 12))}, .*It won’t renew`))) && (await block(page).getByRole("button").count()) === 0);
  await check("API: Pro, and every way to pay is refused", async () => (await state()).plan === "pro" && (await refused()) === NONE);
  await postCreemEvent(ui, sub.is("active", started, { start: started, end: ends }));
  await check("A late event that calls it active changes nothing", async () => (await state()).subscription.status === "scheduled_cancel");
  await widthSweep(ctx, "06-ends");
  const settled = JSON.stringify(await state());

  await step("Demo B, on a phone: a year of Plus about to end, cancelled");
  await usage(phone);
  await check("Nothing of Demo A's", async () => (await button(phone, "Choose Plus").isVisible()) && (await chosen(phone, "monthly")));
  await every(phone, "yearly").click();
  await settle(phone);
  await shot("07-phone-yearly", phone);
  await button(phone, "Choose Plus").click();
  await paying(phone);
  await phone.getByLabel("The paid year ends in").selectOption("short");
  await phone.getByRole("button", { name: "Pay", exact: true }).click();
  await check("Plus, paid yearly", async () => (await block(phone).getByText("Plus, paid yearly", { exact: true }).isVisible()) && (await says(phone, /^Renews on /)));
  await check("API: the last month of that year, with one month of Plus", async () => { const l = await limits(apiB); return l.id === "plus" && (await linksOf(apiB)) === 1000 && l.resetsAt === (await state(apiB)).endsAt; });
  await button(phone, "Cancel subscription").click();
  await phone.getByRole("alertdialog").getByRole("button", { name: "Cancel subscription" }).click();
  await check("It ends, and can't be bought again before", async () => (await says(phone, /^Ends on /)) && (await refused(apiB)) === NONE);
  await settle(phone);
  await shot("08-phone-ends", phone);

  await step("The year ends with the clock alone: Free, and a month can be chosen");
  await check("API: Free, with no event", async () => (await state(apiB)).plan === "free", { timeout: 75_000 });
  await check("API: the limits of Free", async () => (await limits(apiB)).id === "free" && (await linksOf(apiB)) === 100);
  await phone.reload();
  // Until Creem says that it is over nothing is on sale, and it was cancelled already.
  await check("Usage waits for the end to be confirmed, and offers nothing, not even to cancel again", async () => (await says(phone, /^Your plan ended\. You can choose one again once it’s confirmed that your last subscription is over\.$/)) && (await says(phone, /^Waiting for the end of your last subscription/)) && (await block(phone).getByRole("button").count()) === 0);
  await settle(phone);
  await shot("08b-phone-waits", phone);
  await creem({ action: "end", id: d1("SELECT s.id FROM payment_subscriptions s JOIN \"user\" u ON u.id=s.user_id WHERE u.email='demo-b@linklog.test'")[0]!.id as string });
  await phone.reload();
  await button(phone, "Choose Plus").click();
  await paying(phone);
  await check("A month this time", async () => (await phone.getByText("Linklog Plus, every month.").isVisible()) && (await phone.getByText("Total today: USD 5, for a month.").isVisible()));
  await phone.getByRole("button", { name: "Pay", exact: true }).click();
  await check("Plus, paid monthly", () => block(phone).getByText("Plus, paid monthly", { exact: true }).isVisible());
  await check("API: it ends in a month", async () => { const row = d1("SELECT started_at,ends_at FROM user_plans WHERE user_id=(SELECT id FROM \"user\" WHERE email='demo-b@linklog.test')")[0] as { started_at: number; ends_at: number }; return row.ends_at === addMonths(row.started_at, 1); });
  await settle(phone);
  await shot("09-phone-monthly", phone);

  await step("Demo A was not touched, and no page asked for a Creem host");
  await check("API: the same as before", async () => JSON.stringify(await state()) === settled);
  await check("No Creem host", () => asked.length === 0);
  await note("10-rows", { plans: d1("SELECT plan,started_at,ends_at FROM user_plans"), subscriptions: d1("SELECT plan,every,status FROM payment_subscriptions"), periods: d1("SELECT starts_at,ends_at FROM payment_periods"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type") });
}) satisfies Journey;
