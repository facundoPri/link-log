// Payments told late, twice, out of order or without a date (ADR 0016), with the clock moved by hand: what was used of a month
// stays counted, and news that can't say how old it is never undoes news that can.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { creemSubscription, type CreemEvent } from "../qa/video/creem-events";
import { FAKE_CREEM_ENV } from "../qa/video/fake-creem";
import { deleteRows } from "../worker/delete-account";
import { finishCancellations } from "../worker/payments";
import { addMonths, GRACE_MS } from "../worker/plans";
import type { PayEvery } from "../src/types";
import { orders, paymentsWorker, unseal } from "./support/payments";
import { use } from "./support/plan";

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The last day of a month: the periods the simulator sells after it start on the 28th, and the months of the limits don't. */
const START = Date.parse("2026-01-31T10:30:00.000Z");
type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
type Period = { start: number; end: number };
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
const buy = async (every: PayEvery = "month") => {
  const url = await w.checkout(A, "plus", every), sub = creemSubscription(url);
  w.paidAt(url, sub);
  return sub;
};
type Usage = { id: string; resetsAt: string; limits: { meter: string; used: number; max: number }[] };
const usage = async () => ((await (await w.call("/api/usage/summary", { cookie: A.cookie })).json()) as { plan: Usage }).plan;
const links = async () => (await usage()).limits.find((l) => l.meter === "links")!.used;
const save = async () => (await w.call("/api/import", { cookie: A.cookie, body: { urls: [`https://qa.example/${crypto.randomUUID()}`] } })).status;
const status = async () => (await w.state(A)).subscription!.status;
/** As if it came without the subscription's own date. `sent`: when it was sent, which for one sent again by hand is that day. */
const undated = (event: CreemEvent, sent = event.created_at): CreemEvent => ({ ...event, id: `evt_${crypto.randomUUID()}`, created_at: sent, object: { ...event.object, updated_at: undefined } });
/** Sent again by hand: another event, of that day, about the same thing. */
const again = (event: CreemEvent, sent: number): CreemEvent => ({ ...event, id: `evt_${crypto.randomUUID()}`, created_at: sent });
const refused = async () => {
  const res = await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "plus" } });
  return [res.status, ((await res.json()) as { code?: string }).code];
};

describe("a payment lost and sent again after the next one", () => {
  // `late`: how long after the end of the one before each renewal starts.
  for (const [name, every, late] of [["months that follow each other", "month", 0], ["renewals paid a day late", "month", DAY], ["years paid a day late", "year", DAY]] as const)
    test(`${name}: the month of the limits stays where it was, and what was used of it stays used`, async () => {
      const sub = await buy(every), first = paidFrom(START, every), second = paidFrom(first.end + late, every), third = paidFrom(second.end + late, every);
      await w.deliver(sub.completed(START), sub.paid(START, first));
      travel(third.start + HOUR);
      await w.deliver(sub.paid(third.start, third));
      use(w.db.sqlite, A.userId, "links", 1000);
      const before = await usage(), ends = (await w.state(A)).endsAt;
      expect(await save()).toBe(403);

      const lost = sub.paid(second.start, second);
      for (const event of [lost, lost, again(lost, third.start + 2 * HOUR), undated(lost, third.start + 3 * HOUR)]) {
        await w.deliver(event);
        expect(await usage()).toEqual(before);
        expect([await save(), (await w.state(A)).endsAt]).toEqual([403, ends]);
      }
      // The period is kept all the same.
      expect(w.rows("SELECT starts_at FROM payment_periods ORDER BY starts_at")).toEqual([first, second, third].map((p) => ({ starts_at: p.start })));
      travel(Date.parse(before.resetsAt) - 1);
      expect(await links()).toBe(1000);

      // The next renewal goes on from the same day: one month of limits each month.
      travel(third.end + HOUR);
      await w.deliver(sub.paid(third.end, paidFrom(third.end, every)));
      expect((await usage()).resetsAt).toBe(iso(addMonths(third.start, every === "year" ? 13 : 2)));
    });

  test("the first payment, told after a renewal, moves nothing either", async () => {
    const sub = await buy(), first = paidFrom(START), second = paidFrom(first.end);
    travel(second.start + HOUR);
    await w.deliver(sub.completed(START), sub.paid(second.start, second));
    use(w.db.sqlite, A.userId, "links", 7);
    const before = await usage();
    await w.deliver(sub.paid(START, first));
    expect([before.limits[0]!.used, await usage()]).toEqual([7, before]);
  });

  test("a time without a plan still starts another month, and going back to pay starts it that day", async () => {
    const sub = await buy(), first = paidFrom(START), back = first.end + GRACE_MS + 1;
    await w.deliver(sub.completed(START), sub.paid(START, first));
    use(w.db.sqlite, A.userId, "links", 7);
    travel(back);
    await w.deliver(sub.paid(back, paidFrom(back)));
    expect([await links(), (await usage()).resetsAt]).toEqual([0, iso(addMonths(back, 1))]);
  });

  test("told late during the 72 hours, it doesn't lengthen them", async () => {
    const sub = await buy(), first = paidFrom(START), second = paidFrom(first.end), third = paidFrom(second.end);
    await w.deliver(sub.completed(START), sub.paid(START, first), sub.paid(third.start, third));
    travel(third.end + HOUR);
    await w.deliver(sub.is("past_due", third.end + 1000, third));
    const until = iso(third.end + GRACE_MS);
    expect((await w.state(A)).endsAt).toBe(until);
    for (const event of [sub.paid(second.start, second), undated(sub.paid(second.start, second), third.end + 2 * HOUR)]) {
      await w.deliver(event);
      expect(await w.state(A)).toMatchObject({ endsAt: until, grace: { until }, subscription: { status: "past_due" } });
    }
  });
});

