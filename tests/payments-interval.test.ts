// FAC-176: moving a live plan from the month to the year, or back, when the period already paid ends. Linklog keeps the
// choice and asks the provider only not to renew; the other interval is then paid for by hand, on a page that opens only
// once nothing can still be charged for the last one. Against the simulated Creem (qa/video/creem-simulator.ts).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type { CreemEvent } from "../qa/video/creem-events";
import { askedOf, creemSubscription } from "../qa/video/creem-events";
import { creemSimulator, SIMULATOR_PATH, simulatedCheckout } from "../qa/video/creem-simulator";
import { FAKE_CREEM_ENV, fakeCreem } from "../qa/video/fake-creem";
import type { PayEvery } from "../src/types";
import { addMonths } from "../worker/plans";
import { orders, paymentsWorker, unseal } from "./support/payments";

const ORIGIN = "http://localhost:3000", DAY = 86_400_000, START = Date.parse("2027-01-31T10:00:00.000Z");
const other = (every: PayEvery): PayEvery => (every === "year" ? "month" : "year");
const iso = (ms: number) => new Date(ms).toISOString();
const after = (start: number, every: PayEvery) => addMonths(start, every === "year" ? 12 : 1);
type Who = { cookie: string; userId: string };
let w: Awaited<ReturnType<typeof paymentsWorker>>, A: Who, B: Who, simulator: ReturnType<typeof creemSimulator>;
let stored: string | null;
/** Every signed event the simulator sent, to send again or in another order. */
let sent: CreemEvent[];

const start = async (overrides = {}) => {
  w = await paymentsWorker(overrides);
  [A, B] = [await w.signIn("a@example.test"), await w.signIn("b@example.test")];
  stored = null;
  sent = [];
  simulator = creemSimulator({ read: async () => stored, write: async (text) => void (stored = text), deliver: async (event) => (sent.push(event), (await w.send(event)).status) });
  w.creem.answer = simulated;
};
/** The fake API and what the simulator does about each call, as in the QA Worker. */
const simulated = (request: Request) => fakeCreem(request, simulator.checkouts, simulator);
beforeEach(async () => {
  setSystemTime(new Date(START));
  await start();
});
afterEach(() => {
  unseal();
  setSystemTime();
});
/** The clock moves on, with the sessions still alive. */
const travel = (ms: number) => {
  setSystemTime(new Date(ms));
  w.db.sqlite.query("UPDATE session SET expiresAt=?").run(iso(ms + DAY));
};
const post = (address: string, fields: Record<string, string>) => simulator.handle(new Request(address, { method: "POST", body: new URLSearchParams(fields) }));
const control = (action: string, id = "") => post(ORIGIN + SIMULATOR_PATH, { action, id });
const pay = async (url: string) => {
  await post(simulatedCheckout(url, ORIGIN), { action: "pay" });
  return askedOf(url).checkoutId.replace("ch_", "sub_");
};
const buy = async (every: PayEvery, plan = "plus", who = A) => pay(await w.checkout(who, plan, every));
const state = (who = A) => w.state(who);
const ask = async (every: unknown, { who = A, at, ...more }: { who?: Who; at?: unknown } & Record<string, unknown> = {}) => {
  const res = await w.call("/api/payments/interval", { cookie: who.cookie, body: { every, at: at === undefined ? (await state(who)).interval?.at : at, ...more } });
  return { status: res.status, ...((await res.json()) as { requested?: boolean; code?: string; error?: string }) };
};
const cancel = async (who = A) => (await w.call("/api/payments/cancel", { cookie: who.cookie, body: {} })).status;
const check = async (who = A) => (await w.call("/api/payments/check", { cookie: who.cookie, body: {} })).status;
/** What asking for a payment page answers, when it isn't one. */
const refusal = async (every: PayEvery, plan = "plus") => {
  const res = await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan, every } });
  return [res.status, ((await res.json()) as { code?: string }).code];
};
const SUBSCRIBED = [409, "already-subscribed"], NOT_OVER = [409, "not-over"];
const periods = () => w.rows("SELECT starts_at,ends_at FROM payment_periods ORDER BY starts_at") as { starts_at: number; ends_at: number }[];
const called = (method: string, path: RegExp) => w.creem.calls.filter((c) => c.method === method && path.test(new URL(c.url).pathname));
const pages = () => called("POST", /\/checkouts$/).length;
const cancels = () => called("POST", /\/cancel$/);
const reads = () => called("GET", /\/subscriptions$/);
const quiet = async <T,>(work: () => Promise<T>) => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    return [await work(), log.mock.calls.map(String).join()] as const;
  } finally {
    log.mockRestore();
  }
};
const usage = async (who = A) => (await (await w.call("/api/usage/summary", { cookie: who.cookie })).json()) as { plan: { resetsAt: string; limits: { meter: string; used: number; max: number }[] } };

