// The payment page and the subscriptions of the simulated Creem (qa/video/creem-simulator.ts), against the real payment
// routes: everything it does to an account goes in as a signed event.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { askedOf, customerOf, type CreemEvent } from "../qa/video/creem-events";
import { creemSimulator, SIMULATOR_PATH, simulatedCheckout } from "../qa/video/creem-simulator";
import { FAKE_CREEM_ENV, fakeCreem, type FakeCharge } from "../qa/video/fake-creem";
import { runCron } from "./support/env";
import { paymentsWorker, unseal } from "./support/payments";

const ORIGIN = "http://localhost:3000";
let sent: CreemEvent[] = [];
/** What Linklog left to do after its answers. It can call the simulator, which is busy until the answer. */
let background: Promise<unknown>[] = [];
const settled = async () => void (await Promise.all(background));
let w: Awaited<ReturnType<typeof paymentsWorker>>, A: Awaited<ReturnType<typeof w.signIn>>, simulator: ReturnType<typeof creemSimulator>;
afterEach(() => {
  unseal();
  setSystemTime();
});
beforeEach(async () => {
  w = await paymentsWorker();
  A = await w.signIn("a@example.test");
  let stored: string | null = null;
  simulator = creemSimulator({ read: async () => stored, write: async (text) => void (stored = text), deliver: async (event) => (sent.push(event), (await w.send(event, undefined, background)).status) });
  background = [];
  sent = [];
  w.creem.answer = (request) => fakeCreem(request, simulator.checkouts, simulator);
});
const post = async (address: string, fields: Record<string, string>) => (await simulator.handle(new Request(address, { method: "POST", body: new URLSearchParams(fields) })))!;
const open = async (plan = "plus", every?: "month" | "year") => simulatedCheckout(await w.checkout(A, plan, every), ORIGIN);
const control = (fields: Record<string, string>) => post(ORIGIN + SIMULATOR_PATH, fields);
const list = async () => (await simulator.handle(new Request(ORIGIN + SIMULATOR_PATH)))!.text();
const subscription = () => w.rows("SELECT id FROM payment_subscriptions")[0]!.id as string;

test("paying sends the signed events and goes back to where the checkout said", async () => {
  const address = await open("pro");
  expect(address).toStartWith(`${ORIGIN}${SIMULATOR_PATH}/ch_`);
  expect(askedOf(address).success_url).toBe(`${ORIGIN}/settings/usage`);
  const page = await (await simulator.handle(new Request(address)))!.text();
  for (const part of ["Simulated payment", "Linklog Pro, every month", "The paid month ends in", "Pay", "Pay, and confirm later", "Decline the card", "Leave without paying"]) expect(page).toContain(part);
  const res = await post(address, { action: "pay" });
  expect([res.status, res.headers.get("location")!.startsWith(`${ORIGIN}/settings/usage?checkout_id=ch_`)]).toEqual([303, true]);
  expect(await w.state(A)).toMatchObject({ plan: "pro", subscription: { status: "active" } });
  // A second click pays nothing more.
  await post(address, { action: "pay" });
  expect(w.rows("SELECT * FROM payment_periods")).toHaveLength(1);
});

test("each page says the total and for how long, and each payment is written down with that amount and no other", async () => {
  for (const [plan, every, total] of [["plus", "month", 5], ["plus", "year", 50], ["pro", "month", 10], ["pro", "year", 100]] as const) {
    A = await w.signIn(`${plan}-${every}@example.test`);
    const address = await open(plan, every), page = await (await simulator.handle(new Request(address)))!.text();
    expect(page).toContain(`Total today: <strong>USD ${total}</strong>, for a ${every}. Then USD ${total} every ${every} until you cancel.`);
    expect(page.includes(`12 monthly payments would be USD ${plan === "plus" ? 60 : 120}: a year saves USD ${plan === "plus" ? 10 : 20}.`)).toBe(every === "year");
    await post(address, { action: "decline" });
    expect(await list()).not.toContain(`Charged: USD ${total} on`);
    await post(address, { action: "pay" });
    await post(address, { action: "pay" });
    expect((await list()).split(`Charged: USD ${total} on`)).toHaveLength(2);
    expect(sent.at(-1)!.object).toMatchObject({ product: { price: total * 100, currency: "USD" }, last_transaction: { amount: total * 100, amount_paid: total * 100, currency: "USD" } });
  }
});

