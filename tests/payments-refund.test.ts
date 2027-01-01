// A payment given back whole (ADR 0016), with the clock moved by hand: the account goes to Free when the signed event says so,
// what it saved stays, and the subscription is cancelled at Creem. Nothing sent again brings the plan back.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { creemSubscription, customerOf, type CreemEvent } from "../qa/video/creem-events";
import { FAKE_CREEM_ENV } from "../qa/video/fake-creem";
import { deleteRows } from "../worker/delete-account";
import { addMonths, GRACE_MS } from "../worker/plans";
import type { PayEvery } from "../src/types";
import { runCron } from "./support/env";
import { orders, paymentsWorker, unseal } from "./support/payments";
import { stock, use } from "./support/plan";

const HOUR = 3_600_000, DAY = 24 * HOUR, START = Date.parse("2026-01-10T10:30:00.000Z");
type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
type Sub = ReturnType<typeof creemSubscription>;
type Period = { start: number; end: number };
type Plan = "plus" | "pro";
let w: Worker, A: Awaited<ReturnType<Worker["signIn"]>>;
beforeEach(async () => {
  setSystemTime(new Date(START));
  w = await paymentsWorker();
  A = await w.signIn("a@example.test");
});
afterEach(() => {
  unseal();
  setSystemTime();
});

const iso = (ms: number) => new Date(ms).toISOString();
/** The clock moves on, with the sessions still alive. */
const travel = (ms: number) => {
  setSystemTime(new Date(ms));
  w.db.sqlite.query("UPDATE session SET expiresAt=?").run(iso(ms + DAY));
};
const paidFrom = (start: number, every: PayEvery = "month"): Period => ({ start, end: addMonths(start, every === "year" ? 12 : 1) });
const buy = async (plan: Plan = "plus", every: PayEvery = "month") => {
  const url = await w.checkout(A, plan, every), sub = creemSubscription(url);
  w.paidAt(url, sub);
  return sub;
};
const first = paidFrom(START), second = paidFrom(first.end);
/** Pays the first period, and lets some days go by. */
const paid = async (plan: Plan = "plus", every: PayEvery = "month") => {
  const sub = await buy(plan, every), period = paidFrom(START, every);
  await w.deliver(sub.completed(START), sub.paid(START, period));
  travel(START + 9 * DAY);
  return { sub, period };
};
const NOW = START + 9 * DAY;
type State = Awaited<ReturnType<Worker["state"]>> & { refunded?: true };
const state = () => w.state(A) as Promise<State>;
const plan = async () => (await state()).plan;
const cancels = () => w.creem.calls.filter((c) => c.url.endsWith("/cancel"));
const waiting = () => w.rows("SELECT subscription_id FROM payment_cancellations WHERE cancelled_at IS NULL").length;
const alerts = () => w.rows("SELECT subject,cause FROM alerts ORDER BY subject,cause").map((r) => `${r.subject} ${r.cause}`);
/** Another event about the same thing, as when it is sent again by hand. */
const again = (event: CreemEvent, sent = Date.now()): CreemEvent => ({ ...event, id: `evt_${crypto.randomUUID()}`, created_at: sent });
const undated = (event: CreemEvent): CreemEvent => ({ ...again(event), object: { ...event.object, updated_at: undefined } });
const ask = async (body: object = { plan: "plus" }) => {
  const res = await w.call("/api/payments/checkout", { cookie: A.cookie, body });
  return [res.status, ((await res.json()) as { code?: string }).code];
};
const usage = async () => ((await (await w.call("/api/usage/summary", { cookie: A.cookie })).json()) as { plan: { id: string; resetsAt: string; limits: { meter: string; used: number; max: number }[] } }).plan;
const links = async () => (await usage()).limits.find((l) => l.meter === "links")!;
/** Creem refuses to cancel, and answers `status` when asked how the subscription is. */
const refuses = (status = "active") => void (w.creem.answer = (request) => (request.method === "POST" ? new Response("", { status: 500 }) : says(request, { status, current_period_end_date: iso(first.end) })));
/** What Creem answers when asked how a subscription is. Its list of payments stays as it is. */
const says = (request: Request, about: object) => {
  const url = new URL(request.url), id = url.searchParams.get("subscription_id");
  return url.pathname.endsWith("/subscriptions") ? Response.json({ id, customer: customerOf(id!), ...about }) : undefined;
};