for (const now of ["month", "year"] as const) {
  const next = other(now), end = after(START, now);
  describe(`from the ${now} to the ${next}`, () => {
    test("choosing it only asks not to renew: nothing is charged and the plan stays; once over, the other one is paid by hand", async () => {
      const id = await buy(now), row = w.planRow(A.userId);
      expect(await state()).toMatchObject({ subscription: { every: now }, interval: { at: iso(end), chosen: null } });
      travel(START + 3 * DAY);
      expect(await ask(next)).toEqual({ status: 200, requested: true });

      // The only call: not to renew. No upgrade, no other product and no page.
      expect(w.creem.calls.slice(1)).toEqual([{ method: "POST", url: `https://creem-simulator.invalid/v1/subscriptions/${id}/cancel`, body: { mode: "scheduled", onExecute: "cancel" } }]);
      const chosen = { plan: "plus", endsAt: iso(end), subscription: { plan: "plus", every: now, status: "scheduled_cancel" }, checkout: null, interval: { at: iso(end), chosen: next } };
      expect(await state()).toEqual(chosen);
      expect([w.planRow(A.userId), periods()]).toEqual([row, [{ starts_at: START, ends_at: end }]]);
      expect(sent.map((e) => e.eventType)).toEqual(["checkout.completed", "subscription.paid", "subscription.scheduled_cancel"]);

      // Not a moment before what was paid ends.
      travel(end - 1);
      expect(await state()).toEqual(chosen);
      expect(await refusal(next)).toEqual(SUBSCRIBED);
      // Over, and Creem hasn't said that it is cancelled.
      travel(end);
      expect(await state()).toMatchObject({ plan: "free", endsAt: null, subscription: { status: "scheduled_cancel" }, interval: { at: null, chosen: next } });
      expect(await refusal(next)).toEqual(SUBSCRIBED);
      await control("end", id);
      // Cancelled, and Creem hasn't been asked whether it charged for more: nothing is on offer.
      expect(await state()).toMatchObject({ plan: "free", subscription: { status: "canceled" }, interval: { at: null, chosen: next }, settling: true });
      expect([pages(), reads().length]).toEqual([1, 0]);
      expect(await check()).toBe(200);
      expect(reads().map((c) => new URL(c.url).search)).toEqual([`?subscription_id=${id}`]);
      expect(await state()).not.toHaveProperty("settling");

      // They come back a day later. It is another subscription, for a period of its own.
      travel(end + DAY);
      const second = await buy(next);
      expect(second).not.toBe(id);
      expect(await state()).toEqual({ plan: "plus", endsAt: iso(after(end + DAY, next)), subscription: { plan: "plus", every: next, status: "active" }, checkout: null, interval: { at: iso(after(end + DAY, next)), chosen: null } });
      expect(periods()).toEqual([{ starts_at: START, ends_at: end }, { starts_at: end + DAY, ends_at: after(end + DAY, next) }]);
      expect([pages(), reads().length, cancels().length, w.rows("SELECT * FROM alerts")]).toEqual([2, 1, 1, []]);
      // And it renews as any other.
      travel(after(end + DAY, next));
      await control("renew", second);
      expect((await state()).endsAt).toBe(iso(after(after(end + DAY, next), next)));
    });

    test("never paid again: Free from that moment, for good, with nothing charged", async () => {
      const id = await buy(now);
      await ask(next);
      travel(end);
      await control("renew", id);
      await control("end", id);
      await check();
      travel(end + 400 * DAY);
      expect(await state()).toMatchObject({ plan: "free", interval: { at: null, chosen: next } });
      expect([periods().length, pages()]).toEqual([1, 1]);
    });

    test("what will be paid for can be chosen again until the end, with nothing more to ask of Creem", async () => {
      const id = await buy(now);
      await ask(next);
      for (const every of [now, next, now] as const) {
        expect(await ask(every)).toMatchObject({ status: 200 });
        expect(await state()).toMatchObject({ subscription: { status: "scheduled_cancel" }, interval: { at: iso(end), chosen: every } });
      }
      expect(cancels()).toHaveLength(1);
      // Going back to the first one doesn't make it renew.
      travel(end);
      await control("renew", id);
      expect([await state(), periods().length]).toMatchObject([{ plan: "free", interval: { chosen: now } }, 1]);
      for (const at of [iso(end)]) expect(await ask(next, { at })).toMatchObject({ status: 409, code: "interval-refused" });
    });

    test("cancelling drops the choice: the plan just ends", async () => {
      for (const confirmed of [true, false]) {
        travel(START);
        await start();
        await buy(now);
        if (!confirmed) await control("hold");
        await ask(next);
        expect(await cancel()).toBe(200);
        while (!confirmed && (JSON.parse(stored!) as { held: unknown[] }).held.length) await control("next");
        expect(await state()).toEqual({ plan: "plus", endsAt: iso(end), subscription: { plan: "plus", every: now, status: "scheduled_cancel" }, checkout: null });
        for (const every of [now, next]) expect(await ask(every, { at: iso(end) })).toMatchObject({ status: 409, code: "interval-refused" });
      }
    });

    test("a payment that failed before the end: it can still be chosen, and what was paid stays", async () => {
      const id = await buy(now);
      await control("fail", id);
      expect(await ask(next)).toMatchObject({ status: 200 });
      expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(end), subscription: { status: "scheduled_cancel" }, interval: { chosen: next } });
    });

    test("every order of its events, each sent twice, ends the same", async () => {
      const id = await buy(now);
      await ask(next);
      await control("resume", id);
      travel(START + 1000);
      await ask(next);
      travel(end);
      await control("end", id);
      const [final, plan] = [await state(), w.planRow(A.userId)], events = sent.filter((e) => e.eventType !== "checkout.completed");
      expect([final.interval, final.settling, events.length]).toEqual([{ at: null, chosen: next }, true, 5]);
      const { asked_every, asked_at } = w.rows("SELECT asked_every,asked_at FROM payment_subscriptions")[0]! as { asked_every: string; asked_at: number };
      for (const order of orders(events)) {
        for (const table of ["user_plans", "payment_subscriptions", "payment_events"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
        const [first, ...rest] = order;
        await w.deliver(first!, first!);
        w.db.sqlite.query("UPDATE payment_subscriptions SET asked_every=?,asked_at=?").run(asked_every, asked_at);
        await w.deliver(...rest.flatMap((e) => [e, e]));
        expect([order.map((e) => e.created_at), await state(), w.planRow(A.userId)]).toEqual([order.map((e) => e.created_at), final, plan]);
      }
    }, 60_000);
  });
}