test("the next charge is the same price, on the day the period ends; a cancelled one has none, until that is taken back", async () => {
  await post(await open("pro"), { action: "pay" });
  const { endsAt } = await w.state(A), id = subscription();
  expect(await list()).toMatch(new RegExp(`Charged: USD 10 on [^,<]+\\. Next charge: USD 10 on ${endsAt}`));
  await simulator.cancelled(id, "scheduled");
  expect([(await list()).includes("Next charge"), (await list()).includes("Take the cancellation back")]).toEqual([false, true]);
  await control({ action: "resume", id });
  expect(await list()).toContain(`Next charge: USD 10 on ${endsAt}`);
  expect(await w.state(A)).toMatchObject({ endsAt, subscription: { status: "active" } });
  await simulator.cancelled(id, "scheduled");
  setSystemTime(new Date(endsAt!));
  // Once it is over there is nothing to take back.
  expect(await list()).not.toContain("Take the cancellation back");
  await control({ action: "resume", id });
  await control({ action: "renew", id });
  expect((await list()).match(/Charged: (.*)/)![1]).not.toContain(",");
});

test("a declined card or leaving gives nothing", async () => {
  const address = await open(), declined = await post(address, { action: "decline" });
  expect([declined.status, (await declined.text()).includes("The card was declined")]).toEqual([200, true]);
  expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: null, checkout: { plan: "plus", every: "month", open: true } });
  expect(w.rows("SELECT * FROM payment_events")).toEqual([]);
  // It can still be paid, and it is the page that choosing again gives.
  expect(await open()).toBe(address);
  await post(address, { action: "pay" });
  expect(await w.state(A)).toMatchObject({ plan: "plus" });
});

test("a payment confirmed later arrives one event at a time", async () => {
  await post(await open(), { action: "later" });
  expect(await w.state(A)).toMatchObject({ plan: "free", subscription: null });
  await expect(open()).rejects.toThrow("409");
  await control({ action: "next" });
  expect(await w.state(A)).toMatchObject({ plan: "free", subscription: { status: "active" } });
  await control({ action: "next" });
  expect(await w.state(A)).toMatchObject({ plan: "plus" });
});

test("a payment left processing is completed with its first event", async () => {
  const address = await open();
  await post(address, { action: "processing" });
  await expect(open("pro")).rejects.toThrow("payment-pending");
  expect(await w.state(A)).toMatchObject({ subscription: null, checkout: { plan: "plus", every: "month", open: false } });
  await control({ action: "next" });
  await control({ action: "next" });
  expect(await w.state(A)).toMatchObject({ plan: "plus", checkout: null });
});

test("Creem slow to know of a payment: the same page is given back, and it can't be paid again", async () => {
  const address = await open();
  await post(address, { action: "slow" });
  expect(await open()).toBe(address);
  expect((await simulator.handle(new Request(address)))!.status).toBe(303);
  await post(address, { action: "pay" });
  for (let i = 0; i < 2; i++) await control({ action: "next" });
  expect(await w.state(A)).toMatchObject({ plan: "plus", checkout: null });
  expect(w.rows("SELECT * FROM payment_periods")).toHaveLength(1);
});

test("an expired page can't be paid, and one that was paid can't expire", async () => {
  const address = await open(), id = askedOf(address).checkoutId;
  await control({ action: "expire", id });
  const late = await post(address, { action: "pay" });
  expect([late.status, (await late.text()).includes("Nothing was charged")]).toEqual([410, true]);
  expect(w.rows("SELECT * FROM payment_events")).toEqual([]);
  const next = await open("pro");
  await post(next, { action: "pay" });
  await control({ action: "expire", id: askedOf(next).checkoutId });
  expect(await w.state(A)).toMatchObject({ plan: "pro" });
  expect((await post(next, { action: "pay" })).status).toBe(303);
  expect(w.rows("SELECT * FROM payment_periods")).toHaveLength(1);
});