describe("the payment of the period in course, given back whole", () => {
  for (const name of ["plus", "pro"] as const)
    for (const every of ["month", "year"] as const)
      test(`${name} by the ${every}: Free at once, everything saved stays, and Creem is asked to stop now`, async () => {
        const { sub, period } = await paid(name, every);
        stock(w.db.sqlite, A.userId, 1200);
        expect(await state()).toMatchObject({ plan: name, endsAt: iso(period.end) });
        await w.deliver(sub.refund(NOW, period));
        // Creem's own news of the cancellation hasn't come: it isn't said to be done.
        expect(await state()).toMatchObject({ plan: "free", endsAt: null, refunded: true, subscription: { plan: name, every, status: "active" } });
        expect(w.rows("SELECT count(*) n FROM links WHERE user_id=?", A.userId)).toEqual([{ n: 1200 }]);
        expect((await usage()).id).toBe("free");
        expect(cancels()).toEqual([{ method: "POST", url: expect.stringContaining(`/subscriptions/${sub.id}/cancel`), body: { mode: "immediate" } }]);
        expect(waiting()).toBe(0);
        await w.deliver(sub.is("canceled", NOW + 1000, period));
        expect(await state()).toMatchObject({ plan: "free", refunded: true, settling: true, subscription: { status: "canceled" } });
        await runCron(w.env);
        expect([cancels().length, alerts()]).toEqual([1, []]);
      });

  test("told twice, sent again by hand, or with its payment sent again: once is all it does", async () => {
    const { sub, period } = await paid(), payment = sub.paid(START, period), refund = sub.refund(NOW, period);
    use(w.db.sqlite, A.userId, "links", 7);
    w.tell(refund);
    await Promise.all([w.send(refund), w.send(refund)]);
    use(w.db.sqlite, A.userId, "links", 3);
    const before = [await state(), await links(), w.rows("SELECT * FROM user_plans")];
    for (const event of [refund, again(refund), payment, again(payment), undated(payment), again(sub.completed(START)), sub.is("active", START, period), sub.is("update", NOW + 1000, period)]) {
      await w.deliver(event);
      expect([event.eventType, await state(), await links(), w.rows("SELECT * FROM user_plans")]).toEqual([event.eventType, ...before]);
    }
    expect([cancels().length, waiting()]).toEqual([1, 0]);
  });

  test("it gives no 72 hours: not after the period ends, nor for a failure told before or after", async () => {
    const { sub, period } = await paid();
    travel(period.end - HOUR);
    await w.deliver(sub.is("past_due", period.end - 2 * HOUR, period));
    expect((await state()).grace?.until).toBe(iso(period.end + GRACE_MS));
    await w.deliver(sub.refund(period.end - HOUR, period));
    expect(await state()).not.toHaveProperty("grace");
    for (const at of [period.end - HOUR, period.end + HOUR]) {
      travel(at);
      await w.deliver(sub.is("past_due", at, period));
      expect([await plan(), (await state()).endsAt]).toEqual(["free", null]);
    }
  });

  test("during the 72 hours of a renewal that failed, it ends them", async () => {
    const { sub, period } = await paid();
    travel(period.end + HOUR);
    await w.deliver(sub.is("past_due", period.end + 1000, period));
    expect(await plan()).toBe("plus");
    await w.deliver(sub.refund(period.end + HOUR, period));
    expect([await plan(), cancels().length]).toEqual(["free", 1]);
  });

  test("a renewal that had failed at first gives none either once its own payment is given back", async () => {
    const { sub, period } = await paid();
    travel(second.start + HOUR);
    await w.deliver(sub.is("past_due", period.end + 1000, period), sub.paid(second.start + HOUR, second), sub.refund(second.start + HOUR, second));
    expect(await plan()).toBe("free");
  });

  test("someone who had cancelled, or chosen the other interval, goes to Free too, and it stops now", async () => {
    const { sub, period } = await paid();
    w.db.sqlite.query("UPDATE payment_subscriptions SET asked_every='year',asked_at=?").run(NOW);
    await w.deliver(sub.is("scheduled_cancel", NOW, period), sub.refund(NOW, period));
    expect([await plan(), cancels().map((c) => c.body.mode)]).toEqual(["free", ["immediate"]]);
  });

  test("time given by hand, or a plan with no end, isn't a payment: it stays", async () => {
    const { sub, period } = await paid();
    w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at,granted) VALUES(?,?,?,1)").run(sub.id, START + DAY, period.end + 5 * DAY);
    await w.deliver(sub.refund(NOW, period));
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(period.end + 5 * DAY) });
    expect(await state()).not.toHaveProperty("refunded");
    expect(cancels()).toHaveLength(1);
    w.db.sqlite.query("UPDATE user_plans SET ends_at=NULL").run();
    await w.deliver(again(sub.refund(NOW, period)));
    expect(await state()).toMatchObject({ plan: "plus", endsAt: null });
  });
});