describe("nothing is on sale until Creem rules out another charge", () => {
  const end = after(START, "month");
  /** A month of Plus, chosen to go on by the year, that is over and cancelled. */
  const over = async () => {
    const id = await buy("month");
    await ask("year");
    travel(end);
    await control("end", id);
    return id;
  };
  /** Creem answers `more` about the subscription, whatever the simulator has. */
  const says = (more: Record<string, unknown> | (() => Response)) =>
    (w.creem.answer = async (request) => {
      if (request.method !== "GET" || !request.url.includes("/subscriptions?")) return simulated(request);
      return typeof more === "function" ? more() : Response.json({ ...((await (await simulated(request)).json()) as object), ...more });
    });

  test("while it says anything else, or another period, or doesn't answer, no page opens; then the same request opens it", async () => {
    await over();
    for (const status of ["active", "scheduled_cancel", "past_due", "paused", "trialing", "unpaid"]) {
      says({ status });
      expect([status, await check(), await refusal("year"), (await state()).settling]).toEqual([status, 200, NOT_OVER, true]);
    }
    for (const current_period_end_date of [iso(after(end, "month")), iso(end + 1), iso(end - 1)]) {
      says({ current_period_end_date });
      expect([await check(), await refusal("year"), (await state()).settling]).toEqual([200, NOT_OVER, true]);
    }
    const failures: (() => Response)[] = [() => new Response("no", { status: 500 }), () => new Response("no", { status: 404 }), () => { throw new Error("reset"); }, () => Response.json({ id: "sub_other", status: "canceled", current_period_end_date: iso(end) }), () => Response.json({}), () => new Response("<html>")];
    for (const answer of failures) {
      says(answer);
      const [answers, log] = await quiet(async () => [await check(), await refusal("year"), (await state()).settling]);
      expect(answers).toEqual([502, [502, "payments-unavailable"], true]);
      expect(log).not.toMatch(/sub_/);
    }
    // Whatever it says, it is never what gives or takes a plan, or what changes the status.
    expect([pages(), w.planRow(A.userId)!.ends_at, (await state()).subscription!.status]).toEqual([1, end, "canceled"]);
    w.creem.answer = simulated;
    expect(await w.checkout(A, "plus", "year")).toStartWith("https://checkout.");
    expect(pages()).toBe(2);
  });

  test("the call has the key, follows no redirect and can't hang", async () => {
    await over();
    await check();
    expect(new URL(w.creem.calls.at(-1)!.url).origin).toBe("https://creem-simulator.invalid");
    expect(w.creem.inits.at(-1)).toEqual({ redirect: "manual", limited: true });
  });

  test("it renewed just before it was cancelled, and that payment's event is late: no page meanwhile, and then the month it paid for", async () => {
    const id = await buy("month");
    await ask("year");
    // Taken back at the provider, renewed and cancelled there, and only the last of it is heard.
    await control("hold");
    await control("resume", id);
    travel(end);
    await control("renew", id);
    await control("end", id);
    await control("last");
    expect(await state()).toMatchObject({ plan: "free", subscription: { status: "canceled" }, interval: { chosen: "year" }, settling: true });
    expect([await check(), await refusal("year"), await refusal("month"), await refusal("month", "pro")]).toEqual([200, NOT_OVER, NOT_OVER, NOT_OVER]);
    await control("next");
    await control("next");
    const second = after(end, "month");
    expect(await state()).toEqual({ plan: "plus", endsAt: iso(second), subscription: { plan: "plus", every: "month", status: "canceled" }, checkout: null });
    expect(await refusal("year")).toEqual(SUBSCRIBED);
    travel(second);
    expect((await buy("year")).length).toBeGreaterThan(0);
    expect(periods().map((p) => p.starts_at)).toEqual([START, end, second]);
  });

  test("a late payment for a period nobody knew of has to be confirmed again, whatever was confirmed before", async () => {
    const id = await over(), sub = sent.at(-1)!;
    await check();
    expect(await state()).not.toHaveProperty("settling");
    const late = { ...sent.find((e) => e.eventType === "subscription.paid")!, id: "evt_late", created_at: end };
    late.object = { ...late.object, updated_at: iso(end), last_transaction: { period_start: end, period_end: end + DAY } };
    await w.deliver(late);
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(end + DAY), subscription: { status: "canceled" } });
    travel(end + DAY);
    expect(await state()).toMatchObject({ plan: "free", settling: true });
    expect([sub.object.id, await refusal("year")]).toEqual([id, NOT_OVER]);
  });

  test("news of another period while the page is being opened: it is not given out", async () => {
    await over();
    const paid = sent.find((e) => e.eventType === "subscription.paid")!, short = { period_start: end, period_end: end + 1 };
    travel(end + DAY);
    w.creem.answer = async (request) => {
      const answer = await simulated(request);
      if (request.url.endsWith("/checkouts")) {
        await w.deliver({ ...paid, id: "evt_late", created_at: end, object: { ...paid.object, updated_at: iso(end), last_transaction: short } });
        w.creem.answer = simulated;
      }
      return answer;
    };
    expect(await refusal("year")).toEqual(NOT_OVER);
    expect(w.rows("SELECT 1 FROM payment_checkouts")).toEqual([]);
  });

  test("more time given by hand, as the docs say, only moves the day it can be paid again", async () => {
    const id = await buy("month"), extra = end + 10 * DAY;
    await cancel();
    w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at,granted) VALUES(?,?,?,1)").run(id, end, extra);
    w.db.sqlite.query("UPDATE user_plans SET ends_at=?").run(extra);
    travel(end);
    await control("end", id);
    expect(await refusal("month")).toEqual(SUBSCRIBED);
    travel(extra);
    expect(await state()).toMatchObject({ plan: "free", settling: true });
    expect((await w.checkout(A)).length).toBeGreaterThan(0);
  });

  test("time given by hand that Creem then charged for counts as charged, and an operator hears that it gave nothing new", async () => {
    const id = await buy("month"), second = after(end, "month");
    w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at,granted) VALUES(?,?,?,1)").run(id, end, second);
    travel(end);
    await control("renew", id);
    expect(w.rows("SELECT cause FROM alerts")).toEqual([{ cause: "no_new_time" }]);
    await cancel();
    travel(second);
    await control("end", id);
    expect((await w.checkout(A)).length).toBeGreaterThan(0);
  });

  test("asked twice at once, or from two tabs, it is one page and one payment", async () => {
    await over();
    const urls = await Promise.all([1, 2, 3].map(() => w.checkout(A, "plus", "year")));
    expect(new Set(urls).size).toBe(1);
    expect(await refusal("month")).toEqual([409, "checkout-open"]);
    await pay(urls[0]!);
    await pay(urls[0]!);
    expect(periods()).toHaveLength(2);
  });

  test("the same holds for someone who only cancelled, and for any plan; an account that never paid is asked nothing", async () => {
    const id = await buy("month");
    await cancel();
    travel(end);
    await control("end", id);
    expect(await state()).toMatchObject({ plan: "free", settling: true });
    says({ status: "active" });
    expect(await refusal("month", "pro")).toEqual(NOT_OVER);
    w.creem.answer = simulated;
    expect((await w.checkout(A, "pro")).length).toBeGreaterThan(0);
    const before = reads().length;
    expect(await check(B)).toBe(200);
    expect((await w.checkout(B)).length).toBeGreaterThan(0);
    expect(reads()).toHaveLength(before);
  });

  test("while there is paid time, or a subscription that isn't cancelled, Creem isn't asked", async () => {
    const id = await buy("month");
    await ask("year");
    await check();
    await control("end", id);
    await check();
    expect(await state()).toMatchObject({ plan: "plus", subscription: { status: "canceled" }, interval: { chosen: "year" } });
    expect(await state()).not.toHaveProperty("settling");
    expect([await refusal("year"), reads().length]).toEqual([SUBSCRIBED, 0]);
  });
});

