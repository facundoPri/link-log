// subscription-interval (FAC-176): moving a live plan between the month and the year, by paying again once what was paid for
// ends, against the simulated Creem. Demo A, on a desktop: a month of Plus that ends in a minute, told to go on by the year. It
// isn't charged: the plan ends, nothing is on sale until Creem confirms it, and then they pay for the year by hand. With
// that year: the dialog, an error, the late confirmation, another tab, choosing again, the cancellation taken back at Creem,
// and cancelling. Demo B, on a phone: a year of Pro to a month, paid by hand; then a month that was charged again
// at Creem without a word, which opens no page and is kept whole. Each says the date, what is paid by hand and that it is
// Free otherwise, and the simulator charges nothing by itself.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance.
import type { Page } from "playwright-core";
import { SIMULATOR_PATH } from "../../../../qa/video/creem-events";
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
  const usage = async (p: Page) => {
    await p.goto(`${ui}/settings/usage`);
    await block(p).getByRole("heading", { name: "Subscription" }).waitFor();
  };
  const state = (who = api) => who.get("/payments/subscription");
  const creem = async (...actions: Record<string, string>[]) => {
    for (const fields of actions) {
      const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
      if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
    }
  };
  /** What the simulator charged for each subscription, and what it charges next. */
  const charged = async () => [...(await (await fetch(ui + SIMULATOR_PATH)).text()).matchAll(/Charged: (.*)/g)].map(([, line]) => line!.replace(/ on [^,<]*?Z/g, ""));
  /** Pays on the page that choosing `plan` opens. */
  const buy = async (p: Page, plan: "Plus" | "Pro", every: "month" | "year", ends: "short" | "full" = "short") => {
    await button(p, `Choose ${plan}`).click();
    await p.getByText(`Linklog ${plan}, every ${every}.`).waitFor();
    await p.getByLabel(`The paid ${every} ends in`).selectOption(ends);
    await p.getByRole("button", { name: "Pay", exact: true }).click();
    await block(p).getByText(`${plan}, paid ${every}ly`, { exact: true }).waitFor();
  };
  const dialog = (p: Page, every: "monthly" | "yearly") => p.getByRole("alertdialog", { name: `Pay ${every} from the next period?` });
  const day = (at: number) => new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric" }).format(at);
  /** Whether the dialog says that nothing is charged now, until when the plan is kept, what to pay by hand and what happens otherwise. */
  const tells = async (p: Page, plan: string, every: "monthly" | "yearly", ends: number, pays: string) => {
    const text = (await dialog(p, every).innerText()).replace(/\s+/g, " ");
    return text.includes(`Nothing is charged now. You keep ${plan} until ${day(ends)}, `) && text.includes(`From that date, as soon as the end is confirmed, you pay by hand: come back here and pay ${pays}`) && text.includes("If you don’t pay, your account goes to Free on that date. Nothing you saved is deleted") && text.includes("not take back that your plan ends then") && !/\$|%|Creem/.test(text);
  };
  const change = async (p: Page, every: "monthly" | "yearly") => {
    await button(p, `Switch to ${every}`).click();
    await dialog(p, every).getByRole("button", { name: `Switch to ${every}` }).click();
  };
  const of = (email: string) => `(SELECT id FROM "user" WHERE email='${email}')`;
  const plan = (email: string) => d1(`SELECT plan,started_at,ends_at FROM user_plans WHERE user_id=${of(email)}`)[0] as { plan: string; started_at: number; ends_at: number };
  /** The subscriptions, the first one bought first. */
  const subscriptions = (email: string) => d1(`SELECT s.id FROM payment_subscriptions s JOIN payment_periods p ON p.subscription_id=s.id WHERE s.user_id=${of(email)} GROUP BY s.id ORDER BY min(p.starts_at)`).map((r) => r.id as string);
  const periods = (email: string) => d1(`SELECT starts_at,ends_at FROM payment_periods WHERE subscription_id IN (SELECT id FROM payment_subscriptions WHERE user_id=${of(email)}) ORDER BY starts_at`) as { starts_at: number; ends_at: number }[];
  const A = "demo-a@linklog.test", B = "demo-b@linklog.test";
  const refused = async (who: typeof api, code: string) => (await Promise.all(["month", "year"].map((every) => who.send("POST", "/payments/checkout", { plan: "plus", every }).then(() => "opened", (e: Error) => e.message)))).every((m) => m.includes("→ 409") && m.includes(code));
  const links = async () => {
    const { plan } = await api.get("/usage/summary"), { used, max } = plan.limits.find((l: { meter: string }) => l.meter === "links");
    return JSON.stringify([used, max, plan.resetsAt]);
  };

  await step("Demo A pays for a month of Plus that ends in a minute, and chooses to go on by the year");
  await usage(page);
  await buy(page, "Plus", "month");
  const bought = plan(A), used = await links();
  await check("The month under way, and the same one next", async () => (await says(page, /^Monthly for USD\s5, until /)) && (await says(page, /^Monthly for USD\s5, from /)) && (await says(page, /^Renews on .* for USD\s5\.$/)));
  await button(page, "Switch to yearly").click();
  await check("The dialog: the date, what to pay by hand, and Free without it", () => tells(page, "Plus", "yearly", bought.ends_at, "USD 50 for a year. It then renews every year until you cancel. 12 monthly payments would be USD 60: you save USD 10 (2 months)."));
  await settle(page);
  await shot("00-dialog-yearly");
  await dialog(page, "yearly").getByRole("button", { name: "Switch to yearly" }).click();
  await check("It ends, nothing is charged by itself, and the year is paid from then on", async () => (await says(page, /^Ends on .*\. It won’t renew\.$/)) && (await says(page, /^Yearly for USD\s50, once you pay for it: nothing is charged by itself\. From .*, as soon as that end is confirmed, you can come back here and pay for a year\. If you don’t, your account goes to Free then\./)) && (await button(page, "Choose monthly instead").isVisible()) && (await button(page, "Cancel subscription").count()) === 0);
  await page.reload();
  await check("The same after a reload", async () => (await says(page, /^Yearly for USD\s50, once you pay/)) && (await block(page).getByText("Plus, paid monthly", { exact: true }).isVisible()));
  await check("D1 and API: the plan, its end and the limits are as they were", async () => periods(A).length === 1 && JSON.stringify(plan(A)) === JSON.stringify(bought) && (await links()) === used);
  await check("The simulator took one month, and takes nothing next", async () => (await charged()).join() === "USD 5.");
  await check("API: no page opens while the month runs", () => refused(api, "already-subscribed"));
  await check("The month was still running", () => Date.now() < bought.ends_at);
  await settle(page);
  await shot("01-chosen-yearly");

  await step("Demo B, on a phone, pays for a year of Pro that ends in a minute, and chooses to go on by the month");
  await usage(phone);
  await block(phone).getByRole("radio", { name: "yearly" }).click();
  await buy(phone, "Pro", "year");
  const theirs = plan(B);
  await button(phone, "Switch to monthly").click();
  await check("The dialog says the same about a month", () => tells(phone, "Pro", "monthly", theirs.ends_at, "USD 10 for a month. It then renews every month until you cancel. 12 monthly payments are USD 120, which is USD 20 more than a year."));
  await settle(phone);
  await shot("02-phone-dialog", phone);
  await dialog(phone, "monthly").getByRole("button", { name: "Switch to monthly" }).click();
  await check("It ends, and the month is paid from then on", async () => (await says(phone, /^Ends on /)) && (await says(phone, /^Monthly for USD\s10, once you pay for it/)));
  await settle(phone);
  await shot("03-phone-chosen-monthly", phone);
  await check("The year was still running", () => Date.now() < theirs.ends_at);

  await step("The month ends with the clock: Free, and nothing on sale until Creem says that it is over");
  await check("API: Demo A on Free, with no event", async () => (await state()).plan === "free", { timeout: 75_000 });
  await check("The page left open notices by itself, and waits for the end to be confirmed", async () => (await says(page, /^Your plan ended\. You can pay for Plus, paid yearly, once it’s confirmed/)) && (await says(page, /Waiting for the end of your last subscription/)) && (await block(page).getByRole("button").count()) === 0);
  await check("API: no page opens", () => refused(api, "already-subscribed"));
  await widthSweep(ctx, "04-waiting-for-the-end");
  await page.route("**/api/payments/check", (route) => route.fulfill({ status: 502, json: { error: "It couldn't be checked that your last subscription is over. Try again.", code: "payments-unavailable" } }));
  const [first] = subscriptions(A);
  await creem({ action: "end", id: first! });
  await check("The signed end isn't enough: Creem has to answer, and it says why", async () => (await state()).settling === true && (await block(page).getByRole("alert").filter({ hasText: "couldn't be checked" }).isVisible()) && (await button(page, "Choose Plus").count()) === 0, { timeout: 20_000 });
  await settle(page);
  await shot("05-creem-does-not-answer");
  await page.unroute("**/api/payments/check");
  await button(page, "Check again").click();
  await check("Then the plans, with the year already set, and nothing charged", async () => (await says(page, /^Your plan ended and nothing was charged\. Pay for Plus below to go on, yearly as you chose/)) && (await block(page).getByRole("radio", { name: "yearly" }).isChecked()) && (await button(page, "Choose Plus").isVisible()));
  await widthSweep(ctx, "06-pay-by-hand");
  await aria("06-pay-by-hand");
  await check("The simulator took nothing more", async () => (await charged())[0] === "USD 5.");
  await buy(page, "Plus", "year", "full");
  await check("Plus by the year, from the day it was paid", () => { const [month, year, more] = periods(A); return !more && year!.starts_at >= month!.ends_at && year!.ends_at === addMonths(year!.starts_at, 12) && plan(A).ends_at === year!.ends_at && subscriptions(A).length === 2; });
  await check("Each was charged once", async () => (await charged()).filter((line) => /USD 50?\b(?!0)/.test(line)).join(" ") === "USD 5. USD 50. Next charge: USD 50.");
  await settle(page);
  await shot("07-paid-yearly");

  await step("The phone's year ended too: it pays for a month by hand");
  await check("API: Demo B on Free", async () => (await state(apiB)).plan === "free", { timeout: 75_000 });
  await creem({ action: "end", id: subscriptions(B)[0]! });
  await phone.reload();
  await check("The month is already set", async () => (await says(phone, /^Your plan ended and nothing was charged\. Pay for Pro below to go on, monthly as you chose/)) && (await block(phone).getByRole("radio", { name: "monthly" }).isChecked()));
  await settle(phone);
  await shot("08-phone-pay-by-hand", phone);
  await buy(phone, "Pro", "month");
  const month = periods(B)[1]!;

  await step("This time Creem renews that month and says nothing: taken back in its portal, charged, and only then cancelled");
  await change(phone, "yearly");
  await check("It ends, and the year is paid from then on", () => says(phone, /^Yearly for USD\s100, once you pay for it/));
  await check("The month was still running", () => Date.now() < month.ends_at);
  const [, second] = subscriptions(B);
  await creem({ action: "hold" }, { action: "resume", id: second! });

  await step("Meanwhile, with a year paid, Demo A reads what changing to a month does, and keeps the year");
  await button(page, "Switch to monthly").focus();
  await page.keyboard.press("Enter");
  await check("The dialog", () => tells(page, "Plus", "monthly", plan(A).ends_at, "USD 5 for a month. It then renews every month until you cancel. 12 monthly payments are USD 60, which is USD 10 more than a year."));
  await widthSweep(ctx, "09-change-dialog");
  await aria("09-change-dialog");
  await dialog(page, "monthly").getByRole("button", { name: "Keep yearly" }).click();
  await check("The keyboard is back on the button", () => button(page, "Switch to monthly").evaluate((el) => el === document.activeElement));
  await check("API: nothing was chosen", async () => { const s = await state(); return s.subscription.status === "active" && s.interval.chosen === null; });

  await step("On the phone, the month is over and Creem only says that it is cancelled: the payment it took is still to be heard of");
  await check("API: Demo B on Free", async () => (await state(apiB)).plan === "free", { timeout: 75_000 });
  await creem({ action: "renew", id: second! }, { action: "end", id: second! }, { action: "last" });
  await phone.reload();
  await check("Nothing is on sale", async () => (await state(apiB)).settling === true && (await says(phone, /^Your plan ended\. You can pay for Pro, paid yearly, once it’s confirmed/)) && (await says(phone, /Waiting for the end/)) && (await block(phone).getByRole("button").count()) === 0);
  await check("API: no page opens, for any interval", () => refused(apiB, "not-over"));
  await settle(phone);
  await shot("10-phone-not-over", phone);
  await creem({ action: "next" }, { action: "next" });
  await check("The month it took is kept whole, without a reload", async () => (await says(phone, /^Ends on .*It won’t renew\. You can choose a plan again once that end is confirmed\.$/)) && plan(B).ends_at === addMonths(month.ends_at, 1));
  await check("No page was opened for a year meanwhile", () => subscriptions(B).length === 2 && d1("SELECT 1 FROM payment_checkouts").length === 0);
  await settle(phone);
  await shot("11-phone-month-kept", phone);

  await step("The provider fails: it says so in the dialog, and trying again works; it is confirmed late");
  await page.route("**/api/payments/interval", (route) => route.fulfill({ status: 502, json: { error: "The change wasn't confirmed. Try again.", code: "payments-unavailable" } }));
  await change(page, "monthly");
  await check("The error, with the button ready, and no promise that nothing was done", async () => (await dialog(page, "monthly").getByRole("alert").filter({ hasText: "wasn't confirmed" }).isVisible()) && (await dialog(page, "monthly").getByRole("button", { name: "Switch to monthly" }).getAttribute("aria-disabled")) === "false" && (await dialog(page, "monthly").getByRole("button", { name: "Close" }).isVisible()));
  await settle(page);
  await shot("12-change-failed");
  await page.unroute("**/api/payments/interval");
  await creem({ action: "hold" });
  let sent = 0;
  page.on("request", (r) => void (r.url().endsWith("/payments/interval") && sent++));
  await dialog(page, "monthly").getByRole("button", { name: "Switch to monthly" }).dblclick({ force: true }).catch(() => {});
  await check("It waits, and says that it may still renew", async () => (await says(page, /Waiting for the change to be confirmed/)) && (await button(page, "Switching…").getAttribute("aria-disabled")) === "true" && (await says(page, /You asked to pay monthly from then on, and it isn’t confirmed yet: it may still renew yearly for USD\s50\.$/)) && !(await says(page, /Ends on/)));
  await check("A double click asked once", () => sent === 1);
  const tab = await page.context().newPage();
  await usage(tab);
  await check("Another tab says the same", () => says(tab, /You asked to pay monthly from then on, and it isn’t confirmed yet/));
  await widthSweep(ctx, "13-waiting-for-change");
  await creem({ action: "next" });
  await check("Confirmed, without a reload", async () => (await says(page, /^Ends on /)) && (await says(page, /^Monthly for USD\s5, once you pay for it/)) && !(await says(page, /Waiting/)));
  await widthSweep(ctx, "14-chosen-monthly");
  await aria("14-chosen-monthly");

  await step("Another tab chooses the year again: it is still paid by hand");
  await button(tab, "Choose yearly instead").focus();
  await tab.keyboard.press("Enter");
  await check("The year next, and the keyboard is on the block", async () => (await says(tab, /^Yearly for USD\s50, once you pay for it/)) && (await button(tab, "Choose monthly instead").isVisible()) && (await block(tab).evaluate((el) => el === document.activeElement)));
  await check("API: it ends all the same", async () => { const s = await state(); return s.subscription.status === "scheduled_cancel" && s.interval.chosen === "year"; });

  await step("The cancellation is taken back at Creem: it renews as it was, and a page left behind is told");
  await tab.close();
  await creem({ action: "resume", id: subscriptions(A)[1]! });
  await button(page, "Choose yearly instead").click();
  await check("Refused, or already as it is: it shows that it renews by the year", async () => (await says(page, /^Renews on .* for USD\s50\.$/)) && (await says(page, /^Yearly for USD\s50, from /)) && (await button(page, "Switch to monthly").isVisible()) && (await state()).interval.chosen === null);
  await settle(page);
  await shot("15-taken-back");

  await step("Demo A chooses the month with its confirmation held back, and then cancels: the choice goes too");
  const before = JSON.stringify([plan(A), periods(A)]);
  await creem({ action: "hold" });
  await change(page, "monthly");
  await button(page, "Switching…").waitFor();
  await button(page, "Cancel subscription").click();
  const cancelling = page.getByRole("alertdialog", { name: "Cancel your subscription?" });
  await check("The dialog says so", () => cancelling.getByText(/^You won’t be charged again\. It won’t change to monthly either\. You keep Plus until /).isVisible());
  await settle(page);
  await shot("16-cancel-dialog");
  await cancelling.getByRole("button", { name: "Cancel subscription" }).click();
  await cancelling.waitFor({ state: "detached" });
  await creem({ action: "next" }, { action: "next" });
  await check("Only when it ends is left", async () => (await says(page, /^Ends on .*It won’t renew\. You can choose a plan again once that end is confirmed\.$/)) && (await block(page).getByRole("button").count()) === 0 && !/Next period|USD/.test(await block(page).innerText()));
  await widthSweep(ctx, "17-cancelled");
  await check("D1: the same year, nothing given back and nothing more paid", () => JSON.stringify([plan(A), periods(A)]) === before && d1("SELECT 1 FROM payment_events WHERE type LIKE 'refund%'").length === 0);

  await step("No page asked for a Creem host, and nothing was an alert");
  await check("No Creem host", () => asked.length === 0);
  await check("No alert", () => d1("SELECT 1 FROM alerts").length === 0);
  await note("18-rows", { plans: d1("SELECT plan,started_at,ends_at FROM user_plans"), subscriptions: d1("SELECT plan,every,status,asked_every,confirmed_end FROM payment_subscriptions"), periods: d1("SELECT starts_at,ends_at FROM payment_periods ORDER BY starts_at"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type"), charged: await charged() });
}) satisfies Journey;