describe("news without a date", () => {
  const first = paidFrom(START), second = paidFrom(first.end);
  const paid = async () => {
    const sub = await buy();
    await w.deliver(sub.completed(START), sub.paid(START, first));
    return sub;
  };

  test("never undoes a cancellation that has one: an old payment, or being called active", async () => {
    const sub = await paid();
    await w.deliver(sub.is("scheduled_cancel", START + 5 * DAY, first));
    const before = await w.state(A);
    for (const old of [sub.paid(START, first), sub.is("active", START, first), sub.is("update", START, first), sub.is("past_due", START + DAY, first), sub.is("paused", START + DAY, first)]) {
      await w.deliver(undated(old, START + 9 * DAY));
      expect([old.eventType, await w.state(A)]).toEqual([old.eventType, before]);
    }
    travel(first.end);
    expect((await w.state(A)).plan).toBe("free");
  });

  test("an old payment sent again never says that a failed renewal went through", async () => {
    const sub = await paid();
    travel(first.end + HOUR);
    await w.deliver(sub.is("past_due", first.end + 1000, first));
    const before = await w.state(A);
    await w.deliver(undated(sub.paid(START, first), first.end + HOUR));
    expect(await w.state(A)).toEqual(before);
    expect(before).toMatchObject({ endsAt: iso(first.end + GRACE_MS), subscription: { status: "past_due" } });
  });

  test("the payment of the period that failed does, and that failure sent again changes nothing", async () => {
    const sub = await paid(), failure = sub.is("past_due", first.end + 1000, first);
    travel(first.end + DAY);
    await w.deliver(failure, undated(sub.paid(first.end + DAY, second)));
    const state = await w.state(A);
    expect(state).toMatchObject({ plan: "plus", endsAt: iso(second.end), subscription: { status: "active" } });
    expect("grace" in state).toBe(false);
    await w.deliver(again(failure, first.end + DAY));
    expect(await w.state(A)).toEqual(state);
  });

  test("an old plan's name never replaces a newer one, and a renewal of another plan does", async () => {
    const PRO = { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }, sub = await paid();
    await w.deliver(sub.is("update", START + DAY, first, PRO), undated(sub.paid(START, first), START + 2 * DAY), undated(sub.is("update", START, first), START + 2 * DAY));
    expect((await w.state(A)).plan).toBe("pro");
    travel(second.start + HOUR);
    await w.deliver(undated(sub.paid(second.start, second)));
    expect((await w.state(A)).plan).toBe("plus");
  });

  test("a payment without one settles only the failure of its own renewal", async () => {
    const sub = await paid();
    travel(second.start + 10 * DAY);
    await w.deliver(sub.is("past_due", second.start + 9 * DAY, second, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }), undated(sub.paid(second.start, second)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt: iso(second.end), subscription: { status: "past_due" } });
  });

  test("a cancellation told for the first time counts without one, and has no 72 hours", async () => {
    const sub = await paid(), failure = sub.is("past_due", first.end - 3 * HOUR, first), cancelled = undated(sub.is("scheduled_cancel", first.end - 2 * HOUR, first));
    await w.deliver(failure, cancelled);
    travel(first.end);
    expect([await status(), (await w.state(A)).plan]).toEqual(["scheduled_cancel", "free"]);
  });

  test("one from a period already renewed, or told before it was taken back, does not", async () => {
    const sub = await paid();
    await w.deliver(sub.paid(second.start, second), undated(sub.is("scheduled_cancel", START + DAY, first), second.start + DAY));
    expect(await status()).toBe("active");
    await w.deliver(sub.is("scheduled_cancel", second.start + DAY, second), sub.is("update", second.start + 2 * DAY, second), undated(sub.is("scheduled_cancel", second.start + DAY, second), second.start + 3 * DAY));
    expect(await status()).toBe("active");
  });

  test("a cancellation that says neither when nor of which period changes nothing, and is taken", async () => {
    const sub = await paid(), event = undated(sub.is("scheduled_cancel", START + DAY, first));
    await w.deliver({ ...event, object: { ...event.object, current_period_start_date: undefined, current_period_end_date: undefined, last_transaction: undefined } });
    expect(await status()).toBe("active");
  });

  for (const [date, old] of [["its", again], ["no", undated]] as const)
    test(`a cancellation of the month before, sent again with ${date} date, neither counts nor hides the first one of this month`, async () => {
      const sub = await paid(), january = sub.is("scheduled_cancel", START + DAY, first), failure = sub.is("past_due", second.end - 3 * HOUR, second);
      await w.deliver(january, sub.paid(second.start, second), old(january, second.start + DAY), failure);
      expect(await status()).toBe("past_due");
      await w.deliver(undated(sub.is("scheduled_cancel", second.end - 2 * HOUR, second)));
      expect(await status()).toBe("scheduled_cancel");
    });

  test("nor does it when the renewal has no date either", async () => {
    const sub = await paid(), january = sub.is("scheduled_cancel", START + DAY, first);
    await w.deliver(january, undated(sub.paid(second.start, second)), undated(january, second.start + 5 * DAY));
    expect(await status()).toBe("active");
  });

  test("a renewal charged before its period starts, sent again, doesn't undo what came after it", async () => {
    const sub = await paid(), charge = undated(sub.paid(first.end - 5 * HOUR, second));
    await w.deliver(charge, sub.is("scheduled_cancel", first.end - 3 * HOUR, first));
    w.db.sqlite.query("UPDATE payment_subscriptions SET asked_every='year',asked_at=?").run(first.end - 3 * HOUR);
    travel(second.start + DAY);
    await w.deliver(undated(charge, second.start + DAY));
    expect([await status(), w.rows("SELECT asked_every FROM payment_subscriptions")]).toEqual(["scheduled_cancel", [{ asked_every: "year" }]]);
  });

  test("another payment that ends the same day isn't the same one again", async () => {
    const PRO = { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }, sub = await paid();
    await w.deliver(undated(sub.paid(START + 14 * DAY, { start: START + 14 * DAY, end: first.end }, PRO)));
    expect((await w.state(A)).plan).toBe("pro");
  });

  test("a cancellation after a renewal charged early counts, though the period in course is still the one before", async () => {
    const charge = (s: ReturnType<typeof creemSubscription>) => undated(s.paid(first.end - 5 * HOUR, second)), sub = await paid();
    await w.deliver(charge(sub), undated(sub.is("scheduled_cancel", first.end - 3 * HOUR, first)));
    expect(await status()).toBe("scheduled_cancel");
  });

  test("with a date, a period told unpaid names the plan of a checkout, whichever comes first", async () => {
    const sub = await buy(), events = [sub.completed(START), sub.is("expired", START, first, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO })];
    for (const order of [events, [...events].reverse()]) {
      w.db.sqlite.exec("DELETE FROM payment_subscriptions; DELETE FROM payment_events");
      await w.deliver(...order);
      expect(w.rows("SELECT plan,status FROM payment_subscriptions")).toEqual([{ plan: "pro", status: "active" }]);
    }
  });

  test("one that doesn't say its period doesn't hide the first one that does", async () => {
    const sub = await paid(), event = undated(sub.is("scheduled_cancel", START + DAY, first));
    await w.deliver({ ...event, object: { ...event.object, current_period_start_date: undefined } }, sub.is("past_due", first.end - 3 * HOUR, first), undated(sub.is("scheduled_cancel", first.end - 2 * HOUR, first)));
    expect(await status()).toBe("scheduled_cancel");
  });

  test("a cancellation taken back and sent again doesn't count, even if nothing has a date", async () => {
    const sub = await paid(), cancelled = undated(sub.is("scheduled_cancel", START + DAY, first));
    await w.deliver(cancelled, undated(sub.is("active", START + 2 * DAY, first)), undated(cancelled, START + 9 * DAY));
    expect(await status()).toBe("active");
  });

  test("an end without a date is as new as the day it was sent, for which subscription is shown", async () => {
    const sub = await paid();
    await w.deliver(undated(sub.is("canceled", START + 9 * DAY, first)));
    w.db.sqlite.query("INSERT INTO payment_subscriptions(id,user_id,plan,every,plan_at,status,status_at) VALUES('sub_other',?,'plus','year',?,'canceled',?)").run(A.userId, START, START + 5 * DAY);
    expect((await w.state(A)).subscription).toMatchObject({ every: "month" });
  });

  test("the newest of two subscriptions is the one shown, even if nothing of it has a date", async () => {
    const old = await paid();
    await w.deliver(old.is("canceled", first.end, first));
    travel(second.start + 5 * DAY);
    w.db.sqlite.query("INSERT INTO payment_subscriptions(id,user_id,plan,every,plan_at,status,status_at) VALUES('sub_new',?,'plus','year',1,'canceled',?)").run(A.userId, second.start + DAY - Date.parse("2020-01-01T00:00:00.000Z"));
    expect((await w.state(A)).subscription).toMatchObject({ every: "year" });
  });

  test("it never voids the choice to pay by hand for the other interval, and a renewal after it does", async () => {
    const sub = await paid(), choice = () => w.rows("SELECT asked_every FROM payment_subscriptions")[0]!.asked_every;
    w.db.sqlite.query("UPDATE payment_subscriptions SET asked_every='year',asked_at=?").run(START + 3 * DAY);
    await w.deliver(undated(sub.is("active", START, first), START + 4 * DAY), undated(sub.paid(START, first), START + 4 * DAY));
    expect(choice()).toBe("year");
    travel(second.start + HOUR);
    await w.deliver(undated(sub.paid(second.start, second)));
    expect(choice()).toBeNull();
  });

  test("where nothing has one, the event's own says which is newer, and a payment is as old as what it paid for", async () => {
    const sub = await buy();
    await w.deliver(undated(sub.completed(START)), undated(sub.paid(START, first)), undated(sub.is("scheduled_cancel", START + 5 * DAY, first)));
    expect(await status()).toBe("scheduled_cancel");
    await w.deliver(undated(sub.paid(START, first), START + 6 * DAY));
    expect(await status()).toBe("scheduled_cancel");
    await w.deliver(undated(sub.is("active", START + 7 * DAY, first)));
    expect(await status()).toBe("active");
  });

  test("a sign-up waiting for its payment goes on waiting after a failure without one", async () => {
    const sub = await buy();
    await w.deliver(sub.completed(START), undated(sub.is("past_due", START, first)));
    expect(await status()).toBe("active");
  });

  test("saying that it is cancelled is always the end, and never opens another page while there is paid time", async () => {
    const sub = await paid();
    await w.deliver(undated(sub.is("canceled", START + DAY, first)), undated(sub.paid(START, first), START + 2 * DAY), sub.is("update", START + 3 * DAY, first));
    expect([await status(), (await w.state(A)).endsAt, await refused()]).toEqual(["canceled", iso(first.end), [409, "already-subscribed"]]);
  });

  test("a charge without one, after the account was deleted, is still cancelled, and one already known isn't asked about again", async () => {
    const sub = await buy();
    await w.deliver(undated(sub.completed(START)), undated(sub.paid(START, first)), undated(sub.is("canceled", START + DAY, first)));
    travel(first.end + HOUR);
    await w.call("/api/payments/check", { cookie: A.cookie, body: {} });
    await deleteRows(w.env.DB, { id: A.userId, email: "a@example.test" });
    await finishCancellations(w.env);
    const waiting = () => w.rows("SELECT 1 FROM payment_cancellations WHERE cancelled_at IS NULL").length;
    expect(waiting()).toBe(0);
    // One from before says nothing new.
    await w.send(undated(sub.is("canceled", START + DAY, first)));
    await w.send(undated(sub.paid(START, first)));
    expect(waiting()).toBe(0);
    await w.send(undated(sub.paid(first.end + 2 * HOUR, second)));
    expect(waiting()).toBe(1);
  });
});

