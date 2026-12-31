// payments (FAC-176, ADR 0016): a subscription's whole life against the fake Creem, on the real local D1. Coming back
// from the checkout gives nothing, and only signed events change the plan that Usage shows:
// first payment, renewal, upgrade, failed payment, cancellation, refund. Forged, repeated and late events change nothing
// wrong, Demo B is untouched, and deleting an account cancels its subscription.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance: Demo A must have no subscription.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { creemSubscription, postCreemEvent, returnUrl, type CreemEvent } from "../../../../qa/video/creem-events";
import { FAKE_CREEM_ENV, isCreem } from "../../../../qa/video/fake-creem";
import { waitForMail } from "../../../../scripts/lib/local-mail";
import type { Journey } from "../scripts/journey";
import { settle } from "../scripts/helpers";

const DAY = 86_400_000;

export default (async ({ page, api, apiAs, ui, d1, step, check, shot, note }) => {
  const now = Math.floor(Date.now() / 1000) * 1000, at = (days: number) => now + days * DAY;
  const month = (from: number) => ({ start: at(from), end: at(from + 30) });
  const state = (who = api) => who.get("/payments/subscription");
  const send = async (event: CreemEvent, secret?: string) => (await postCreemEvent(ui, event, secret)).status;
  const deliver = async (what: string, ...events: CreemEvent[]) => {
    for (const event of events) await check(`${what}: ${event.eventType} is accepted`, async () => (await send(event)) === 200);
  };
  const usage = page.getByRole("region", { name: "Usage" });
  const shows = async (plan: string) => {
    await page.goto(`${ui}/settings/usage`);
    await check(`Usage says ${plan}`, () => usage.getByRole("heading", { name: `Your plan: ${plan}` }).isVisible());
    await settle(page);
  };
  /** Free, with no subscription, and with a payment page open only for the plan given. */
  const free = async (open: string | null, who = api) => JSON.stringify(await state(who)) === JSON.stringify({ plan: "free", endsAt: null, subscription: null, checkout: open && { plan: open, every: "month", open: true } });

  // Creem's real hosts are never asked.
  const asked: string[] = [];
  await page.context().route((url) => isCreem(url.hostname), (route) => (asked.push(route.request().url()), route.abort()));

  await step("Demo A opens a checkout for Plus and comes back from it: still Free, whatever the address says");
  await check("API: no subscription", () => free(null));
  const { url } = await api.send("POST", "/payments/checkout", { plan: "plus" });
  // The payment page and what a person does on it are in subscription.ts. Here the events come by hand, out of order.
  await page.goto(returnUrl(url));
  await check("The browser is back on Usage, and Creem's parameters are gone from the address", () => page.url() === `${ui}/settings/usage`);
  await check("Usage says Free", () => usage.getByRole("heading", { name: "Your plan: Free" }).isVisible());
  await check("API: still no subscription", () => free("plus"));
  await settle(page);
  await shot("01-back-from-checkout-free");

  await step("A forged event is refused; the signed one gives Plus until the end of the paid month");
  const sub = creemSubscription(url), first = sub.paid(at(-30), month(-30));
  await check("Signed with another secret: 401", async () => (await send(first, "not the secret")) === 401);
  await check("API: still Free", () => free("plus"));
  // The renewal comes before the first payment, and both before the checkout's own event.
  await deliver("Out of order", sub.paid(at(0), month(0)), first, sub.completed(at(-30)));
  await check("API: Plus until the renewed month ends", async () => { const s = await state(); return s.plan === "plus" && s.endsAt === new Date(at(30)).toISOString() && s.subscription.status === "active"; });
  await check("D1: the month still starts on the day of the first payment", () => d1("SELECT started_at FROM user_plans")[0]?.started_at === at(-30));
  await shows("Plus");
  await shot("02-usage-plus");

  await step("The same event again changes nothing, and a second subscription is refused");
  const before = JSON.stringify([d1("SELECT * FROM user_plans"), d1("SELECT * FROM payment_subscriptions"), d1("SELECT * FROM payment_events ORDER BY id")]);
  await deliver("Again", first);
  await check("D1: the same rows", () => JSON.stringify([d1("SELECT * FROM user_plans"), d1("SELECT * FROM payment_subscriptions"), d1("SELECT * FROM payment_events ORDER BY id")]) === before);
  await check("API: 409 for another checkout", () => api.send("POST", "/payments/checkout", { plan: "pro" }).then(() => false, (e: Error) => e.message.includes("→ 409")));

  await step("An upgrade changes the plan; a failed payment, a cancellation, a refund of a part and a dispute take nothing away");
  const pro = { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO };
  await deliver("Upgrade", sub.is("update", at(0.1), month(0), pro));
  await deliver("Then", sub.is("past_due", at(0.2), month(0), pro), sub.is("scheduled_cancel", at(0.3), month(0), pro), sub.refund(at(0.4), month(0), { amount: 100 }), sub.dispute(at(0.4)), sub.is("canceled", at(0.5), month(0), pro));
  await check("API: Pro until the same day, cancelled at Creem", async () => { const s = await state(); return s.plan === "pro" && s.endsAt === new Date(at(30)).toISOString() && s.subscription.status === "canceled"; });
  await check("D1: the refund and the dispute are written down", () => d1("SELECT 1 FROM payment_events WHERE type IN ('refund.created','dispute.created')").length === 2);
  await shows("Pro");
  await shot("03-usage-pro");
  await check("API: Demo B has nothing", () => free(null, apiAs(1)));

  await step("Deleting an account cancels its subscription at Creem, and late events bring nothing back");
  const email = `payer-${Date.now() % 1_000_000}@linklog.test`, since = Date.now();
  process.env.LINKLOG_MAIL_DIR = resolve(readFileSync(".cache/verify-linklog/current", "utf8").trim(), ".wrangler/tmp/email");
  await check("A sign-in link is sent", async () => (await fetch(`${ui}/api/auth/sign-in/magic-link`, { method: "POST", headers: { origin: ui, "content-type": "application/json" }, body: JSON.stringify({ email, callbackURL: "/" }) })).ok, { timeout: 75_000 });
  const signedIn = await fetch(await waitForMail(email, "magic", since), { redirect: "manual" });
  const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const as = async (method: string, path: string, body: unknown) => {
    const res = await fetch(`${ui}/api${path}`, { method, headers: { cookie, origin: ui, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}`);
    return (await res.json()) as any;
  };
  const theirs = creemSubscription((await as("POST", "/payments/checkout", { plan: "pro" })).url);
  await deliver("Theirs", theirs.paid(at(0), month(0)));
  await check("D1: they are on Pro", () => d1("SELECT 1 FROM payment_subscriptions WHERE id=?", theirs.id).length === 1);
  await as("DELETE", "/account", { email });
  await check("D1: the subscription was cancelled at the fake Creem", () => d1("SELECT cancelled_at FROM payment_cancellations WHERE subscription_id=?", theirs.id)[0]?.cancelled_at);
  await deliver("Late", theirs.is("canceled", at(0.1), month(0)), theirs.refund(at(0.2), month(0)));
  await check("D1: nothing of that account", () => ["payment_subscriptions", "payment_events"].every((t) => !d1(`SELECT 1 FROM ${t} WHERE ${t === "payment_events" ? "subscription_id" : "id"}=?`, theirs.id).length) && !d1("SELECT 1 FROM payment_checkouts WHERE plan='pro'").length);
  await check("API: Demo A is still on Pro", async () => (await state()).plan === "pro");

  await step("A cancellation that waits is done by the cron");
  d1("INSERT INTO payment_cancellations(subscription_id,requested_at) VALUES('sub_waiting',?)", Date.now());
  await check("D1: cancelled", () => d1("SELECT cancelled_at FROM payment_cancellations WHERE subscription_id='sub_waiting'")[0]?.cancelled_at, { timeout: 60_000 });
  await check("The browser never asked for a Creem host", () => asked.length === 0);
  await note("04-rows", { plans: d1("SELECT plan,started_at,ends_at FROM user_plans"), subscriptions: d1("SELECT plan,status FROM payment_subscriptions"), periods: d1("SELECT starts_at,ends_at FROM payment_periods"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type") });
}) satisfies Journey;