// The end of a cancelled period can come late, and as `subscription.expired`, not `subscription.canceled`, with the status `canceled` and the end it always had.
describe("the end is told 13 hours late, as subscription.expired", () => {
  const HOUR = 3_600_000;
  for (const now of ["month", "year"] as const) {
    const next = other(now), end = after(START, now), told = end + 13 * HOUR;
    const waiting = { plan: "free", endsAt: null, subscription: { plan: "plus", every: now, status: "scheduled_cancel" }, checkout: null, interval: { at: null, chosen: next } };
    /** Over for `told - end`, with nothing heard. */
    const unheard = async () => {
      const id = await buy(now);
      await ask(next);
      travel(end);
      return id;
    };

    test(`from the ${now} to the ${next}: Free all that time and nothing to pay on, then one payment by hand for what was chosen`, async () => {
      const id = await unheard();
      for (let at = end; at < told; at += HOUR) {
        travel(at);
        expect([at, await state(), await check(), await refusal(next), await refusal(now), await refusal(next, "pro")]).toEqual([at, waiting, 200, SUBSCRIBED, SUBSCRIBED, SUBSCRIBED]);
      }
      // Creem isn't even asked: no answer of its could open a page without the signed event.
      expect([pages(), reads().length, periods().length]).toEqual([1, 0, 1]);

      travel(told);
      await control("end", id);
      const event = sent.at(-1)!;
      expect([event.eventType, event.object.status, event.object.current_period_end_date, Date.parse(event.object.updated_at)]).toEqual(["subscription.expired", "canceled", iso(end), told]);
      const settling = { ...waiting, subscription: { ...waiting.subscription, status: "canceled" }, settling: true as const };
      expect([await state(), pages(), reads().length]).toEqual([settling, 1, 0]);

      // Its answer: canceled, and the same end.
      expect(await check()).toBe(200);
      const { settling: _, ...open } = settling;
      expect([await state(), reads().length, pages()]).toEqual([open, 1, 1]);

      // Two tabs and a retry: one page, for what was chosen, paid once.
      const urls = await Promise.all([1, 2].map(() => w.checkout(A, "plus", next)));
      expect([new Set([...urls, await w.checkout(A, "plus", next)]).size, await refusal(now), w.rows("SELECT plan,every FROM payment_checkouts")]).toEqual([1, [409, "checkout-open"], [{ plan: "plus", every: next }]]);
      await pay(urls[0]!);
      await pay(urls[1]!);
      const paid = { plan: "plus", endsAt: iso(after(told, next)), subscription: { plan: "plus", every: next, status: "active" }, checkout: null, interval: { at: iso(after(told, next)), chosen: null } };
      expect([await state(), periods()]).toEqual([paid, [{ starts_at: START, ends_at: end }, { starts_at: told, ends_at: after(told, next) }]]);

      // The old one's end told again, sent by hand, or as subscription.canceled after all, says nothing about the new one.
      travel(told + HOUR);
      await w.deliver(event, { ...event, id: "evt_by_hand", created_at: Date.now() }, { ...event, id: "evt_canceled", eventType: "subscription.canceled", created_at: Date.now(), object: { ...event.object, updated_at: iso(Date.now()) } });
      expect([await state(), await refusal(now), w.rows("SELECT * FROM alerts")]).toEqual([paid, SUBSCRIBED, []]);
    });

    test(`from the ${now} to the ${next}: that event opens nothing while Creem says another status or end`, async () => {
      const id = await unheard();
      travel(told);
      await control("end", id);
      for (const more of [{ status: "scheduled_cancel" }, { status: "active" }, { status: "expired" }, { current_period_end_date: iso(end + 1) }, { current_period_end_date: iso(after(end, now)) }]) {
        w.creem.answer = async (request) => (request.method === "GET" ? Response.json({ ...((await (await simulated(request)).json()) as object), ...more }) : simulated(request));
        expect([more, await check(), await refusal(next), (await state()).settling]).toEqual([more, 200, NOT_OVER, true]);
      }
      w.creem.answer = simulated;
      expect((await w.checkout(A, "plus", next)).length).toBeGreaterThan(0);
      expect(pages()).toBe(2);
    });

    test(`from the ${now} to the ${next}: it counts also if its date is older than the cancellation's, or if it is heard of first`, async () => {
      await buy(now);
      await control("hold");
      await ask(next);
      const [scheduled] = (JSON.parse(stored!) as { held: CreemEvent[] }).held;
      travel(told);
      const over = { ...scheduled!, id: "evt_expired", eventType: "subscription.expired", created_at: told, object: { ...scheduled!.object, status: "canceled", updated_at: iso(START - 1) } };
      await w.deliver(over, scheduled!);
      expect(await state()).toMatchObject({ plan: "free", subscription: { status: "canceled" }, interval: { at: null, chosen: next }, settling: true });
    });
  }
});

