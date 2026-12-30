// subscription (FAC-176): Settings > Usage from choosing a plan to being on Free again, against the simulated Creem
// (qa/video/creem-simulator.ts). Demo A, on a desktop: leaves the payment page and gets the same one back, has the card
// declined, pays and waits more than a minute without ever being given a second page (from another tab, for the other
// plan, or twice at once), gets Plus only when the signed event arrives, and cancels at the end of the paid month. Demo B, on a
// phone: Pro for a month that ends in a minute, a failed payment, cancelled in the days the plan still lasts (all of them are in
// subscription-grace.ts), back to Free, and a plan again. Neither sees the other's.
// Paying by the year is in subscription-yearly.ts.
// Start with: V up, and again with V up --var PLAN_LIMITS=1. Use a fresh instance each time.
import type { Page } from "playwright-core";
import { creemSubscription, postCreemEvent, SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { isCreem } from "../../../../qa/video/fake-creem";
import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";

const DAY = 86_400_000;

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
  const choose = async (p: Page, plan: string) => {
    await button(p, `Choose ${plan}`).click();
    await p.getByRole("heading", { name: "Simulated payment" }).waitFor();
  };
  const keyboardOn = (p: Page) => block(p).evaluate((el) => el === document.activeElement);
  const state = (who = api) => who.get("/payments/subscription");
  /** What Creem does on its side, from the simulator's own page. */
  const creem = async (fields: Record<string, string>) => {
    const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
    if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
  };
  const refused = (who: typeof api, plan = "pro") => who.send("POST", "/payments/checkout", { plan }).then(() => false, (e: Error) => e.message.includes("→ 409"));
  /** The payment pages Linklog opened for an account, and what Creem would charge for. */
  const pageId = (address: string) => new URL(address).pathname.split("/").at(-1)!;
  const sales = async () => ((await (await fetch(ui + SIMULATOR_PATH)).text()).match(/paid until/g) ?? []).length;
  const resume = async (p: Page) => {
    await button(p, "Continue to payment").click();
    await p.getByRole("heading", { name: "Simulated payment" }).waitFor();
  };
  const subscriptionOf = (email: string) => d1('SELECT s.id FROM payment_subscriptions s JOIN "user" u ON u.id=s.user_id WHERE u.email=? ORDER BY s.status_at DESC', email)[0]!.id as string;
  const limits = !!(await api.get("/usage/summary")).plan;
  /** With plan limits on, what the plan gives changes with it. */
  const planIs = async (p: Page, name: string, links: string) => {
    if (!limits) return check("No limits to show: they are off", async () => (await p.getByRole("heading", { name: /^Your plan/ }).count()) === 0);
    await check(`The limits below are ${name}'s`, async () => (await p.getByRole("heading", { name: `Your plan: ${name}` }).isVisible()) && (await p.locator("[data-option=plan-links]").innerText()).includes(`of ${links}`));
  };

  await step("Demo A is on Free: Usage offers Plus and Pro, and the search finds it");
  await page.goto(`${ui}/settings`);
  await page.getByRole("combobox", { name: "Search settings" }).fill("upgrade");
  await page.getByRole("option", { name: /^Subscription/ }).click();
  await check("Both plans, with what they give and what a month costs, as test prices", async () => (await button(page, "Choose Plus").isVisible()) && (await button(page, "Choose Pro").isVisible()) && (await says(page, "USD 5 a month")) && (await says(page, "USD 10 a month")) && (await says(page, /Test prices: no money moves\.$/)) && !/\$|Creem/.test(await block(page).innerText()));
  await planIs(page, "Free", "100");
  await widthSweep(ctx, "01-free");
  await aria("01-free");

  await step("The payment page, left without paying: Usage gives nothing, and offers that same page");
  await choose(page, "Plus");
  await shot("02-simulated-payment");
  const first = pageId(page.url());
  await page.getByRole("link", { name: "Leave without paying" }).press("Enter");
  await check("It says what was left, for which plan", () => says(page, /^You started a payment of USD\s5 for Plus, paid monthly, that isn’t confirmed/));
  await check("No other page can be opened: neither plan can be chosen", async () => (await button(page, "Choose Plus").count()) === 0 && (await button(page, "Choose Pro").count()) === 0);
  await check("API: Free", async () => { const s = await state(); return s.plan === "free" && s.subscription === null; });
  await check("Creem was asked, and nothing waits", async () => !(await says(page, /Checking your payment|Waiting/)));
  await widthSweep(ctx, "03-payment-left-open");
  await button(page, "Check again").focus();
  await page.keyboard.press("Enter");
  await check("Checking again says that there is nothing new, and the keyboard stays on the button", async () => (await says(page, /^Nothing new/)) && (await button(page, "Check again").getAttribute("aria-disabled")) === "false" && (await button(page, "Check again").evaluate((el) => el === document.activeElement)));
  await resume(page);
  await check("Continuing opens the same page", () => pageId(page.url()) === first);

  await step("Back with the browser's own button: the same offer, and not left opening");
  await page.goBack();
  await block(page).getByRole("heading", { name: "Subscription" }).waitFor();
  await check("It can be continued", async () => (await button(page, "Continue to payment").getAttribute("aria-disabled")) === "false");

  await step("Another tab, the other plan, and two at once: never a second page");
  const tab = await page.context().newPage();
  await usage(tab);
  await check("The other tab knows of it", () => says(tab, /^You started a payment of USD\s5 for Plus/));
  await check("API: Pro is refused", () => refused(api));
  const twice = await Promise.all([1, 2].map(() => api.send("POST", "/payments/checkout", { plan: "plus" }) as Promise<{ url: string }>));
  await check("API: two at once give the first page", () => twice.every((t) => pageId(t.url) === first));

  await step("Closing Settings while the payment page is on its way means staying");
  let answer = () => {};
  const held = new Promise<void>((go) => (answer = go));
  await page.route("**/api/payments/checkout", async (route) => { await held; await route.continue(); });
  await button(page, "Continue to payment").click();
  await page.getByRole("button", { name: "Close settings" }).click();
  const answered = page.waitForResponse("**/api/payments/checkout");
  answer();
  await answered;
  await page.unroute("**/api/payments/checkout");
  await usage(page);
  await page.waitForTimeout(1000);
  await check("Still in Linklog", async () => page.url().startsWith(ui) && (await button(page, "Continue to payment").isVisible()));

  await step("The same after closing Settings and opening it again before the answer");
  let answerAgain = () => {};
  const heldAgain = new Promise<void>((go) => (answerAgain = go));
  await page.route("**/api/payments/checkout", async (route) => { await heldAgain; await route.continue(); });
  await button(page, "Continue to payment").click();
  await page.getByRole("button", { name: "Close settings" }).click();
  await block(page).waitFor({ state: "detached" });
  await page.goBack();
  await block(page).waitFor();
  const answeredAgain = page.waitForResponse("**/api/payments/checkout");
  answerAgain();
  await answeredAgain;
  await page.unroute("**/api/payments/checkout");
  await page.waitForTimeout(1000);
  await check("Still on Usage", async () => page.url().startsWith(`${ui}/settings/usage`) && (await button(page, "Continue to payment").isVisible()));

  await step("Creem can't be asked: it says so, with a way to try again");
  await page.route("**/api/payments/check", (route) => route.fulfill({ status: 502, json: { error: "The payment couldn't be checked. Try again.", code: "payments-unavailable" } }));
  await button(page, "Check again").click();
  await check("The error, and the button", async () => (await block(page).getByRole("alert").filter({ hasText: "couldn't be checked" }).isVisible()) && (await button(page, "Check again").getAttribute("aria-disabled")) === "false");
  await page.unroute("**/api/payments/check");

  await step("Creem says that the page expired: a plan can be chosen again");
  await creem({ action: "expire", id: first });
  await button(page, "Check again").focus();
  await page.keyboard.press("Enter");
  await check("The plans are back, and the keyboard is there", async () => (await button(page, "Choose Plus").isVisible()) && (await keyboardOn(page)));

  await step("The card is declined, then paid, and Creem takes its time");
  await choose(page, "Plus");
  const second = pageId(page.url());
  await check("It is a new page", () => second !== first);
  await page.getByRole("button", { name: "Decline the card" }).click();
  await check("The payment page says so", () => page.getByRole("alert").filter({ hasText: "declined" }).isVisible());
  await check("API: still Free, with no event", async () => (await state()).plan === "free" && d1("SELECT 1 FROM payment_events").length === 0);
  // It asks about the page as it opens. Answered after the payment, it would rightly wait instead of being left behind.
  const asks = tab.waitForResponse("**/api/payments/check");
  await usage(tab);
  await asks;
  await check("The other tab offers the page with the declined card, once more", () => button(tab, "Continue to payment").isVisible());
  await page.getByRole("button", { name: "Pay, and leave it processing" }).click();
  await check("Back on Usage, waiting, with nothing to pay", async () => page.url() === `${ui}/settings/usage` && (await says(page, /Waiting for the payment to be confirmed/)) && (await block(page).getByRole("button").count()) === 0);
  await check("API: paying gave nothing by itself", async () => (await state()).plan === "free");
  await settle(page);
  await shot("04-waiting-for-payment");
  await button(tab, "Continue to payment").click();
  await check("The tab left behind can't pay again either: it waits too", async () => tab.url().startsWith(`${ui}/settings/usage`) && (await says(tab, /Waiting for the payment to be confirmed/)) && (await button(tab, "Continue to payment").count()) === 0);
  await tab.close();

  await step("Demo B, on a phone, is on Free: nothing of Demo A's");
  await usage(phone);
  await check("The plans, and no wait", async () => (await button(phone, "Choose Pro").isVisible()) && !(await says(phone, /Waiting/)));
  await settle(phone);
  await shot("05-phone-free", phone);

  await step("More than a minute later there is still no way to pay twice");
  await check("It says so", () => says(page, /taking longer than usual\. Don’t pay again/), { timeout: 75_000 });
  await check("Only checking again is offered", async () => (await block(page).getByRole("button").allInnerTexts()).join() === "Check again");
  await widthSweep(ctx, "06-late-payment");
  await check("API: both plans are refused, also at once and after a reload", async () => { await page.reload(); return (await Promise.all([refused(api, "plus"), refused(api, "pro"), refused(api, "plus")])).every(Boolean); });
  await check("One page was paid", async () => (await sales()) === 1);
  await check("It says so again after the reload", () => says(page, /taking longer than usual/), { timeout: 75_000 });
  await button(page, "Check again").focus();
  await page.keyboard.press("Enter");
  await check("It waits again, and the keyboard is there", async () => (await says(page, /Waiting for the payment/)) && (await keyboardOn(page)));

  await step("The subscription starts before its payment: Free, with nothing more to buy");
  await creem({ action: "next" });
  await check("Usage says what is missing, without a reload", async () => (await says(page, /^The payment of USD\s5 for Plus, paid monthly, hasn’t been confirmed yet/)) && (await button(page, "Cancel subscription").isVisible()));
  await check("No plan can be chosen", async () => (await button(page, "Choose Pro").count()) === 0);
  await check("API: Free with a live subscription, and 409 for another", async () => { const s = await state(); return s.plan === "free" && s.subscription.status === "active" && (await refused(api)); });
  await widthSweep(ctx, "07-free-with-subscription");

  await step("The payment is confirmed: Plus, with the day it renews");
  await button(page, "Cancel subscription").focus();
  await page.getByRole("combobox", { name: "Search settings" }).focus();
  await creem({ action: "next" });
  await check("Usage says Plus, without a reload", () => says(page, /^Renews on /));
  await check("The keyboard stays where the user left it", () => page.getByRole("combobox", { name: "Search settings" }).evaluate((el) => el === document.activeElement));
  await check("A screen reader hears it", async () => /^Plus, paid monthly\. Renews on /.test(await block(page).getByRole("status").first().innerText()));
  await planIs(page, "Plus", "1,000");
  await check("API: Plus for a month", async () => { const s = await state(), left = Date.parse(s.endsAt) - Date.now(); return s.plan === "plus" && left > 27 * DAY && left <= 31 * DAY; });
  await widthSweep(ctx, "08-plus");
  await page.reload();
  await check("The same after a reload, with nothing left waiting", async () => (await says(page, /^Renews on /)) && !(await says(page, /Waiting/)));

  await step("Demo A thinks twice, then cancels: it stays Plus until the paid month ends");
  const dialog = page.getByRole("alertdialog", { name: "Cancel your subscription?" });
  await button(page, "Cancel subscription").click();
  await check("The dialog says until when", () => dialog.getByText(/You keep Plus until .* then your account is on Free\. Nothing you saved is deleted/).isVisible());
  await widthSweep(ctx, "09-cancel-dialog");
  await dialog.getByRole("button", { name: "Keep it" }).click();
  await check("API: nothing was cancelled", async () => (await state()).subscription.status === "active");
  await check("The keyboard is back on the button", () => button(page, "Cancel subscription").evaluate((el) => el === document.activeElement));
  await creem({ action: "hold" });
  await button(page, "Cancel subscription").click();
  await dialog.getByRole("button", { name: "Cancel subscription" }).click();
  await check("It waits for the confirmation", async () => (await says(page, /Waiting for the cancellation/)) && (await button(page, "Cancelling…").getAttribute("aria-disabled")) === "true");
  await check("Meanwhile it promises no renewal, amount or change", async () => (await says(page, /^You keep Plus until [^.]*\.$/)) && !/Renews|USD|Next period|Switch to/.test(await block(page).innerText()));
  await check("API: still active until then", async () => (await state()).subscription.status === "active");
  await settle(page);
  await shot("10-cancelling");
  await page.reload();
  await check("A reload doesn't forget it", async () => (await says(page, /Waiting for the cancellation/)) && (await button(page, "Cancelling…").isVisible()) && !/Renews|USD|Next period|Switch to/.test(await block(page).innerText()));
  const { endsAt } = await state();
  await creem({ action: "next" });
  await check("Usage says it ends, and offers nothing", async () => (await says(page, /^Ends on .*It won’t renew/)) && (await block(page).getByRole("button").count()) === 0);
  await check("API: Plus until the same day, and 409 for another", async () => { const s = await state(); return s.plan === "plus" && s.endsAt === endsAt && s.subscription.status === "scheduled_cancel" && (await refused(api)); });
  await planIs(page, "Plus", "1,000");
  await widthSweep(ctx, "11-ends");

  await step("Demo B, on the phone, pays for a month of Pro that ends in a minute; its next payment fails");
  await choose(phone, "Pro");
  await phone.getByLabel("The paid month ends in").selectOption("short");
  await phone.getByRole("button", { name: "Pay", exact: true }).click();
  await check("The phone says Pro", async () => (await block(phone).getByText("Pro, paid monthly", { exact: true }).isVisible()) && (await says(phone, /^Renews on /)));
  await planIs(phone, "Pro", "2,500");
  await settle(phone);
  await shot("12-phone-pro", phone);
  const theirs = subscriptionOf("demo-b@linklog.test"), ends = Date.parse((await state(apiB)).endsAt);
  await creem({ action: "fail", id: theirs });
  await phone.reload();
  await check("It keeps Pro until the paid month ends", async () => (await says(phone, /The last payment didn’t go through\. The time you paid for ends on .*\. If no payment is confirmed by then, you keep Pro until/)) && (await says(phone, /^Monthly for USD\s10, if the payment goes through\.$/)));
  await shot("13-phone-failed", phone);
  await check("The paid month was still running", () => Date.now() < ends);

  await step("The month ends with the clock alone: Pro for three days more, with nothing else on sale");
  await check("API: Pro, with no event", async () => { const s = await state(apiB); return s.plan === "pro" && Date.parse(s.endsAt) === ends + 3 * DAY; }, { timeout: 75_000 });
  await phone.reload();
  await check("Usage says why, and what can be done", async () => (await says(phone, /The last payment didn’t go through, and the time you paid for ended on/)) && (await says(phone, /You can’t pay it from here/)) && (await button(phone, "Choose Plus").count()) === 0);
  await planIs(phone, "Pro", "2,500");
  await check("API: 409 for another", () => refused(apiB));
  await settle(phone);
  await shot("14-phone-grace", phone);
  await button(phone, "Cancel subscription").click();
  const phoneDialog = phone.getByRole("alertdialog", { name: "Cancel your subscription?" });
  await check("The dialog says that Pro ends now", () => phoneDialog.getByText(/^Pro ends as soon as this is confirmed/).isVisible());
  await settle(phone);
  await shot("15-phone-cancel-now", phone);
  await phoneDialog.getByRole("button", { name: "Cancel subscription" }).click();
  await check("The plans are back", () => button(phone, "Choose Plus").isVisible());
  await check("API: Free, cancelled", async () => { const s = await state(apiB); return s.plan === "free" && s.subscription.status === "canceled"; });

  await step("Demo B chooses a plan again");
  await choose(phone, "Plus");
  await phone.getByRole("button", { name: "Pay, and still say it wasn't" }).click();
  await check("Back from paying, with Creem still saying that nothing was paid: it waits, and offers nothing to pay", async () => (await says(phone, /Waiting for the payment to be confirmed/)) && (await block(phone).getByRole("button").count()) === 0);
  const before = await sales();
  await phone.getByRole("button", { name: "Close settings" }).click();
  await block(phone).waitFor({ state: "detached" });
  await usage(phone);
  await check("The same after closing Settings and opening it again", async () => (await says(phone, /Waiting for the payment to be confirmed/)) && (await block(phone).getByRole("button").count()) === 0);
  await check("After a minute it offers the same page", () => button(phone, "Continue to payment").isVisible(), { timeout: 75_000 });
  await settle(phone);
  await shot("16-phone-creem-behind", phone);
  await button(phone, "Continue to payment").click();
  await check("That page can't be paid again: it comes back, and waits", async () => phone.url() === `${ui}/settings/usage` && (await says(phone, /Waiting for the payment/)) && (await sales()) === before);
  await creem({ action: "next" });
  await creem({ action: "next" });
  await check("The phone says Plus", async () => (await block(phone).getByText("Plus, paid monthly", { exact: true }).isVisible()) && (await says(phone, /^Renews on /)));

  await step("A plan chosen on a page left behind: another tab paid first, and its payment is not confirmed");
  await creem({ action: "end", id: subscriptionOf("demo-b@linklog.test") });
  // The paid month ends now: the plan is worked out from the periods paid at each event, so both move.
  const over = Date.now() - 1000, theirsToo = "(SELECT id FROM \"user\" WHERE email='demo-b@linklog.test')";
  d1(`UPDATE payment_periods SET ends_at=? WHERE ends_at>? AND subscription_id IN (SELECT id FROM payment_subscriptions WHERE user_id=${theirsToo})`, over, over);
  d1(`UPDATE user_plans SET ends_at=? WHERE user_id=${theirsToo}`, over);
  // The simulator still has the whole month: this says that it was asked about, and answered with this end.
  d1(`UPDATE payment_subscriptions SET confirmed_end=? WHERE user_id=${theirsToo}`, over);
  await phone.reload();
  await button(phone, "Choose Plus").waitFor();
  const theirPage = (await apiB.send("POST", "/payments/checkout", { plan: "pro" })).url as string;
  await fetch(theirPage, { method: "POST", body: new URLSearchParams({ action: "later" }), redirect: "manual" });
  await button(phone, "Choose Plus").click();
  await check("It stays, and shows the subscription there is", async () => (await says(phone, /^The payment of USD\s10 for Pro, paid monthly, hasn’t been confirmed yet/)) && (await button(phone, "Cancel subscription").isVisible()) && (await button(phone, "Choose Plus").count()) === 0);
  await settle(phone);
  await shot("17-phone-already-subscribed", phone);

  await step("Cancelled before its payment arrives: it says that it is cancelling, also after a reload");
  await button(phone, "Cancel subscription").click();
  await phoneDialog.getByRole("button", { name: "Cancel subscription" }).click();
  await check("It waits for the cancellation, not for the payment", async () => (await says(phone, /Waiting for the cancellation/)) && !(await says(phone, /Waiting for the payment/)));
  await phone.reload();
  await check("Still, and it promises neither the plan nor a charge", async () => (await says(phone, /Waiting for the cancellation/)) && (await says(phone, /^You asked to cancel\. If a payment already went through, you keep the time it paid for\.$/)) && !/USD|You get your plan/.test(await block(phone).innerText()));
  await settle(phone);
  await shot("18-phone-cancelling-unpaid", phone);
  await button(phone, "Cancelling…").focus();
  // Creem's news come in the worst order: the end first, then the checkout, and the payment last.
  const sold = creemSubscription(theirPage, { subscriptionId: pageId(theirPage).replace("ch_", "sub_") }), started = Date.now();
  await postCreemEvent(ui, sold.is("canceled", started, { start: started, end: started + 30 * DAY }));
  await check("Cancelled, and still nothing to buy: that month was paid", async () => (await button(phone, "Cancelling…").count()) === 0 && (await says(phone, /hasn’t been confirmed yet/)) && (await button(phone, "Choose Plus").count()) === 0 && (await keyboardOn(phone)));
  await check("API: 409 for another", () => refused(apiB, "plus"));
  await postCreemEvent(ui, sold.completed(started));
  await postCreemEvent(ui, sold.paid(started, { start: started, end: started + 30 * DAY }));
  await check("The month paid for arrives: Pro until it ends, without renewing", () => says(phone, /^Ends on .*It won’t renew/));

  await step("Demo A was not touched, and no page asked for a Creem host");
  await check("API: Demo A is still on Plus, ending the same day", async () => { const s = await state(); return s.plan === "plus" && s.endsAt === endsAt && s.subscription.status === "scheduled_cancel"; });
  await check("No Creem host", () => asked.length === 0);
  await note("19-rows", { limits, plans: d1("SELECT plan,started_at,ends_at FROM user_plans"), subscriptions: d1("SELECT plan,status FROM payment_subscriptions"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type") });
}) satisfies Journey;