describe("in any order", () => {
  const first = paidFrom(START), second = paidFrom(first.end), third = paidFrom(second.end);
  type Sub = ReturnType<typeof creemSubscription>;
  const lives: Record<string, { events: (s: Sub) => CreemEvent[]; status: string; end: number; plan?: string }> = {
    "cancelled, with an old payment sent again without a date": {
      events: (s) => [s.paid(START, first), s.is("scheduled_cancel", START + DAY, first), undated(s.paid(START, first), START + 2 * DAY), undated(s.is("active", START, first), START + 2 * DAY)],
      status: "scheduled_cancel", end: first.end,
    },
    "a renewal without a date, after an upgrade and a cancellation taken back that have one": {
      events: (s) => [s.paid(START, first), s.is("update", START + DAY, first, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }), s.is("scheduled_cancel", START + 2 * DAY, first), undated(s.paid(second.start, second))],
      status: "active", end: second.end, plan: "plus",
    },
    "a charge that failed, and went through on another day, told without a date": {
      events: (s) => [s.paid(START, first), s.is("past_due", first.end + 1000, first), undated(s.paid(first.end + DAY, second))],
      status: "active", end: second.end,
    },
    "a renewal without a date, and an upgrade whose charge failed later": {
      events: (s) => [s.paid(START, first), undated(s.paid(second.start, second)), s.is("past_due", second.start + 9 * DAY, second, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO })],
      status: "past_due", end: second.end,
    },
    "a cancellation without a date after a renewal, in the period it is of": {
      events: (s) => [s.paid(START, first), s.paid(second.start, second), undated(s.is("scheduled_cancel", second.start + DAY, second))],
      status: "scheduled_cancel", end: second.end,
    },
    "a charge that failed, and then a cancellation without a date": {
      events: (s) => [s.paid(START, first), s.is("past_due", first.end - 3 * HOUR, first), undated(s.is("scheduled_cancel", first.end - 2 * HOUR, first))],
      status: "scheduled_cancel", end: first.end,
    },
    "three payments, the second sent twice, once without a date": {
      events: (s) => [s.paid(START, first), s.paid(second.start, second), undated(s.paid(second.start, second), third.start + DAY), s.paid(third.start, third)],
      status: "active", end: third.end,
    },
    "a renewal that failed after an old payment was sent again": {
      events: (s) => [s.paid(START, first), s.paid(second.start, second), undated(s.paid(START, first), second.end + DAY), s.is("past_due", second.end + 1000, second)],
      status: "past_due", end: second.end + GRACE_MS,
    },
  };
  for (const [name, { events, status: last, end, plan = "plus" }] of Object.entries(lives))
    test(`it ends the same: ${name}`, async () => {
      const sub = await buy(), all = events(sub);
      travel(Math.min(end - 1, third.start + 2 * DAY));
      for (const order of orders([...all.keys()])) {
        for (const table of ["user_plans", "payment_subscriptions", "payment_events"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
        for (const i of order) expect((await w.send(all[i]!)).status).toBe(200);
        const state = await w.state(A);
        expect([order, state.plan, state.subscription!.status, state.endsAt]).toEqual([order, plan, last, iso(end)]);
      }
    }, 60_000);
});