describe("the cancellation is taken back at the provider", () => {
  const end = after(START, "month");
  test("it goes on as it was: the choice is void, it renews by the month, and no page opens", async () => {
    const id = await buy("month");
    await ask("year");
    travel(START + DAY);
    await control("resume", id);
    expect(await state()).toMatchObject({ subscription: { every: "month", status: "active" }, interval: { at: iso(end), chosen: null } });
    travel(end);
    expect(await refusal("year")).toEqual(SUBSCRIBED);
    await control("renew", id);
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(after(end, "month")), subscription: { every: "month", status: "active" }, interval: { chosen: null } });
    expect(pages()).toBe(1);
    // And it can be chosen again, for the period under way.
    expect(await ask("year")).toMatchObject({ status: 200 });
    expect(await state()).toMatchObject({ subscription: { status: "scheduled_cancel" }, interval: { at: iso(after(end, "month")), chosen: "year" } });
  });

  test("the choice stays void if it is cancelled at the provider later, whichever of the two is heard of first", async () => {
    for (const order of [[0, 1], [1, 0]]) {
      travel(START);
      await start();
      const id = await buy("month");
      await ask("year");
      travel(START + DAY);
      await control("hold");
      await control("resume", id);
      await simulator.cancelled(id, "scheduled");
      const { held } = JSON.parse(stored!) as { held: CreemEvent[] };
      await w.deliver(...order.map((i) => held[i]!));
      const ended = await state();
      expect(ended).toMatchObject({ plan: "plus", subscription: { status: "scheduled_cancel" } });
      expect(ended).not.toHaveProperty("interval");
    }
  });

  test("news from before Creem got the request doesn't void the choice", async () => {
    const id = await buy("month");
    travel(START + DAY);
    w.creem.answer = async (request) => {
      travel(START + DAY + 1000);
      const paid = sent.find((e) => e.eventType === "subscription.paid")!, at = START + DAY + 500;
      await w.deliver({ ...paid, id: "evt_update", eventType: "subscription.update", created_at: at, object: { ...paid.object, updated_at: iso(at) } });
      travel(START + DAY + 2000);
      return simulated(request);
    };
    expect(await ask("year")).toMatchObject({ status: 200 });
    expect([id, await state()]).toMatchObject([id, { subscription: { status: "scheduled_cancel" }, interval: { chosen: "year" } }]);
  });

  test("choosing the other one again just as it is taken back, or the choice dropped, is refused and not said to be done", async () => {
    await buy("month");
    await ask("year");
    const { prepare } = w.db;
    for (const change of ["status='active'", "asked_every=NULL"]) {
      w.db.sqlite.exec("UPDATE payment_subscriptions SET status='scheduled_cancel',asked_every='year'");
      // It happens between what the request reads and what it writes.
      w.db.prepare = ((sql: string) => {
        if (sql.startsWith("UPDATE payment_subscriptions SET asked_every=? WHERE")) w.db.sqlite.exec(`UPDATE payment_subscriptions SET ${change}`);
        return prepare.call(w.db, sql);
      }) as typeof w.db.prepare;
      expect(await ask("month")).toMatchObject({ status: 409, code: "interval-refused" });
      w.db.prepare = prepare;
    }
  });

  test("and nobody heard of it: the renewal's payment says so, and still no page opened", async () => {
    const id = await buy("month");
    await ask("year");
    await control("hold");
    await control("resume", id);
    travel(end);
    await control("renew", id);
    expect([await state(), await refusal("year")]).toMatchObject([{ plan: "free", subscription: { status: "scheduled_cancel" } }, SUBSCRIBED]);
    await control("last");
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(after(end, "month")), subscription: { status: "active" }, interval: { chosen: null } });
    expect(pages()).toBe(1);
  });

  test("changing what will be paid for, with that news on its way, doesn't make the choice look confirmed or asked for", async () => {
    const id = await buy("month");
    await ask("year");
    await control("hold");
    travel(START + DAY);
    await control("resume", id);
    travel(START + 2 * DAY);
    expect(await ask("month")).toMatchObject({ status: 200 });
    await control("next");
    expect(await state()).toMatchObject({ subscription: { status: "active" }, interval: { at: iso(end), chosen: null } });
  });
});

