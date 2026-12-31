// subscription-refund: what someone sees whose payment is given back whole, with the clock of the server moved on. Demo A, on a
// desktop, pays Plus by the month: a part given back changes nothing; all of it sends the account to Free with its links, the simulated
// provider stops charging, and Demo A pays for Pro, which nothing sent again of the old one touches. Demo B, on a phone, pays Pro by
// the year, and the provider refuses to cancel: the page never says that it's done until it is.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance: it moves the server's clock and leaves it there.
import type { Page } from "playwright-core";
import { creemSubscription, postCreemEvent, SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { isCreem } from "../../../../qa/video/fake-creem";
import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";

const MINUTE = 60_000, DAY = 86_400_000;
const BACK = "Your last payment was refunded, so your account is on Free. Nothing you saved was deleted.";
type Limit = { meter: string; used: number; max: number };

export default (async (ctx) => {
  const { page, pageAs, api, apiAs, ui, d1, fixture, step, check, shot, aria, note } = ctx;
  const phone = await pageAs(1), apiB = apiAs(1);
  await phone.setViewportSize({ width: 390, height: 844 });
  const outside: string[] = [];
  for (const p of [page, phone]) await p.context().route((url) => isCreem(url.hostname), (route) => (outside.push(route.request().url()), route.abort()));
  await phone.clock.install();
  const block = (p: Page) => p.getByRole("region", { name: "Usage" }).locator("[data-option=subscription]");
  const says = (p: Page, text: string | RegExp) => block(p).getByText(text).first().isVisible();
  const button = (p: Page, name: string) => block(p).getByRole("button", { name, exact: true });
  const onSale = (p: Page) => block(p).getByRole("button", { name: /^Choose / }).count();
  const usage = async (p: Page) => {
    await p.goto(`${ui}/settings/usage`);
    await block(p).getByRole("heading", { name: "Subscription" }).waitFor();
  };
  const creem = async (fields: Record<string, string>) => {
    const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
    if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
  };
  /** What the simulated provider says of a subscription, and what it will charge next. */
  const provider = async (id: string) => (await (await fetch(ui + SIMULATOR_PATH)).text()).split("<li>").find((row) => row.includes(id))!;
  const state = (who: typeof api) => who.get("/payments/subscription") as Promise<{ plan: string; endsAt: string | null; refunded?: true; settling?: true; subscription: { status: string } }>;
  const plan = async (who: typeof api) => (await who.get("/usage/summary")).plan as { id: string; resetsAt: string; limits: Limit[] };
  const limit = async (who: typeof api, meter: string) => (await plan(who)).limits.find((l) => l.meter === meter)!;
  const refused = (who: typeof api) => who.send("POST", "/payments/checkout", { plan: "plus" }).then(() => false, (e: Error) => e.message.includes("→ 409"));
  const saved = (email: string) => d1('SELECT count(*) n FROM links WHERE user_id=(SELECT id FROM "user" WHERE email=?)', email)[0]!.n as number;
  const post = async (event: unknown) => {
    const res = await postCreemEvent(ui, event);
    if (!res.ok) throw new Error(`Linklog answered ${res.status}`);
  };
  /** Pays, and gives back the payment page and its subscription. */
  const pay = async (p: Page, name: string, every: "monthly" | "yearly") => {
    if (every === "yearly") await block(p).getByRole("radio", { name: "yearly" }).click();
    await button(p, `Choose ${name}`).click();
    await p.getByRole("heading", { name: "Simulated payment" }).waitFor();
    const address = p.url();
    await p.getByRole("button", { name: "Pay", exact: true }).click();
    await check(`${name}, paid ${every}`, async () => (await block(p).getByText(`${name}, paid ${every}`, { exact: true }).isVisible()) && (await says(p, /^Renews on /)));
    const id = new URL(address).pathname.split("/").at(-1)!.replace("ch_", "sub_");
    return { id, sub: creemSubscription(address, { subscriptionId: id }), period: d1("SELECT starts_at start,ends_at end FROM payment_periods WHERE subscription_id=?", id)[0] as { start: number; end: number } };
  };

  await step("Demo A pays Plus by the month, Demo B Pro by the year, and both save links with more tags than Free keeps");
  await usage(page);
  await usage(phone);
  const A = await pay(page, "Plus", "monthly"), B = await pay(phone, "Pro", "yearly");
  const tags = Array.from({ length: 12 }, (_, i) => `refund ${i + 1}`);
  for (const [who, name] of [[api, "a"], [apiB, "b"]] as const) await who.send("POST", "/import", { urls: [1, 2, 3].map((n) => fixture("article", `refund-${name}-${n}`)), tags });
  await check("D1: 3 links each", () => saved("demo-a@linklog.test") === 3 && saved("demo-b@linklog.test") === 3);

  await step("A cent of Demo A's payment is given back: nothing changes");
  await creem({ action: "refund-part", id: A.id });
  await usage(page);
  await check("Still Plus, and it renews", async () => (await says(page, /^Renews on /)) && (await provider(A.id)).includes("Next charge: USD 5"));

  await step("All of it is given back: Free, everything saved stays, and the provider stops charging");
  await creem({ action: "refund", id: A.id });
  await check("The simulated provider: cancelled, with no next charge", async () => { const row = await provider(A.id); return row.includes(", canceled,") && row.includes("(USD 5 given back)") && !row.includes("Next charge"); });
  await usage(page);
  await check("Usage says what happened, and what can be done", async () => (await says(page, `${BACK} Your subscription was cancelled. Choose a plan to do more each month.`)) && (await onSale(page)) === 2);
  await check("The limits below are Free's", () => page.getByRole("heading", { name: "Your plan: Free" }).isVisible());
  await check("API: Free, with 3 links and 12 tags kept", async () => (await state(api)).plan === "free" && saved("demo-a@linklog.test") === 3 && (await limit(api, "tags")).used === 12);
  await widthSweep(ctx, "01-refunded");
  await aria("01-refunded");
  await page.goto(ui);
  await check("The library still shows the links", () => page.getByText("All links").first().isVisible());
  await shot("02-library");

  await step("The provider refuses to cancel Demo B's: it is pending, never done");
  await creem({ action: "break" });
  await creem({ action: "refund", id: B.id });
  await usage(phone);
  const pending = () => says(phone, `${BACK} Your subscription isn’t confirmed as cancelled yet, so it may still renew.`);
  await check("The phone says that it may still renew, and waits", async () => (await pending()) && (await says(phone, "Waiting for the cancellation to be confirmed…")) && (await onSale(phone)) === 0);
  await settle(phone);
  await shot("03-phone-pending", phone);
  await check("The simulated provider would charge again, and nothing else is sold", async () => (await provider(B.id)).includes("Next charge: USD 100") && (await refused(apiB)));
  await phone.clock.fastForward(MINUTE + 1000);
  await check("A minute later: it may still be charged, and can be asked for again", async () => (await pending()) && (await says(phone, /^The cancellation hasn’t been confirmed yet, so you may still be charged\./)) && (await button(phone, "Cancel subscription").isVisible()));
  await button(phone, "Cancel subscription").click();
  const dialog = phone.getByRole("alertdialog");
  await check("The dialog doesn't promise that it stops", async () => (await dialog.getByText(/^This asks the payment provider to stop it now\. It’s cancelled only once that’s confirmed here\./).isVisible()) && !(await dialog.getByText("you won’t be charged again").isVisible()));
  await dialog.getByRole("button", { name: "Cancel subscription" }).click();
  await check("Asking by hand fails too, and says so", () => dialog.getByRole("alert").getByText("The subscription wasn't cancelled. Try again.").isVisible());
  await settle(phone);
  await shot("04-phone-failed", phone);
  await dialog.getByRole("button", { name: "Close" }).click();

  await step("The provider answers again: Linklog cancels it by itself, and only then says so");
  await creem({ action: "mend" });
  await check("The simulated provider: cancelled, with no next charge", async () => { const row = await provider(B.id); return row.includes(", canceled,") && !row.includes("Next charge"); }, { timeout: 90_000 });
  await phone.clock.fastForward(31_000);
  await check("The phone says it without a reload, with the plans on sale", async () => (await says(phone, `${BACK} Your subscription was cancelled. Choose a plan to do more each month.`)) && (await onSale(phone)) === 2, { timeout: 30_000 });
  await check("D1: Demo B's links stay", () => saved("demo-b@linklog.test") === 3);
  await settle(phone);
  await shot("05-phone-cancelled", phone);

  await step("Demo A pays for Pro, and everything about the old payment is sent again");
  await usage(page);
  const next = await pay(page, "Pro", "monthly");
  await check("API: a new month of limits, from this payment", async () => { const l = await limit(api, "links"), p = await plan(api); return p.id === "pro" && l.used === 0 && l.max === 2500 && Date.parse(p.resetsAt) === next.period.end; });
  await api.send("POST", "/import", { urls: [fixture("article", "refund-new")] });
  await check("API: a link counts in it", async () => (await limit(api, "links")).used === 1);
  const before = JSON.stringify([await state(api), await plan(api)]), now = Date.now();
  for (const event of [A.sub.refund(now, A.period), A.sub.paid(A.period.start, A.period), A.sub.is("canceled", now, A.period), A.sub.is("past_due", now, A.period), A.sub.completed(A.period.start)]) await post(event);
  await check("API: the same plan, end and limits", async () => JSON.stringify([await state(api), await plan(api)]) === before);
  await check("The simulated provider: only the new one is to be charged", async () => (await provider(next.id)).includes("Next charge: USD 10") && !(await provider(A.id)).includes("Next charge"));
  await usage(page);
  await check("Usage shows Pro, that renews", async () => (await block(page).getByText("Pro, paid monthly", { exact: true }).isVisible()) && (await says(page, /^Renews on /)));
  await settle(page);
  await shot("06-new-plan");

  await step("A year goes by: Demo B was never charged again, and had no 72 hours");
  d1("UPDATE session SET expiresAt=?", new Date(B.period.end + 30 * DAY).toISOString());
  await fetch(`${ui}/api/__qa/clock`, { method: "POST", body: String(B.period.end + 60_000 - Date.now()) });
  await creem({ action: "renew", id: B.id });
  await creem({ action: "fail", id: B.id });
  await check("The simulated provider: one charge, given back", async () => { const row = await provider(B.id); return row.includes("Charged: USD 100 on") && !/Charged: [^.]*, USD/.test(row) && row.includes("given back"); });
  await check("API: Free", async () => (await state(apiB)).plan === "free");
  await check("Nothing reached the provider's own hosts", () => outside.length === 0);
  await note("99-provider", { a: await provider(A.id), b: await provider(B.id) });
}) satisfies Journey;