test("a subscription renews, fails, is cancelled by Linklog and ends", async () => {
  await post(await open(), { action: "pay", time: "short" });
  const { endsAt } = await w.state(A), left = Date.parse(endsAt!) - Date.now();
  expect(left > 0 && left <= 60_000).toBe(true);
  const id = subscription();
  await control({ action: "fail", id });
  expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt, subscription: { status: "past_due" } });
  // Not before the paid period ends.
  await control({ action: "renew", id });
  expect(await w.state(A)).toMatchObject({ endsAt });
  setSystemTime(new Date(endsAt!));
  await control({ action: "renew", id });
  expect(Date.parse((await w.state(A)).endsAt!)).toBeGreaterThan(Date.parse(endsAt!) + 26 * 86_400_000);
  await simulator.cancelled(id, "scheduled");
  expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "scheduled_cancel" } });
  await control({ action: "end", id });
  expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "canceled" } });
});

test("asked about a subscription, it says how it is now, whatever its events have told; one it didn't sell it doesn't know", async () => {
  await post(await open(), { action: "pay" });
  const { endsAt } = await w.state(A), id = subscription(), ask = async (id: string) => {
    const res = await fakeCreem(new Request(`https://test-api.creem.io/v1/subscriptions?subscription_id=${id}`, { headers: { "x-api-key": FAKE_CREEM_ENV.CREEM_API_KEY } }), simulator.checkouts, simulator);
    return [res.status, await res.json()];
  };
  expect(await ask(id)).toMatchObject([200, { id, mode: "test", status: "active", current_period_end_date: endsAt }]);
  await control({ action: "hold" });
  setSystemTime(new Date(endsAt!));
  await control({ action: "renew", id });
  await control({ action: "end", id });
  const [, now] = (await ask(id)) as [number, { status: string; current_period_end_date: string }];
  expect([now.status, now.current_period_end_date > endsAt!]).toEqual(["canceled", true]);
  expect((await ask("sub_other"))[0]).toBe(404);
  // The end first, and then what came before it.
  expect(await list()).toContain("Send the last event first");
  await control({ action: "last" });
  expect(w.rows("SELECT status FROM payment_subscriptions")).toEqual([{ status: "canceled" }]);
  await control({ action: "next" });
  expect(w.rows("SELECT * FROM payment_periods")).toHaveLength(2);
  // What is cancelled stays so.
  await simulator.cancelled(id, "scheduled");
  expect((await ask(id))[1]).toMatchObject({ status: "canceled" });
});

test("a month bought on a day the next one doesn't have ends on its last day, like the plan's own", async () => {
  setSystemTime(new Date("2027-01-31T10:00:00.000Z"));
  try {
    A = await w.signIn("late@example.test");
    await post(await open(), { action: "pay" });
    expect((await w.state(A)).endsAt).toBe("2027-02-28T10:00:00.000Z");
  } finally {
    setSystemTime();
  }
});

test("a year is sold, renewed and shown as a year; a short one is a year about to end", async () => {
  setSystemTime(new Date("2028-02-29T10:00:00.000Z"));
  try {
    A = await w.signIn("yearly@example.test");
    const address = await open("pro", "year"), page = await (await simulator.handle(new Request(address)))!.text();
    for (const part of ["Linklog Pro, every year", "The paid year ends in", "A year"]) expect(page).toContain(part);
    await post(address, { action: "pay" });
    expect(await w.state(A)).toMatchObject({ plan: "pro", endsAt: "2029-02-28T10:00:00.000Z", subscription: { every: "year" } });
    expect(await (await simulator.handle(new Request(ORIGIN + SIMULATOR_PATH)))!.text()).toContain("Pro every year, active, paid until 2029-02-28T10:00:00.000Z");
    setSystemTime(new Date("2029-02-28T10:00:00.000Z"));
    w.db.sqlite.query("UPDATE session SET expiresAt=?").run("2029-03-01T10:00:00.000Z");
    await control({ action: "renew", id: subscription() });
    expect((await w.state(A)).endsAt).toBe("2030-02-28T10:00:00.000Z");
    setSystemTime(new Date("2028-02-29T10:00:00.000Z"));
    const B = await w.signIn("short@example.test");
    await post(simulatedCheckout(await w.checkout(B, "plus", "year"), ORIGIN), { action: "pay", time: "short" });
    expect(w.planRow(B.userId)).toMatchObject({ plan: "plus", started_at: Date.parse("2027-02-28T10:01:00.000Z"), ends_at: Date.parse("2028-02-29T10:01:00.000Z") });
  } finally {
    setSystemTime();
  }
});

