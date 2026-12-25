// The payment page and the subscriptions of the simulated Creem (qa/video/creem-simulator.ts), against the real payment
// routes: everything it does to an account goes in as a signed event.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { askedOf } from "../qa/video/creem-events";
import { creemSimulator, SIMULATOR_PATH, simulatedCheckout } from "../qa/video/creem-simulator";
import { paymentsWorker, unseal } from "./support/payments";

const ORIGIN = "http://localhost:3000";
let w: Awaited<ReturnType<typeof paymentsWorker>>, A: Awaited<ReturnType<typeof w.signIn>>, simulator: ReturnType<typeof creemSimulator>;
afterEach(unseal);
beforeEach(async () => {
  w = await paymentsWorker();
  A = await w.signIn("a@example.test");
  let stored: string | null = null;
  simulator = creemSimulator({ read: async () => stored, write: async (text) => void (stored = text), deliver: async (event) => (await w.send(event)).status });
});
const post = async (address: string, fields: Record<string, string>) => (await simulator.handle(new Request(address, { method: "POST", body: new URLSearchParams(fields) })))!;
const open = async (plan = "plus") => simulatedCheckout(await w.checkout(A, plan), ORIGIN);
const control = (fields: Record<string, string>) => post(ORIGIN + SIMULATOR_PATH, fields);
const subscription = () => w.rows("SELECT id FROM payment_subscriptions")[0]!.id as string;

test("paying sends the signed events and goes back to where the checkout said", async () => {
  const address = await open("pro");
  expect(address).toStartWith(`${ORIGIN}${SIMULATOR_PATH}/ch_`);
  expect(askedOf(address).success_url).toBe(`${ORIGIN}/settings/usage`);
  const page = await (await simulator.handle(new Request(address)))!.text();
  for (const part of ["Simulated payment", "Linklog Pro", "Pay", "Pay, and confirm later", "Decline the card", "Leave without paying"]) expect(page).toContain(part);
  const res = await post(address, { action: "pay" });
  expect([res.status, res.headers.get("location")!.startsWith(`${ORIGIN}/settings/usage?checkout_id=ch_`)]).toEqual([303, true]);
  expect(await w.state(A)).toMatchObject({ plan: "pro", subscription: { status: "active" } });
  // A second click pays nothing more.
  await post(address, { action: "pay" });
  expect(w.rows("SELECT * FROM payment_periods")).toHaveLength(1);
});

test("a declined card or leaving gives nothing", async () => {
  const address = await open(), declined = await post(address, { action: "decline" });
  expect([declined.status, (await declined.text()).includes("The card was declined")]).toEqual([200, true]);
  expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: null });
  expect(w.rows("SELECT * FROM payment_events")).toEqual([]);
});

test("a payment confirmed later arrives one event at a time", async () => {
  await post(await open(), { action: "later" });
  expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: null });
  await control({ action: "next" });
  expect(await w.state(A)).toMatchObject({ plan: "free", subscription: { status: "active" } });
  await control({ action: "next" });
  expect(await w.state(A)).toMatchObject({ plan: "plus" });
});

test("a subscription renews, fails, is cancelled by Linklog and ends", async () => {
  await post(await open(), { action: "pay", month: "short" });
  const { endsAt } = await w.state(A), left = Date.parse(endsAt!) - Date.now();
  expect(left > 0 && left <= 60_000).toBe(true);
  const id = subscription();
  await control({ action: "fail", id });
  expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt, subscription: { status: "past_due" } });
  await control({ action: "renew", id });
  expect(Date.parse((await w.state(A)).endsAt!)).toBeGreaterThan(Date.parse(endsAt!) + 26 * 86_400_000);
  await simulator.cancelled(id, "scheduled");
  expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "scheduled_cancel" } });
  await control({ action: "end", id });
  expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "canceled" } });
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