describe("the limits", () => {
  test("count by the month until the end, and start over with the payment made by hand", async () => {
    const id = await buy("month"), end = after(START, "month");
    for (const n of [1, 2]) expect((await w.call("/api/links", { cookie: A.cookie, body: { url: `https://example.com/${n}` } })).status).toBeLessThan(300);
    const links = async () => {
      const { plan } = await usage(), { used, max } = plan.limits.find((l) => l.meter === "links")!;
      return [used, max, plan.resetsAt];
    };
    const before = await links();
    expect(before).toEqual([2, 1000, iso(end)]);
    await ask("year");
    expect(await links()).toEqual(before);
    travel(end);
    expect((await links())[1]).toBe(100);
    await control("end", id);
    travel(end + DAY);
    await buy("year");
    expect([w.planRow(A.userId)!.started_at, (await links()).slice(0, 2)]).toEqual([end + DAY, [0, 1000]]);
  });
});

describe("repeated requests, other tabs and races", () => {
  const end = after(START, "month");
  test("a double click, or two tabs at once, is one change", async () => {
    await buy("month");
    const answers = await Promise.all([ask("year"), ask("year"), ask("year")]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(new Set(cancels().map((c) => JSON.stringify(c.body))).size).toBe(1);
    expect(await state()).toMatchObject({ subscription: { status: "scheduled_cancel" }, interval: { at: iso(end), chosen: "year" } });
    expect(periods()).toHaveLength(1);
  });

  test("a tab left open since before a renewal can't change the next one", async () => {
    const id = await buy("month");
    travel(end);
    await control("renew", id);
    const renewed = await state();
    expect(await ask("year", { at: iso(end) })).toMatchObject({ status: 409, code: "interval-refused" });
    expect([await state(), cancels().length]).toEqual([renewed, 0]);
  });

  test("the interval it has can't be asked for while it renews: there is nothing to change", async () => {
    await buy("month");
    expect(await ask("month")).toMatchObject({ status: 409, code: "interval-refused" });
    expect(cancels()).toEqual([]);
  });

  test("it renews while the request is on its way: the month charged is kept whole, and the choice waits for its end", async () => {
    const id = await buy("month"), second = after(end, "month");
    travel(end - 1);
    w.creem.answer = async (request) => {
      travel(end);
      await control("renew", id);
      return simulated(request);
    };
    expect(await ask("year")).toMatchObject({ status: 200 });
    w.creem.answer = simulated;
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(second), subscription: { every: "month", status: "scheduled_cancel" }, interval: { at: iso(second), chosen: "year" } });
    expect(await refusal("year")).toEqual(SUBSCRIBED);
    expect(w.rows("SELECT * FROM alerts")).toEqual([]);
  });

  test("cancelled in one tab and changed in another at once: it never renews", async () => {
    for (const first of ["ask", "cancel"]) {
      travel(START);
      await start();
      const id = await buy("month"), both = [() => ask("year", { at: iso(end) }), () => cancel()];
      await Promise.all((first === "ask" ? both : both.reverse()).map((go) => go()));
      expect(await state()).toMatchObject({ plan: "plus", subscription: { status: "scheduled_cancel" } });
      travel(end);
      await control("renew", id);
      expect(periods()).toHaveLength(1);
    }
  });
});

