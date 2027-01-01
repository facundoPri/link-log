// subscription-partial-refund: what someone sees when a payment is given back in part, or one of two for the same time is given back
// whole. Demo A, on a desktop, pays Plus by the year and gets USD 10 of 50 back. Demo B, on a phone, pays Pro by the month, is charged
// twice and gets one back; then again with the events in the worst order, the first payment last of all, and with the provider's list
// of payments failing. The plan, its renewal, its limits and the links stay. Once both payments are given back, it is Free.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance: it leaves the clock and the simulated provider changed.
import type { Page } from "playwright-core";
import { SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { isCreem } from "../../../../qa/video/fake-creem";
import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";

type Limit = { meter: string; used: number; max: number };
const SAME = "your plan, its limits and whether it renews";

export default (async (ctx) => {
  const { page, pageAs, api, apiAs, ui, d1, fixture, step, check, shot, aria, note } = ctx;
  const phone = await pageAs(1), apiB = apiAs(1);
  await phone.setViewportSize({ width: 390, height: 844 });
  const outside: string[] = [];
  for (const p of [page, phone]) await p.context().route((url) => isCreem(url.hostname), (route) => (outside.push(route.request().url()), route.abort()));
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
  const renews = async (id: string, price: string) => { const row = await provider(id); return row.includes(", active,") && row.includes(`Next charge: ${price} on `); };
  const state = (who: typeof api) => who.get("/payments/subscription") as Promise<{ plan: string; endsAt: string; refund?: { at: string; kind: string }; refunded?: true; subscription: { status: string } }>;
  /** What the refunds below must leave as it was. */
  const kept = async (who: typeof api, email: string) => {
    const { refund: _, ...rest } = await state(who), { resetsAt, limits } = (await who.get("/usage/summary")).plan as { resetsAt: string; limits: Limit[] };
    return JSON.stringify([rest, resetsAt, limits, d1('SELECT count(*) n FROM links WHERE user_id=(SELECT id FROM "user" WHERE email=?)', email)]);
  };
  const refused = (who: typeof api) => who.send("POST", "/payments/checkout", { plan: "plus" }).then(() => false, (e: Error) => e.message.includes("→ 409"));
  /** Presses `how` on the payment page for a plan, and gives the id of its subscription. */
  const pay = async (p: Page, name: string, every: "monthly" | "yearly", how = "Pay") => {
    if (every === "yearly") await block(p).getByRole("radio", { name: "yearly" }).click();
    await button(p, `Choose ${name}`).click();
    await p.getByRole("heading", { name: "Simulated payment" }).waitFor();
    const id = new URL(p.url()).pathname.split("/").at(-1)!.replace("ch_", "sub_");
    await p.getByRole("button", { name: how, exact: true }).click();
    return id;
  };

  await step("Demo A pays Plus by the year and saves 3 links");
  await usage(page);
  const A = await pay(page, "Plus", "yearly");
  await check("Plus, paid yearly, renews for USD 50", () => says(page, /^Renews on .* for USD.50\.$/));
  await api.send("POST", "/import", { urls: [1, 2, 3].map((n) => fixture("article", `partial-a-${n}`)), tags: [] });
  await check("API: 3 links used", async () => (await kept(api, "demo-a@linklog.test")).includes('"used":3'));
  const beforeA = await kept(api, "demo-a@linklog.test");

  await step("USD 10 of the 50 are given back: it is shown, and nothing else changes");
  await creem({ action: "refund-part", id: A, cents: "1000" });
  await usage(page);
  await check("Usage shows the refund, and that it renews as before", async () => (await says(page, new RegExp(`^Part of a payment for this period was refunded on .*\\. That doesn’t change ${SAME}\\.$`))) && (await says(page, /^Renews on .* for USD.50\.$/)) && (await onSale(page)) === 0);
  await check("API: the same plan, end, limits and links", async () => (await kept(api, "demo-a@linklog.test")) === beforeA);
  await check("The simulated provider: USD 10 given back, and it will charge USD 50", async () => (await renews(A, "USD 50")) && (await provider(A)).includes("(USD 10 given back)"));
  await check("Nothing else is sold", () => refused(api));
  await widthSweep(ctx, "01-part");
  await aria("01-part");

  await step("Demo B pays Pro by the month, is charged twice, and one is given back whole");
  await usage(phone);
  const B = await pay(phone, "Pro", "monthly");
  await check("Pro, paid monthly, renews for USD 10", () => says(phone, /^Renews on .* for USD.10\.$/));
  await apiB.send("POST", "/import", { urls: [1, 2].map((n) => fixture("article", `partial-b-${n}`)), tags: [] });
  await check("API: 2 links used", async () => (await kept(apiB, "demo-b@linklog.test")).includes('"used":2'));
  const beforeB = await kept(apiB, "demo-b@linklog.test"), ONE = new RegExp(`^One of your payments was refunded in full on .*\\. Another one still keeps your plan, so that doesn’t change ${SAME}\\.$`);
  await creem({ action: "twice", id: B });
  await creem({ action: "refund", id: B });
  await usage(phone);
  await check("The phone shows the refund, and that it renews as before", async () => (await says(phone, ONE)) && (await says(phone, /^Renews on .* for USD.10\.$/)) && (await onSale(phone)) === 0);
  await check("API: the same plan, end, limits and links", async () => (await kept(apiB, "demo-b@linklog.test")) === beforeB);
  await check("The simulated provider: two charges, one given back, and it goes on", async () => (await renews(B, "USD 10")) && ((await provider(B)).match(/USD 10 on [^,]*?given back/g) ?? []).length === 1);
  await settle(phone);
  await shot("02-phone-one-of-two", phone);

  await step("The other one is given back too, and the provider's list of payments fails: nothing is taken away on a guess");
  await creem({ action: "hide" });
  await creem({ action: "refund", id: B });
  await usage(phone);
  await check("The phone says that it is being checked", async () => (await says(phone, /^A payment for this period was refunded in full on .*Until we know, nothing changes\.$/)) && (await says(phone, /^Renews on /)) && (await onSale(phone)) === 0);
  await check("API: the same plan, and it is pending", async () => (await kept(apiB, "demo-b@linklog.test")) === beforeB && (await state(apiB)).refund?.kind === "checking" && d1("SELECT 1 FROM payment_cancellations WHERE subscription_id=? AND cancelled_at IS NULL", B).length === 1);
  await check("The simulated provider wasn't asked to cancel", () => renews(B, "USD 10"));
  await settle(phone);
  await shot("03-phone-checking", phone);
  await creem({ action: "show" });
  await check("Once the list works, the cron settles it: Free, and the provider stops", async () => (await state(apiB)).plan === "free" && (await provider(B)).includes(", canceled,"), { timeout: 90_000 });
  await usage(phone);
  await check("The phone says so, with its 2 links kept", async () => (await says(phone, /^Your last payment was refunded, so your account is on Free\./)) && (await kept(apiB, "demo-b@linklog.test")).includes('[{"n":2}]'));

  await step("Demo B buys again, and the events come in the worst order: the refund, the second payment, and the first one last");
  const C = await pay(phone, "Plus", "yearly", "Pay, and confirm later");
  await creem({ action: "twice", id: C });
  await creem({ action: "refund", id: C });
  // Held: checkout.completed, the first payment, the second, its refund.
  await creem({ action: "next" });
  await creem({ action: "last" });
  await creem({ action: "last" });
  await check("With only the second payment and its refund told: Plus, and the provider goes on", async () => { const s = await state(apiB); return s.plan === "plus" && s.refund?.kind === "one" && (await renews(C, "USD 50")); });
  await usage(phone);
  await check("The phone shows the refund", () => says(phone, ONE));
  await creem({ action: "last" });
  await check("With the first one told too: the same", async () => { const s = await state(apiB); return s.plan === "plus" && s.subscription.status === "active" && s.refund?.kind === "one" && (await renews(C, "USD 50")) && (await provider(C)).includes("(USD 50 given back)"); });
  await check("D1: nothing is left to cancel", () => d1("SELECT 1 FROM payment_cancellations WHERE subscription_id=?", C).length === 0);
  await usage(phone);
  await settle(phone);
  await shot("04-phone-worst-order", phone);

  await step("Demo A cancels: a refund doesn't bring it back");
  await creem({ action: "twice", id: A });
  await usage(page);
  await button(page, "Cancel subscription").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel subscription" }).click();
  await check("It ends, and won't renew", () => says(page, /^Ends on .* It won’t renew\./), { timeout: 30_000 });
  await creem({ action: "refund", id: A });
  await usage(page);
  await check("Still ending, with the refund shown", async () => (await says(page, /^Ends on .* It won’t renew\./)) && (await says(page, ONE)) && (await onSale(page)) === 0 && (await provider(A)).includes(", scheduled_cancel,"));
  await settle(page);
  await shot("05-ending");

  await check("No call to the provider's hosts left either browser", () => outside.length === 0);
  await note("99-provider", { a: await provider(A), b: await provider(B), c: await provider(C) });
}) satisfies Journey;
