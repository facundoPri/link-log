// subscription-interval (FAC-176): changing how often a live plan is paid, from the next period on, against the simulated
// Creem, the only one that can do it. Demo A, on a desktop: a month of Plus that ends in a minute, told to go on by the
// year; it renews that way with nothing more to choose. Then, with that year paid, the change to a month: the dialog, the
// late confirmation, seen from another tab, an error, withdrawing it, and cancelling with it pending, which leaves nothing to renew.
// Demo B, on a phone: a year of Pro, to a month. Each says what is charged and when, in test prices, and the simulator charges
// that and nothing sooner. Choosing charges nothing, gives no time and doesn't touch the limits.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance.
import type { Page } from "playwright-core";
import { creemSubscription, postCreemEvent, SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { FAKE_CREEM_ENV, isCreem } from "../../../../qa/video/fake-creem";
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
  const focused = (p: Page, name: string) => button(p, name).evaluate((el) => el === document.activeElement);
  const usage = async (p: Page) => {
    await p.goto(`${ui}/settings/usage`);
    await block(p).getByRole("heading", { name: "Subscription" }).waitFor();
  };
  const state = (who = api) => who.get("/payments/subscription");
  const creem = async (fields: Record<string, string>) => {
    const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
    if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
  };
  const simulated = async () => (await fetch(ui + SIMULATOR_PATH)).text();
  /** Buys a plan for a period that ends in a minute, and gives the address of the payment page. */
  const buyShort = async (p: Page, plan: "Plus" | "Pro", every: "month" | "year") => {
    await usage(p);
    if (every === "year") await block(p).getByRole("radio", { name: "yearly" }).click();
    await button(p, `Choose ${plan}`).click();
    await p.getByLabel(`The paid ${every} ends in`).selectOption("short");
    const address = p.url();
    await p.getByRole("button", { name: "Pay", exact: true }).click();
    await block(p).getByText(`${plan}, paid ${every}ly`, { exact: true }).waitFor();
    return address;
  };
  /** What the simulator charged for each subscription, in the order they were bought, and what it charges next. */
  const charged = async () => [...(await simulated()).matchAll(/Charged: (.*)/g)].map(([, line]) => line!.replace(/ on [^,<]*?Z/g, ""));
  const dialog = (p: Page, every: "monthly" | "yearly") => p.getByRole("alertdialog", { name: `Pay ${every} from the next period?` });
  /** Whether the dialog says that nothing is charged now, what is kept, and from which day what is paid. */
  const tells = async (p: Page, every: "monthly" | "yearly", kept: "month" | "year", ends: number, pays: string) => {
    const text = (await dialog(p, every).innerText()).replace(/\s+/g, " "), day = new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric" }).format(ends);
    return text.includes(`Nothing is charged now, and you keep the ${kept} you already paid for. On ${day}, `) && text.includes(`, when it ends, ${pays} Your limits stay the same and still start over every month. You can undo this until that date.`) && !/\$|%|Creem/.test(text);
  };
  const change = async (p: Page, every: "monthly" | "yearly") => {
    await button(p, `Switch to ${every}`).click();
    await dialog(p, every).getByRole("button", { name: `Switch to ${every}` }).click();
  };
  const of = (email: string) => `(SELECT id FROM "user" WHERE email='${email}')`;
  const plan = (email: string) => d1(`SELECT plan,started_at,ends_at FROM user_plans WHERE user_id=${of(email)}`)[0] as { plan: string; started_at: number; ends_at: number };
  const subscriptions = (email: string) => d1(`SELECT id FROM payment_subscriptions WHERE user_id=${of(email)}`).map((r) => r.id as string);
  const periods = (email: string) => d1(`SELECT starts_at,ends_at FROM payment_periods WHERE subscription_id IN (SELECT id FROM payment_subscriptions WHERE user_id=${of(email)}) ORDER BY starts_at`) as { starts_at: number; ends_at: number }[];
  const A = "demo-a@linklog.test", B = "demo-b@linklog.test";
  const links = async () => {
    const { plan } = await api.get("/usage/summary"), { used, max } = plan.limits.find((l: { meter: string }) => l.meter === "links");
    return JSON.stringify([used, max, plan.resetsAt]);
  };
  const intervalIs = async (who: typeof api, now: string, next: string) => { const s = await state(who); return s.subscription.every === now && s.renewal?.every === next; };

  await step("Demo A pays for a month of Plus that ends in a minute, and has it go on by the year");
  await buyShort(page, "Plus", "month");
  const bought = plan(A), used = await links();
  await check("The month under way, and the same one next", async () => (await says(page, /^Monthly for USD\s5, until /)) && (await says(page, /^Monthly for USD\s5, from /)) && (await says(page, /^Renews on .* for USD\s5\.$/)));
  await button(page, "Switch to yearly").click();
  await check("The dialog: nothing now, and Plus's year from the end of the month", () => tells(page, "yearly", "month", bought.ends_at, "you pay USD 50 for a year, and again every year until you cancel. 12 monthly payments would be USD 60: you save USD 10 (2 months)."));
  await settle(page);
  await shot("00-dialog-yearly");
  await dialog(page, "yearly").getByRole("button", { name: "Switch to yearly" }).click();
  await check("Now a month, next a year, and from when", async () => (await says(page, /^Monthly for USD\s5, until /)) && (await says(page, /^Yearly for USD\s50, from /)) && (await says(page, /^Renews on .* for USD\s50, and from then on it’s paid yearly\.$/)) && (await button(page, "Keep monthly").isVisible()));
  await page.reload();
  await check("The same after a reload", async () => (await says(page, /^Yearly for USD\s50, from /)) && (await block(page).getByText("Plus, paid monthly", { exact: true }).isVisible()));
  await check("API: a month until the same end, then a year", async () => (await intervalIs(api, "month", "year")) && (await state()).renewal.at === (await state()).endsAt);
  await check("D1 and API: it charged nothing, gave no time and left the limits as they were", async () => periods(A).length === 1 && JSON.stringify(plan(A)) === JSON.stringify(bought) && (await links()) === used);
  await check("The simulator took one month, and takes the year next", async () => (await charged()).join() === "USD 5. Next charge: USD 50.");
  await check("The month was still running", () => Date.now() < bought.ends_at);
  await settle(page);
  await shot("01-scheduled-yearly");

  await step("Demo B, on a phone, pays for a year of Pro that ends in a minute, reads what changing costs, and has it go on by the month");
  const theirPage = await buyShort(phone, "Pro", "year");
  const theirs = plan(B);
  await button(phone, "Switch to monthly").click();
  await check("The dialog: nothing now, and Pro's month from the end of the year", () => tells(phone, "monthly", "year", theirs.ends_at, "you pay USD 10 for a month, and again every month until you cancel. 12 monthly payments are USD 120, which is USD 20 more than a year."));
  await settle(phone);
  await shot("02-phone-dialog", phone);
  await dialog(phone, "monthly").getByRole("button", { name: "Switch to monthly" }).click();
  await check("Now a year, next a month", async () => (await says(phone, /^Yearly for USD\s100, until /)) && (await says(phone, /^Monthly for USD\s10, from /)) && (await says(phone, /^Renews on .* for USD\s10, and from then on/)) && (await button(phone, "Keep yearly").isVisible()));
  await phone.reload();
  await check("The same after a reload", () => says(phone, /^Monthly for USD\s10, from /));
  await settle(phone);
  await shot("03-phone-scheduled-monthly", phone);

  await check("D1: the same period and the same end", () => periods(B).length === 1 && JSON.stringify(plan(B)) === JSON.stringify(theirs));
  await check("The simulator took one year, and takes a month next", async () => (await charged())[1] === "USD 100. Next charge: USD 10.");
  await check("The year was still running", () => Date.now() < theirs.ends_at);
  await check("No payment page was opened for either change", async () => d1("SELECT 1 FROM payment_checkouts").length === 0 && !(await simulated()).includes("payment page open"));

  await step("Both periods end with the clock: until the renewal is paid there is no plan, and nothing to choose");
  await check("API: both on Free, with no event", async () => (await state()).plan === "free" && (await state(apiB)).plan === "free", { timeout: 75_000 });
  await page.reload();
  await check("It waits for the payment of a year", async () => (await says(page, /^The payment of USD\s50 for Plus, paid yearly, hasn’t been confirmed yet/)) && (await button(page, "Choose Plus").count()) === 0 && (await button(page, "Keep monthly").count()) === 0);
  const [mine] = subscriptions(A), [hers] = subscriptions(B);
  await creem({ action: "renew", id: mine! });
  await creem({ action: "renew", id: hers! });
  await check("Demo A: Plus paid yearly, without a reload or a choice", async () => (await block(page).getByText("Plus, paid yearly", { exact: true }).isVisible()) && (await says(page, /^Yearly for USD\s50, until /)) && (await says(page, /^Yearly for USD\s50, from /)));
  await check("D1: a year from the end of that month, and the same subscription", () => { const [, second, more] = periods(A); return !more && second!.starts_at === bought.ends_at && second!.ends_at === addMonths(bought.ends_at, 12) && plan(A).started_at === bought.started_at && subscriptions(A).join() === mine; });
  await phone.reload();
  await check("Demo B: Pro paid monthly", async () => (await block(phone).getByText("Pro, paid monthly", { exact: true }).isVisible()) && (await says(phone, /^Monthly for USD\s10, until /)));
  await check("The simulator charged what each was told, once", async () => (await charged()).join(" ") === "USD 5, USD 50. Next charge: USD 50. USD 100, USD 10. Next charge: USD 10.");
  await check("D1: a month from the end of that year, and the same subscription", () => { const [, second, more] = periods(B); return !more && second!.starts_at === theirs.ends_at && second!.ends_at === addMonths(theirs.ends_at, 1) && plan(B).started_at === theirs.started_at && subscriptions(B).join() === hers; });
  await check("API: the limits of Plus count by the month, in a year too", async () => { const l = (await api.get("/usage/summary")).plan; return l.id === "plus" && Date.parse(l.resetsAt) <= addMonths(bought.ends_at, 1); });
  await widthSweep(ctx, "04-renewed-yearly");
  await settle(phone);
  await shot("05-phone-renewed-monthly", phone);

  await step("With a year paid, Demo A reads what changing to a month does, and keeps the year");
  await button(page, "Switch to monthly").focus();
  await page.keyboard.press("Enter");
  await check("The dialog: nothing now, how much and from when, the limits and that it can be undone", () => tells(page, "monthly", "year", plan(A).ends_at, "you pay USD 5 for a month, and again every month until you cancel. 12 monthly payments are USD 60, which is USD 10 more than a year."));
  await widthSweep(ctx, "06-change-dialog");
  await aria("06-change-dialog");
  await dialog(page, "monthly").getByRole("button", { name: "Keep yearly" }).click();
  await check("The keyboard is back on the button", () => focused(page, "Switch to monthly"));
  await check("API: nothing changed", () => intervalIs(api, "year", "year"));

  await step("The provider fails: it says so in the dialog, and trying again works; it is confirmed late");
  await page.route("**/api/payments/interval", (route) => route.fulfill({ status: 502, json: { error: "The change wasn't confirmed. Try again.", code: "payments-unavailable" } }));
  await change(page, "monthly");
  await check("The error, with the button ready", async () => (await dialog(page, "monthly").getByRole("alert").filter({ hasText: "wasn't confirmed" }).isVisible()) && (await dialog(page, "monthly").getByRole("button", { name: "Switch to monthly" }).getAttribute("aria-disabled")) === "false");
  await check("It can be closed, and doesn't promise that nothing was made", async () => (await dialog(page, "monthly").getByRole("button", { name: "Close" }).isVisible()) && (await dialog(page, "monthly").getByRole("button", { name: "Keep yearly" }).count()) === 0);
  await settle(page);
  await shot("07-change-failed");
  await page.unroute("**/api/payments/interval");
  await creem({ action: "hold" });
  let sent = 0;
  page.on("request", (r) => void (r.url().endsWith("/payments/interval") && sent++));
  await dialog(page, "monthly").getByRole("button", { name: "Switch to monthly" }).dblclick({ force: true }).catch(() => {});
  await check("It waits for the confirmation, says what was asked for, and can take it back", async () => (await says(page, /Waiting for the change to be confirmed/)) && (await button(page, "Switching…").getAttribute("aria-disabled")) === "true" && (await says(page, /^Yearly for USD\s50, from .*You asked for monthly, for USD\s5, and it isn’t confirmed yet/)) && (await button(page, "Keep yearly").isVisible()));
  await check("A double click asked once", () => sent === 1);
  const tab = await page.context().newPage();
  await usage(tab);
  await check("Another tab says the same", async () => (await says(tab, /You asked for monthly, for USD\s5, and it isn’t confirmed yet/)) && (await button(tab, "Keep yearly").isVisible()));
  await widthSweep(ctx, "08-waiting-for-change");
  await creem({ action: "next" });
  await check("Confirmed, without a reload", async () => (await says(page, /^Monthly for USD\s5, from /)) && (await button(page, "Keep yearly").isVisible()) && !(await says(page, /Waiting/)));
  await widthSweep(ctx, "09-scheduled-monthly");
  await aria("09-scheduled-monthly");

  await step("Another tab sees it and withdraws it; the first one, left behind, still can say what it wants");
  await button(tab, "Switch to monthly").waitFor({ state: "detached" });
  // It fails after the server wrote it down, as when the provider's answer is lost.
  await tab.route("**/api/payments/interval", async (route) => { await creem({ action: "hold" }); await route.fetch(); await route.fulfill({ status: 502, json: { error: "The change wasn't confirmed. Try again.", code: "payments-unavailable" } }); }, { times: 1 });
  await button(tab, "Keep yearly").click();
  await check("Withdrawing fails: it says so, and can be tried again at once", async () => (await block(tab).getByRole("alert").filter({ hasText: "wasn't confirmed" }).isVisible()) && (await button(tab, "Keep yearly").getAttribute("aria-disabled")) === "false" && (await says(tab, /You asked for yearly, for USD\s50, and it isn’t confirmed yet/)));
  await creem({ action: "next" });
  await button(tab, "Keep yearly").waitFor({ state: "detached" });
  await change(tab, "monthly");
  await button(tab, "Keep yearly").focus();
  await tab.keyboard.press("Enter");
  await check("Withdrawn: a year again, and the keyboard is on the block", async () => (await says(tab, /^Yearly for USD\s50, from /)) && (await button(tab, "Switch to monthly").isVisible()) && (await block(tab).evaluate((el) => el === document.activeElement)));
  await check("A screen reader hears it", async () => /^Plus, paid yearly\. Renews on [^,]+, [^.]*for USD\s50\.$/.test(await block(tab).getByRole("status").first().innerText()));
  await check("API and simulator: the year goes on, and is the next charge", async () => (await intervalIs(api, "year", "year")) && (await charged())[0] === "USD 5, USD 50. Next charge: USD 50.");
  await button(page, "Keep yearly").click();
  await check("Asked twice, it is the same", async () => (await button(page, "Switch to monthly").isVisible()) && (await intervalIs(api, "year", "year")));
  await change(page, "monthly");
  await check("And it can be chosen again", () => button(page, "Keep yearly").isVisible());

  await step("On the phone, a dialog left open while the plan renews elsewhere doesn't go on to ask about another period");
  await button(phone, "Switch to yearly").click();
  const month = periods(B).at(-1)!;
  await check("The dialog: nothing now, and Pro's year from the end of the month", () => tells(phone, "yearly", "month", month.ends_at, "you pay USD 100 for a year, and again every year until you cancel. 12 monthly payments would be USD 120: you save USD 20 (2 months)."));
  await settle(phone);
  await shot("10-phone-dialog-yearly", phone);
  const renewed = { start: month.ends_at, end: addMonths(month.ends_at, 1) };
  await postCreemEvent(ui, creemSubscription(theirPage, { subscriptionId: hers! }).paid(Date.now(), renewed, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }));
  await dialog(phone, "yearly").getByRole("button", { name: "Switch to yearly" }).click();
  await check("Refused: the dialog closes, it says why, and shows the new date", async () => (await phone.getByRole("alertdialog").count()) === 0 && (await block(phone).getByRole("alert").filter({ hasText: "Your subscription changed" }).isVisible()) && (await state(apiB)).renewal.at === new Date(renewed.end).toISOString());
  await check("API: still a month next", () => intervalIs(apiB, "month", "month"));
  await settle(phone);
  await shot("10-phone-refused", phone);

  await step("Demo A cancels with the change pending: the year stays whole, and nothing renews");
  const before = JSON.stringify([plan(A), periods(A)]);
  await button(page, "Cancel subscription").click();
  const cancelling = page.getByRole("alertdialog", { name: "Cancel your subscription?" });
  await check("The dialog says that the change goes too", () => cancelling.getByText(/^You won’t be charged again\. It won’t change to monthly either\. You keep Plus until /).isVisible());
  await settle(page);
  await shot("11-cancel-dialog");
  await cancelling.getByRole("button", { name: "Cancel subscription" }).click();
  await check("Only when it ends is left", async () => (await says(page, /^Ends on .*It won’t renew/)) && (await block(page).getByRole("button").count()) === 0 && !/Next period|USD/.test(await block(page).innerText()));
  await widthSweep(ctx, "12-cancelled");
  await change(tab, "monthly");
  await check("The other tab still offered the change: it is refused, says why, and then shows the same", async () => (await block(tab).getByRole("alert").filter({ hasText: "Your subscription changed" }).isVisible()) && (await says(tab, /^Ends on .*It won’t renew/)) && (await block(tab).getByRole("button").count()) === 0 && (await dialog(tab, "monthly").count()) === 0);
  await tab.close();
  await creem({ action: "renew", id: mine! });
  await check("The simulator has nothing to renew", async () => (await simulated()).includes("Plus every year, scheduled_cancel") && !(await simulated()).includes("scheduled_cancel, then") && (await charged())[0] === "USD 5, USD 50.");
  await check("D1: the same year, nothing given back and nothing more paid", () => JSON.stringify([plan(A), periods(A)]) === before && d1("SELECT 1 FROM payment_events WHERE type LIKE 'refund%'").length === 0);
  await check("API: every way to pay is refused until it ends", async () => (await Promise.all(["month", "year"].map((every) => api.send("POST", "/payments/checkout", { plan: "plus", every }).then(() => false, (e: Error) => e.message.includes("→ 409"))))).every(Boolean));

  await step("Demo B was not touched, and no page asked for a Creem host");
  await check("API: a month, and then another", () => intervalIs(apiB, "month", "month"));
  await check("No Creem host", () => asked.length === 0);
  await check("No alert", () => d1("SELECT 1 FROM alerts").length === 0);
  await note("13-rows", { plans: d1("SELECT plan,started_at,ends_at FROM user_plans"), subscriptions: d1("SELECT plan,every,next_every,status FROM payment_subscriptions"), periods: d1("SELECT starts_at,ends_at FROM payment_periods ORDER BY starts_at"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type") });
}) satisfies Journey;