test("a cancellation can be confirmed later too, and one it didn't sell says nothing", async () => {
  await post(await open(), { action: "pay" });
  await control({ action: "hold" });
  await simulator.cancelled(subscription(), "scheduled");
  expect(await w.state(A)).toMatchObject({ subscription: { status: "active" } });
  expect(await (await simulator.handle(new Request(ORIGIN + SIMULATOR_PATH)))!.text()).toContain("1 event waiting");
  await control({ action: "next" });
  expect(await w.state(A)).toMatchObject({ subscription: { status: "scheduled_cancel" } });
  await simulator.cancelled("sub_other", "immediate");
  expect(w.rows("SELECT * FROM payment_subscriptions")).toHaveLength(1);
});

test("answers only its own addresses", async () => {
  expect(await simulator.handle(new Request(`${ORIGIN}/api/__qa/health`))).toBeNull();
  expect((await simulator.handle(new Request(`${ORIGIN}${SIMULATOR_PATH}/ch_1`)))!.status).toBe(404);
});

for (const [plan, every, price] of [["plus", "month", 5], ["pro", "month", 10], ["plus", "year", 50], ["pro", "year", 100]] as const)
  test(`the last payment given back, ${plan} by the ${every}: Linklog stops the renewal, and nothing is charged again`, async () => {
    await post(await open(plan, every), { action: "pay" });
    const id = subscription(), { endsAt } = await w.state(A);
    await control({ action: "refund-part", id });
    await settled();
    expect([await list(), await w.state(A)]).toEqual([expect.stringContaining(`Next charge: USD ${price} on ${endsAt}`), expect.objectContaining({ plan, endsAt })]);
    await control({ action: "refund", id });
    await settled();
    expect(await list()).toContain(`(USD ${price} given back)`);
    expect(await list()).toContain(", canceled, paid until");
    expect(await list()).not.toContain("Next charge");
    expect(await w.state(A)).toMatchObject({ plan: "free", refunded: true, settling: true, subscription: { status: "canceled" } });
    setSystemTime(new Date(endsAt!));
    await control({ action: "renew", id });
    expect((await list()).match(/Charged: (.*)/)![1]).not.toContain(",");
  });

test("one of two payments for the same time given back: both are listed, and it goes on until the other is too", async () => {
  await post(await open("plus", "year"), { action: "pay" });
  const id = subscription(), before = await w.state(A);
  await control({ action: "refund-part", id, cents: "1000" });
  await control({ action: "twice", id });
  await control({ action: "refund", id });
  await settled();
  expect((await list()).match(/Charged: (.*?)\. /)![1]!.split(", ").map((c) => c.replace(/ on \S+/, ""))).toEqual(["USD 50 (USD 10 given back)", "USD 50 (USD 50 given back)"]);
  expect(simulatorCharges(await simulator.charges(customerOf(id)))).toEqual([["refunded", 5000, id], ["partialRefund", 1000, id]]);
  expect([(await list()).includes("Next charge: USD 50"), await w.state(A)]).toEqual([true, { ...before, refund: { at: expect.any(String), kind: "one" } }] as never);
  // The list fails, so the last one given back takes nothing away yet.
  await control({ action: "hide" });
  await control({ action: "refund", id });
  await settled();
  expect([(await list()).includes("Next charge: USD 50"), (await w.state(A)).refund!.kind]).toEqual([true, "checking"]);
  await control({ action: "show" });
  await runCron(w.env);
  expect([(await list()).includes("Next charge"), (await w.state(A)).plan]).toEqual([false, "free"]);
});
const simulatorCharges = (charges: FakeCharge[] | false) => (charges || []).map((c) => [c.status, c.refunded_amount, c.subscription]);

test("cancellations that fail stop nothing until they work again", async () => {
  await post(await open(), { action: "pay" });
  const id = subscription();
  await control({ action: "break" });
  await control({ action: "refund", id });
  await settled();
  expect(await list()).toContain("Next charge: USD 5");
  expect(await w.state(A)).toMatchObject({ plan: "free", refunded: true, subscription: { status: "active" } });
  await control({ action: "mend" });
  await runCron(w.env);
  expect(await list()).not.toContain("Next charge");
  expect(await w.state(A)).toMatchObject({ subscription: { status: "canceled" } });
});