describe("which payment it was", () => {
  test("one of a period already over changes nothing of the one in course, whichever is told last, and nothing is cancelled", async () => {
    for (const late of [false, true]) {
      const { sub, period } = await paid();
      travel(second.start + DAY);
      const events = [sub.paid(second.start, second), sub.refund(second.start + HOUR, period)];
      await w.deliver(events[0]!);
      use(w.db.sqlite, A.userId, "links", 5);
      const before = [await state(), await usage()];
      await w.deliver(events[1]!, ...(late ? [again(sub.paid(START, period))] : []));
      expect([await state(), await usage(), cancels(), alerts()]).toEqual([...before, [], late ? ["payments/paid no_new_time"] : []]);
      travel(START);
      for (const table of ["user_plans", "payment_subscriptions", "payment_events", "payment_charges", "jobs", "alerts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
    }
  });

  test("a renewal told after the subscription was stopped gives the time it paid for, and the limits go on from where they were", async () => {
    const { sub, period } = await paid();
    travel(period.end - HOUR);
    await w.deliver(sub.refund(period.end - HOUR, period));
    expect(await plan()).toBe("free");
    travel(second.start + HOUR);
    await w.deliver(sub.paid(second.start, second));
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(second.end) });
    expect((await usage()).resetsAt).toBe(iso(second.end));
    // That one is given back too.
    await w.deliver(sub.refund(second.start + HOUR, second));
    expect(await plan()).toBe("free");
  });

  test("one part of it, or several that don't make the whole, change nothing", async () => {
    const { sub, period } = await paid(), before = [await state(), w.rows("SELECT * FROM user_plans")];
    await w.deliver(sub.refund(NOW, period, { amount: 499 }), sub.refund(NOW, period, { amount: 1 }));
    expect([await state(), w.rows("SELECT * FROM user_plans")]).toEqual([{ ...(before[0] as object), refund: { at: iso(NOW), kind: "part" } }, before[1]] as never);
    expect([cancels(), alerts()]).toEqual([[], []]);
  });

  test("one that isn't confirmed, or can't be read, changes nothing, and an operator hears of it", async () => {
    const { sub, period } = await paid(), whole = sub.refund(NOW, period), before = await state();
    const { transaction } = whole.object;
    const odd: Record<string, object> = {
      pending: { status: "pending" }, failed: { status: "failed" }, "no payment": { transaction: undefined }, "a payment by its id alone": { transaction: transaction.id },
      "said to be whole, for less": { transaction: { ...transaction, refunded_amount: 499 } }, "whole, said to be a part": { transaction: { ...transaction, status: "partialRefund" } },
      "no amounts": { transaction: { ...transaction, amount_paid: undefined, refunded_amount: undefined } }, "nothing was paid": { transaction: { ...transaction, amount_paid: 0, refunded_amount: 0 } },
      "of another subscription": { transaction: { ...transaction, subscription: "sub_other" } },
    };
    for (const [name, over] of Object.entries(odd)) {
      w.db.sqlite.exec("DELETE FROM alerts");
      await w.deliver({ ...again(whole), object: { ...whole.object, ...over } });
      expect([name, await state(), cancels(), alerts()]).toEqual([name, before, [], ["payments/refund unclear"]]);
    }
  });

  test("one of a payment nobody told of waits for it, and an operator hears of it", async () => {
    const { sub, period } = await paid(), before = await state();
    const other = { transaction: "tran_other" };
    await w.deliver(sub.refund(NOW, second, other));
    // It is of no time paid here, so it says nothing of the plan in force.
    expect([await state(), cancels(), alerts()]).toEqual([before, [], ["payments/refund unknown_payment"]]);
    await w.deliver(sub.refund(NOW, period));
    expect(await plan()).toBe("free");
  });

  test("the period paid twice: one of the two given back leaves the other, both don't", async () => {
    const { sub, period } = await paid(), twice = { transaction: "tran_twice" };
    await w.deliver(sub.paid(START + HOUR, period, twice), sub.refund(NOW, period, twice));
    expect([await plan(), cancels().length]).toEqual(["plus", 0]);
    await w.deliver(sub.refund(NOW, period));
    expect([await plan(), cancels().length]).toEqual(["free", 1]);
  });

  test("a payment that came without its id can't be told from another of its period: nothing changes, and an operator hears of it", async () => {
    const sub = await buy(), payment = sub.paid(START, first), unnamed = { ...payment, object: { ...payment.object, last_transaction: undefined } }, twice = { transaction: "tran_twice" };
    await w.deliver(unnamed, undated(unnamed), sub.paid(START + HOUR, first, twice), sub.refund(START + HOUR, first, twice));
    expect([await plan(), cancels(), alerts()]).toEqual(["plus", [], ["payments/paid no_new_time", "payments/refund unknown_payment"]]);
    // By its id alone, it is named.
    await w.deliver({ ...sub.paid(second.start, second), object: { ...sub.paid(second.start, second).object, last_transaction: undefined, last_transaction_id: "tran_alone" } });
    travel(second.start + HOUR);
    expect(await plan()).toBe("plus");
    await w.deliver(sub.refund(second.start + HOUR, second, { transaction: "tran_alone" }));
    expect([await plan(), cancels().length]).toEqual(["free", 1]);
  });

  test("one of a period that overlaps the next leaves the month of the limits where it was", async () => {
    const { sub, period } = await paid(), next = { start: period.end - DAY, end: addMonths(period.end - DAY, 1) };
    travel(next.start + HOUR);
    await w.deliver(sub.paid(next.start, next));
    travel(period.end + 2 * DAY);
    use(w.db.sqlite, A.userId, "links", 5);
    const before = [await state(), await usage()];
    await w.deliver(sub.refund(period.end + 2 * DAY, period));
    expect([await state(), await usage(), cancels()]).toEqual([...before, []]);
  });

  test("one replaced by another payment that ends the same day leaves the month of the limits where it was", async () => {
    const { sub, period } = await paid(), upgrade = { start: NOW, end: period.end };
    await w.deliver(sub.paid(NOW, upgrade, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }));
    use(w.db.sqlite, A.userId, "links", 5);
    const before = [await state(), await usage()];
    await w.deliver(sub.refund(NOW + HOUR, period));
    expect([await state(), await usage(), cancels()]).toEqual([{ ...before[0], refund: { at: iso(NOW + HOUR), kind: "one" } }, before[1], []] as never);
  });

  test("an upgrade in the same month given back leaves the payment before it, and nothing is cancelled", async () => {
    const { sub, period } = await paid(), upgrade = { start: NOW, end: period.end };
    await w.deliver(sub.paid(NOW, upgrade, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }), sub.refund(NOW + HOUR, upgrade, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }));
    expect([(await state()).endsAt, (await state()).refunded, waiting(), cancels()]).toEqual([iso(period.end), undefined, 0, []]);
    // What is left is a payment like any other: when its renewal fails it has its 72 hours.
    travel(period.end + HOUR);
    await w.deliver(sub.is("past_due", period.end + 1000, period, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }));
    expect((await state()).grace?.until).toBe(iso(period.end + GRACE_MS));
  });

  test("told before its subscription has an account, with another's reference, it is still its owner's", async () => {
    const sub = await buy(), B = await w.signIn("b@example.test"), theirs = creemSubscription(await w.checkout(B, "pro")), refund = sub.refund(START, first);
    refund.object.metadata = theirs.completed(START).object.metadata;
    await w.deliver(refund, sub.paid(START, first));
    expect(await plan()).toBe("free");
    await deleteRows(w.env.DB, { id: B.userId, email: "b@example.test" });
    await w.deliver(sub.is("update", START + HOUR, first));
    expect([await plan(), w.rows("SELECT user_id FROM payment_charges")]).toEqual(["free", [{ user_id: A.userId }]]);
  });

  test("another account's stays as it is, whatever reference the event carries", async () => {
    const { sub, period } = await paid(), B = await w.signIn("b@example.test"), url = await w.checkout(B, "pro"), theirs = creemSubscription(url);
    await w.deliver(theirs.completed(NOW), theirs.paid(NOW, paidFrom(NOW)));
    const refund = theirs.refund(NOW, paidFrom(NOW)), mine = sub.refund(NOW, period);
    refund.object.subscription.metadata = mine.object.subscription.metadata;
    await w.deliver(refund);
    expect([await plan(), (await w.state(B)).plan]).toEqual(["plus", "free"]);
    expect(cancels().map((c) => c.url)).toEqual([expect.stringContaining(theirs.id)]);
  });

  test("with two subscriptions, the one paid for stays, and only the other is cancelled", async () => {
    const plus = await w.checkout(A);
    w.becomes(plus, "expired");
    const one = creemSubscription(plus), other = creemSubscription(await w.checkout(A, "pro"));
    await w.deliver(one.paid(START, first), other.paid(START, first), other.refund(START, first));
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(first.end) });
    expect(cancels().map((c) => c.url)).toEqual([expect.stringContaining(other.id)]);
  });
});