describe("the provider doesn't answer as it should", () => {
  const end = after(START, "month");
  test("a request that failed says so, and every tab says it isn't confirmed; asking again works", async () => {
    await buy("month");
    const before = await state();
    for (const answer of [() => new Response("no", { status: 500 }), () => { throw new Error("reset"); }]) {
      w.creem.answer = answer;
      const [answered, log] = await quiet(() => ask("year"));
      expect(answered).toEqual({ status: 502, code: "payments-unavailable", error: "The change wasn't confirmed. Try again." });
      expect(log).toMatch(/payment_interval_failed/);
      expect(log).not.toMatch(/sub_|prod_/);
    }
    // Nobody knows whether it was done, so it still may renew.
    expect(await state()).toEqual({ ...before, interval: { at: iso(end), chosen: "year" } });
    w.creem.answer = simulated;
    expect(await ask("year")).toMatchObject({ status: 200 });
    expect(await state()).toMatchObject({ subscription: { status: "scheduled_cancel" }, interval: { chosen: "year" } });
  });

  test("it failed, and it renews: the choice is void and the page says what there is", async () => {
    const id = await buy("month");
    w.creem.answer = () => new Response("no", { status: 500 });
    await quiet(() => ask("year"));
    w.creem.answer = simulated;
    travel(end);
    expect(await state()).toMatchObject({ plan: "free", subscription: { status: "active" }, interval: { at: null, chosen: "year" } });
    expect(await refusal("year")).toEqual(SUBSCRIBED);
    await control("renew", id);
    expect(await state()).toMatchObject({ plan: "plus", subscription: { status: "active" }, interval: { at: iso(after(end, "month")), chosen: null } });
  });

  test("it was done and the answer was lost: the event says so", async () => {
    await buy("month");
    w.creem.answer = async (request) => (await simulated(request), new Response("late", { status: 504 }));
    expect((await quiet(() => ask("year")))[0]).toMatchObject({ status: 502 });
    expect(await state()).toMatchObject({ subscription: { status: "scheduled_cancel" }, interval: { chosen: "year" } });
  });

  test("confirmed late: until the event comes it is said as asked for, with the subscription as it was", async () => {
    await buy("year");
    await control("hold");
    expect(await ask("month")).toMatchObject({ status: 200 });
    expect(await state()).toMatchObject({ subscription: { every: "year", status: "active" }, interval: { chosen: "month" } });
    await control("next");
    expect(await state()).toMatchObject({ subscription: { every: "year", status: "scheduled_cancel" }, interval: { chosen: "month" } });
  });

  test("Creem doesn't know the subscription: nothing was asked for, and nothing says that it was", async () => {
    await buy("month");
    const before = await state();
    w.creem.answer = () => new Response("no", { status: 404 });
    expect((await quiet(() => ask("year")))[0]).toMatchObject({ status: 502, code: "subscription-unknown" });
    expect(await state()).toEqual(before);
  });

  test("the end comes late: Free and no page, however long it takes, and then it opens", async () => {
    const id = await buy("month");
    await ask("year");
    travel(end + 3 * DAY);
    expect([await check(), await refusal("year"), reads().length]).toEqual([200, SUBSCRIBED, 0]);
    await control("end", id);
    expect((await w.checkout(A, "plus", "year")).length).toBeGreaterThan(0);
  });
});