describe("in any order", () => {
  const lives: Record<string, { events: (s: Sub) => CreemEvent[]; plan: string; end: number | null; /** The renewal is never touched. */ renews?: true; /** Nothing but Linklog stops it. */ stops?: true }> = {
    "paid, given back and cancelled, with everything sent again": { events: (s) => [s.completed(START), s.paid(START, first), s.refund(NOW, first), s.is("canceled", NOW + 1000, first)], plan: "free", end: null },
    "cancelled by the refund itself, and then told that it is active": { events: (s) => [s.paid(START, first), s.is("canceled", NOW, first), s.refund(NOW + 1000, first), s.is("update", NOW - 1000, first)], plan: "free", end: null },
    "the month before given back, and this one paid": { events: (s) => [s.paid(START, first), s.refund(second.start + HOUR, first), s.paid(second.start, second)], plan: "plus", end: second.end, renews: true },
    "the month before given back just before it ended, and this one paid": { events: (s) => [s.paid(START, first), s.refund(first.end - HOUR, first), s.paid(second.start, second), s.is("update", second.start + 1000, second)], plan: "plus", end: second.end, renews: true },
    "both months given back": { events: (s) => [s.paid(START, first), s.paid(second.start, second), s.refund(second.start + HOUR, first), s.refund(second.start + 2 * HOUR, second)], plan: "free", end: null, stops: true },
    "only the last one given back, whose renewal had failed": { events: (s) => [s.paid(START, first), s.is("past_due", first.end + 1000, first), s.paid(second.start + HOUR, second), s.refund(second.start + 2 * HOUR, second)], plan: "free", end: null, stops: true },
  };
  for (const [name, { events, plan: last, end, renews, stops }] of Object.entries(lives))
    test(`it ends the same: ${name}`, async () => {
      const sub = await buy(), all = events(sub);
      travel(Math.max(...all.map((e) => e.created_at)) + HOUR);
      for (const order of orders([...all.keys()])) {
        for (const table of ["user_plans", "payment_subscriptions", "payment_events", "payment_charges", "payment_cancellations"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
        w.creem.calls.length = 0;
        w.told.clear();
        all.forEach(w.tell);
        for (const i of order) expect((await w.send(all[i]!)).status).toBe(200);
        for (const event of all) expect((await w.send(again(event))).status).toBe(200);
        const { plan, endsAt, grace } = await state();
        expect([order, plan, endsAt, grace]).toEqual([order, last, end === null ? null : iso(end), undefined]);
        if (renews) expect([order, w.rows("SELECT * FROM payment_cancellations"), cancels()]).toEqual([order, [], []]);
        // What was held for a renewal still to be told is left to the cron.
        if (stops) expect([order, await runCron(w.env), w.told.get(sub.id)!.status, waiting(), cancels().length]).toEqual([order, 0, "canceled", 0, 1]);
      }
    }, 60_000);
});

describe("stopping the renewal", () => {
  test("while Creem refuses it is pending, never done: nothing else is sold, it is tried again, and an operator hears", async () => {
    const { sub, period } = await paid();
    refuses();
    await w.deliver(sub.refund(NOW, period));
    expect(await state()).toMatchObject({ plan: "free", refunded: true, subscription: { status: "active" } });
    expect([waiting(), await ask(), await runCron(w.env), alerts()]).toEqual([1, [409, "already-subscribed"], 1, ["cron/finishCancellations Error"]]);
    w.creem.answer = undefined;
    travel(NOW + HOUR);
    expect([await runCron(w.env), waiting()]).toEqual([0, 0]);
    // Creem took it. Until its signed event comes it still isn't said to be done.
    expect([(await state()).subscription!.status, await ask()]).toEqual(["active", [409, "already-subscribed"]]);
  });

  test("the user can ask for it too, and it stops now", async () => {
    const { sub, period } = await paid();
    refuses();
    await w.deliver(sub.refund(NOW, period));
    expect((await w.call("/api/payments/cancel", { cookie: A.cookie, body: {} })).status).toBe(502);
    w.creem.answer = undefined;
    expect((await w.call("/api/payments/cancel", { cookie: A.cookie, body: {} })).status).toBe(200);
    expect(cancels().at(-1)!.body).toEqual({ mode: "immediate" });
  });

  test("one that Creem says is already cancelled is over with", async () => {
    const { sub, period } = await paid();
    refuses("canceled");
    await w.deliver(sub.refund(NOW, period));
    expect([waiting(), alerts()]).toEqual([0, []]);
  });

  test("a renewal paid while it waits is kept: what was left to cancel is dropped", async () => {
    const { sub, period } = await paid();
    travel(period.end - HOUR);
    refuses();
    await w.deliver(sub.refund(period.end - HOUR, period));
    expect(waiting()).toBe(1);
    w.creem.answer = undefined;
    travel(second.start + HOUR);
    w.creem.calls.length = 0;
    await w.deliver(sub.paid(second.start, second));
    expect([await plan(), waiting(), await runCron(w.env), cancels()]).toEqual(["plus", 0, 0, []]);
    // Giving that one back stops it like any other.
    await w.deliver(sub.refund(second.start + HOUR, second));
    expect([await plan(), cancels().length]).toEqual(["free", 1]);
  });

  test("a renewal that Creem charged and nobody told of yet isn't cancelled: its news is waited for, and an operator hears if it doesn't come", async () => {
    const { sub, period } = await paid(), renewal = sub.paid(second.start, second);
    travel(second.start + HOUR);
    w.tell(renewal);
    // Given back before the month ended, and told after the next one was charged.
    await w.deliver(again(sub.refund(period.end - HOUR, period)));
    // The month given back is over, and the next one is given by its own event: until then a payment is on its way.
    expect([await plan(), (await state()).refunded, waiting(), cancels(), await runCron(w.env), alerts(), await ask()]).toEqual(["free", undefined, 0, [], 0, [], [409, "already-subscribed"]]);
    travel(second.start + 2 * HOUR);
    expect([await runCron(w.env), alerts(), cancels()]).toEqual([0, ["payments/event untold_payment"], []]);
    await w.deliver(renewal);
    expect([await plan(), waiting(), await runCron(w.env), cancels()]).toEqual(["plus", 0, 0, []]);
  });

  for (const [answer, end] of [["old", first.end], ["new", second.end]] as const)
    test(`a renewal told while Creem was being asked is kept, with an ${answer === "old" ? "answer from before it" : "answer that counts it"}`, async () => {
      const { sub, period } = await paid();
      travel(period.end - HOUR);
      refuses();
      await w.deliver(sub.refund(period.end - HOUR, period));
      const asked = Promise.withResolvers<void>(), old = Promise.withResolvers<void>();
      w.creem.answer = async (request) => {
        if (request.method === "POST") return Response.json({});
        asked.resolve();
        await old.promise;
        return says(request, { status: "active", current_period_end_date: iso(end) });
      };
      w.creem.calls.length = 0;
      travel(second.start + HOUR);
      const run = runCron(w.env);
      await asked.promise;
      await w.deliver(sub.paid(second.start, second));
      old.resolve();
      expect([await run, await plan(), cancels()]).toEqual([0, "plus", []]);
    });

  test("a second payment of the same time that Creem names and nobody told of yet keeps the plan", async () => {
    const { sub, period } = await paid(), twice = sub.paid(START + HOUR, period, { transaction: "tran_twice" });
    w.tell(twice);
    await w.deliver(sub.refund(NOW, period));
    expect([await plan(), waiting(), cancels()]).toEqual(["plus", 0, []]);
    await w.deliver(twice);
    expect([await plan(), waiting(), cancels()]).toEqual(["plus", 0, []]);
  });

  test("a renewal is known by its later end alone, where Creem doesn't name its payment", async () => {
    const { sub, period } = await paid();
    travel(second.start + HOUR);
    w.creem.answer = (request) => (request.method === "POST" ? Response.json({}) : says(request, { status: "active", current_period_end_date: iso(second.end) }));
    await w.deliver(again(sub.refund(period.end - HOUR, period)));
    expect([waiting(), cancels()]).toEqual([1, []]);
  });

  test("one already cancelled at Creem, that took a payment nobody told of: an operator hears", async () => {
    const { sub, period } = await paid(), renewal = sub.paid(second.start, second);
    travel(second.start + HOUR);
    w.tell(renewal);
    w.tell(sub.is("canceled", second.start + 1000, second));
    await w.deliver(sub.refund(period.end - HOUR, period));
    travel(second.start + 2 * HOUR);
    expect([waiting(), await runCron(w.env), alerts(), cancels()]).toEqual([0, 0, ["payments/event untold_payment"], []]);
    await w.deliver(renewal);
    expect([await plan(), waiting()]).toEqual(["plus", 0]);
  });

  test("a period that Creem moved on without being paid is no renewal: it stops", async () => {
    const { sub, period } = await paid();
    travel(second.start + HOUR);
    w.creem.answer = (request) => (request.method === "POST" ? Response.json({}) : says(request, { status: "past_due", current_period_end_date: iso(second.end) }));
    await w.deliver(again(sub.refund(period.end - HOUR, period)));
    expect([cancels().length, waiting()]).toEqual([1, 0]);
  });

  test("one that Creem says it doesn't know isn't done: it is tried again", async () => {
    const { sub, period } = await paid();
    for (const known of [false, true]) {
      w.creem.answer = (request) => (request.method === "POST" || !known ? new Response("", { status: 404 }) : says(request, { status: "active", current_period_end_date: iso(period.end) }));
      await w.deliver(again(sub.refund(NOW, period)));
      expect([known, await runCron(w.env), waiting()]).toEqual([known, 1, 1]);
    }
    w.creem.answer = undefined;
    expect([await runCron(w.env), waiting()]).toEqual([0, 0]);
  });

  for (const payments of [1, 2])
    test(`given back after its period was over, of ${payments}: it stops, unless Creem had renewed it, and an operator hears if that isn't told`, async () => {
      for (const renewed of [false, true]) {
        const { sub, period } = await paid(), twice = { transaction: "tran_twice" }, renewal = sub.paid(second.start, second);
        if (payments === 2) await w.deliver(sub.paid(START + HOUR, period, twice), sub.refund(NOW, period));
        w.db.sqlite.exec("DELETE FROM alerts");
        w.creem.calls.length = 0;
        travel(second.start + HOUR);
        if (renewed) w.tell(renewal);
        await w.deliver(sub.refund(period.end + 1000, period, payments === 2 ? twice : {}));
        expect([await plan(), (await state()).refunded, waiting(), cancels().length]).toEqual(["free", renewed ? undefined : true, 0, renewed ? 0 : 1]);
        travel(second.start + 2 * HOUR);
        expect([await runCron(w.env), alerts(), cancels().length]).toEqual(renewed ? [0, ["payments/event untold_payment"], 0] : [0, [], 1]);
        if (renewed) {
          await w.deliver(renewal);
          expect([await plan(), waiting(), cancels()]).toEqual(["plus", 0, []]);
        }
        travel(START);
        w.charges.clear();
        for (const table of ["user_plans", "payment_subscriptions", "payment_events", "payment_charges", "payment_cancellations", "alerts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
      }
    });

  test("an answer from before another refund doesn't settle that one", async () => {
    const { sub, period } = await paid();
    travel(period.end - HOUR);
    refuses();
    await w.deliver(sub.refund(period.end - HOUR, period));
    const asked = Promise.withResolvers<void>(), old = Promise.withResolvers<void>();
    let first = true;
    w.creem.answer = async (request) => {
      if (!first || !request.url.includes("/transactions/")) return undefined;
      first = false;
      const answer = Response.json({ items: w.listed(customerOf(sub.id)), pagination: { total_records: 1, total_pages: 1, current_page: 1, next_page: null, prev_page: null } });
      asked.resolve();
      await old.promise;
      return answer;
    };
    w.creem.calls.length = 0;
    travel(second.start + HOUR);
    const run = runCron(w.env);
    await asked.promise;
    travel(second.start + 2 * HOUR);
    await w.deliver(sub.paid(second.start, second));
    w.tell(sub.paid(second.start + HOUR, second, { transaction: "tran_twice" }));
    await w.deliver(sub.refund(second.start + 2 * HOUR, second));
    old.resolve();
    expect([await run, await plan(), waiting(), cancels()]).toEqual([0, "plus", 0, []]);
  });

  test("a refund told days late, by an event sent again, stops it all the same", async () => {
    const { sub, period } = await paid(), refund = sub.refund(NOW, period);
    travel(period.end + HOUR);
    await w.deliver(again(refund));
    expect(cancels()).toHaveLength(1);
  });

  test("one already told as cancelled isn't asked for again", async () => {
    const { sub, period } = await paid();
    await w.deliver(sub.is("canceled", NOW, period), sub.refund(NOW + 1000, period));
    expect([await plan(), cancels()]).toEqual(["free", []]);
  });

  test("a refund told before its payment stops it once the payment is told", async () => {
    const sub = await buy();
    await w.deliver(sub.completed(START), sub.refund(START + HOUR, first));
    expect(cancels()).toEqual([]);
    await w.deliver(sub.paid(START, first));
    expect([await plan(), cancels().length]).toEqual(["free", 1]);
  });

  test("deleting the account meanwhile leaves it to be cancelled all the same", async () => {
    const { sub, period } = await paid();
    refuses();
    await w.deliver(sub.refund(NOW, period));
    await deleteRows(w.env.DB, { id: A.userId, email: "a@example.test" });
    w.creem.answer = undefined;
    travel(NOW + HOUR);
    expect([waiting(), await runCron(w.env), waiting(), w.rows("SELECT * FROM payment_charges")]).toEqual([1, 0, 0, []]);
    expect((await w.send(again(sub.refund(NOW, period)))).status).toBe(200);
  });
});

describe("paying again, only once the end of the last one is confirmed", () => {
  const answers = (over: object) => void (w.creem.answer = async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/subscriptions")) return says(request, { status: "canceled", current_period_end_date: iso(paidFrom(START, "year").end), ...over });
    const { fakeCreem } = await import("../qa/video/fake-creem");
    return fakeCreem(request, w.creem.checkouts, { get: () => undefined, charges: w.listed, cancelled: () => {} });
  });

  for (const order of ["refund first", "end first"] as const)
    test(`a year given back after nine days, ${order}: on sale only with both, and with Creem's word that nothing else was charged`, async () => {
      const { sub, period } = await paid("plus", "year"), refund = sub.refund(NOW, period), end = sub.is("canceled", NOW + 1000, period);
      answers({});
      await w.deliver(order === "refund first" ? refund : end);
      expect(await ask()).toEqual([409, "already-subscribed"]);
      await w.deliver(order === "refund first" ? end : refund);
      // It was charged for more than is known here, or isn't over yet.
      for (const over of [{ status: "scheduled_cancel" }, { status: "active" }, { current_period_end_date: iso(period.end + DAY) }]) {
        answers(over);
        expect([over, await ask()]).toEqual([over, [409, "not-over"]]);
      }
      answers({});
      expect(await ask()).toEqual([200, undefined]);
    });

  test("a second payment of the same time that nobody told of yet: not until it is known", async () => {
    const { sub, period } = await paid("plus", "year"), twice = sub.paid(START + HOUR, period, { transaction: "tran_twice" });
    await w.deliver(sub.refund(NOW, period), sub.is("canceled", NOW + 1000, period));
    for (const over of [{ last_transaction_id: "tran_twice" }, { last_transaction: { id: "tran_twice" } }]) {
      answers(over);
      expect([over, await ask()]).toEqual([over, [409, "not-over"]]);
    }
    await w.deliver(twice);
    expect([await plan(), await ask()]).toEqual(["plus", [409, "already-subscribed"]]);
    await w.deliver(sub.refund(NOW + HOUR, period, { transaction: "tran_twice" }));
    expect([await plan(), await ask()]).toEqual(["free", [200, undefined]]);
  });

  test("a payment of another month that came without its id says nothing of the last one", async () => {
    const { sub, period } = await paid(), payment = sub.paid(START, period);
    w.db.sqlite.exec("DELETE FROM payment_events WHERE type='subscription.paid'; DELETE FROM payment_charges; DELETE FROM payment_periods");
    travel(second.start + DAY);
    await w.deliver({ ...payment, object: { ...payment.object, last_transaction: undefined } }, sub.paid(second.start, second), sub.refund(second.start + HOUR, second), sub.is("canceled", second.start + 2 * HOUR, second));
    answers({ current_period_end_date: iso(second.end), last_transaction_id: "tran_twice" });
    expect(await ask()).toEqual([409, "not-over"]);
  });

  test("periods from before payments were kept by their id don't hold it back", async () => {
    const { sub, period } = await paid(), old = again(sub.paid(START, period));
    travel(second.start + DAY);
    await w.deliver(sub.paid(second.start, second));
    w.db.sqlite.exec("DELETE FROM payment_charges");
    await w.deliver({ ...old, object: { ...old.object, last_transaction: undefined } });
    travel(second.end + HOUR);
    await w.deliver(sub.is("canceled", second.end, second));
    answers({ current_period_end_date: iso(second.end), last_transaction_id: "tran_known" });
    expect(await ask()).toEqual([200, undefined]);
  });

  test("a cancellation for the end of the period isn't enough", async () => {
    const { sub, period } = await paid("plus", "year");
    answers({});
    await w.deliver(sub.refund(NOW, period), sub.is("scheduled_cancel", NOW + 1000, period));
    expect(await ask()).toEqual([409, "already-subscribed"]);
  });

  test("the new payment starts a month of limits when it is told, and nothing sent again of the old one touches it", async () => {
    const { sub, period } = await paid("plus", "year"), refund = sub.refund(NOW, period), end = sub.is("canceled", NOW + 1000, period);
    use(w.db.sqlite, A.userId, "links", 1000);
    answers({});
    await w.deliver(refund, end);
    const url = await w.checkout(A, "pro"), next = creemSubscription(url), bought = NOW + DAY, month = paidFrom(bought);
    // The page is open and unpaid: the account is still on Free, and that is the only page.
    expect([await plan(), await ask({ plan: "plus" })]).toEqual(["free", [409, "checkout-open"]]);
    travel(bought);
    w.paidAt(url, next);
    await w.deliver(next.completed(bought));
    expect([await plan(), await ask({ plan: "pro" })]).toEqual(["free", [409, "already-subscribed"]]);
    await w.deliver(next.paid(bought, month));
    expect([await links(), (await usage()).resetsAt]).toEqual([{ meter: "links", used: 0, max: 2500 } as never, iso(month.end)]);
    use(w.db.sqlite, A.userId, "links", 12);
    const before = [await state(), await usage()], asked = cancels().length;
    for (const event of [refund, again(refund), end, again(end), again(sub.paid(START, period)), undated(sub.paid(START, period)), sub.is("past_due", bought, period)]) {
      await w.deliver(event);
      expect([event.eventType, await state(), await usage()]).toEqual([event.eventType, ...before]);
    }
    expect([cancels().length, alerts().filter((a) => a.includes("refund"))]).toEqual([asked, []]);
    // It renews like any other, and failing gives it its own 72 hours.
    travel(month.end + HOUR);
    await w.deliver(next.is("past_due", month.end + 1000, month));
    expect((await state()).grace?.until).toBe(iso(month.end + GRACE_MS));
  });
});