describe("who and what it is for", () => {
  test("only the account's own subscription", async () => {
    const at = iso(after(START, "month"));
    expect(await ask("year", { at })).toMatchObject({ status: 409, code: "interval-refused" });
    const id = await buy("month");
    await buy("month", "pro", B);
    const theirs = await state(B);
    expect(await ask("year")).toMatchObject({ status: 200 });
    expect([await state(B), cancels().map((c) => c.url.split("/").at(-2))]).toEqual([theirs, [id]]);
    expect((await w.call("/api/payments/interval", { body: { every: "year", at } })).status).toBe(401);
    expect((await w.call("/api/payments/interval", { cookie: A.cookie, body: { every: "year", at }, origin: "https://evil.example" })).status).toBe(403);
  });

  test("it takes an interval on offer and the end of the period the page shows, and nothing else", async () => {
    await buy("month");
    const at = (await state()).interval!.at;
    for (const body of [{}, { every: "year" }, { at }, { every: "week", at }, { every: "year", at: "soon" }, { every: "year", at, plan: "pro" }, { every: "year", at: Date.parse(at!) }])
      expect([body, (await w.call("/api/payments/interval", { cookie: A.cookie, body })).status]).toEqual([body, 400]);
    expect(cancels()).toEqual([]);
  });

  test("the account deleted with a change pending: it is cancelled at once and nothing renews", async () => {
    const id = await buy("month");
    await ask("year");
    expect((await w.call("/api/account", { method: "DELETE", cookie: A.cookie, body: { email: "a@example.test" } })).status).toBe(200);
    travel(after(START, "month"));
    await control("renew", id);
    expect([sent.at(-1)!.eventType, cancels().at(-1)!.body]).toEqual(["subscription.canceled", { mode: "immediate" }]);
  });
});

describe("only with the simulator", () => {
  test("with a key and products of Creem's test mode the change isn't offered, but a new page is still asked about", async () => {
    await start({ CREEM_SIMULATOR: undefined, CREEM_API_KEY: "creem_test_somebody_elses" });
    w.creem.answer = (request) => fakeCreem(new Request(request, { headers: { "x-api-key": FAKE_CREEM_ENV.CREEM_API_KEY } }), simulator.checkouts, simulator);
    const id = await buy("month"), now = await state();
    expect(now).toMatchObject({ plan: "plus" });
    expect(now).not.toHaveProperty("interval");
    expect(await ask("year", { at: now.endsAt })).toMatchObject({ status: 404 });
    expect(cancels()).toEqual([]);
    await cancel();
    travel(after(START, "month"));
    await control("end", id);
    expect((await w.checkout(A)).length).toBeGreaterThan(0);
    expect(reads()).toHaveLength(1);
    expect(new Set(w.creem.calls.map((c) => new URL(c.url).host))).toEqual(new Set(["test-api.creem.io"]));
  });

  test("nothing it calls changes a product or a price, or reaches Creem", async () => {
    const id = await buy("month");
    await ask("year");
    await ask("month");
    await cancel();
    travel(after(START, "month"));
    await control("end", id);
    await buy("year");
    expect(new Set(w.creem.calls.map((c) => `${c.method} ${new URL(c.url).host}${new URL(c.url).pathname.replace(/sub_\w+/, "…")}`))).toEqual(new Set(["POST creem-simulator.invalid/v1/checkouts", "POST creem-simulator.invalid/v1/subscriptions/…/cancel", "GET creem-simulator.invalid/v1/subscriptions"]));
  });

  test("without the yearly products there is nothing to change to", async () => {
    await start({ CREEM_PRODUCT_PLUS_YEARLY: undefined, CREEM_PRODUCT_PRO_YEARLY: undefined });
    await buy("month");
    expect(await state()).not.toHaveProperty("interval");
    expect(await ask("year", { at: iso(after(START, "month")) })).toMatchObject({ status: 400 });
  });

  test("a subscription of another plan, or whose plan isn't known, offers none", async () => {
    const url = await w.checkout(A), sub = creemSubscription(url), period = { start: START, end: after(START, "month") };
    await w.deliver(sub.is("past_due", START, period));
    expect(await state()).not.toHaveProperty("interval");
  });
});
