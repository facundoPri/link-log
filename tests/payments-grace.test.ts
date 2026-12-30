// The three days a plan lasts when its renewal fails (ADR 0016), with the clock moved by hand. They count from the end of
// the last period paid, and only the news of that renewal opens them.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { creemSubscription, type CreemEvent } from "../qa/video/creem-events";
import { FAKE_CREEM_ENV } from "../qa/video/fake-creem";
import { deleteRows } from "../worker/delete-account";
import { addMonths, GRACE_MS, PLANS, planAt } from "../worker/plans";
import type { PayEvery } from "../src/types";
import { orders, paymentsWorker, unseal } from "./support/payments";
import { use } from "./support/plan";

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The last day of a month, so that the months of the limits are the hard ones. */
const START = Date.parse("2026-01-31T10:30:00.000Z");
type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
type Sub = ReturnType<typeof creemSubscription>;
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
const paidFrom = (start: number, every: PayEvery = "month") => ({ start, end: addMonths(start, every === "year" ? 12 : 1) });
const buy = async (plan: "plus" | "pro" = "plus", every: PayEvery = "month", who = A) => {
  const url = await w.checkout(who, plan, every), sub = creemSubscription(url);
  w.paidAt(url, sub);
  return sub;
};
/** A subscription whose first period is paid. `ends`: when that period does. */
const subscribed = async (plan: "plus" | "pro" = "plus", every: PayEvery = "month") => {
  const sub = await buy(plan, every), first = paidFrom(START, every);
  await w.deliver(sub.completed(START), sub.paid(START, first));
  return { sub, first, ends: first.end };
};
/** A second page of the account, which takes Creem being wrong about the first. */
const pageOfTheirs = async (plan: "plus" | "pro") => {
  const { ref } = w.rows("SELECT ref FROM payment_accounts")[0] as { ref: string };
  return `https://checkout.creem.qa.example/ch_theirs?asked=${encodeURIComponent(JSON.stringify({ product_id: plan === "pro" ? FAKE_CREEM_ENV.CREEM_PRODUCT_PRO : FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS, request_id: ref, success_url: "https://x", metadata: { linklog_ref: ref } }))}`;
};
const usage = async (who = A) => ((await (await w.call("/api/usage/summary", { cookie: who.cookie })).json()) as { plan: { id: string; resetsAt: string; limits: { meter: string; used: number; max: number }[] } }).plan;
const planNow = async () => [(await w.state(A)).plan, (await usage()).id];
const buyAnother = async () => {
  const res = await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "plus" } });
  return [res.status, ((await res.json()) as { code?: string }).code];
};
const cancel = async () => (await w.call("/api/payments/cancel", { cookie: A.cookie, body: {} })).status;
const sold = () => w.creem.calls.filter((c) => c.method === "POST" && c.url.endsWith("/checkouts")).length;

describe("a renewal that fails", () => {
  for (const every of ["month", "year"] as const)
    for (const plan of ["plus", "pro"] as const)
      test(`${plan} by the ${every}: the plan and its limits last 72 hours from the end of what was paid, and then the account is on Free`, async () => {
        const { sub, first, ends } = await subscribed(plan, every), until = ends + 72 * HOUR;
        expect(GRACE_MS).toBe(72 * HOUR);
        const limits = { links: PLANS[plan].monthly.links, saved: PLANS[plan].savedLinks, autotags: PLANS[plan].monthly.autotags, lenses: PLANS[plan].monthly.lenses, tags: PLANS[plan].tags };
        const given = async () => Object.fromEntries((await usage()).limits.map(({ meter, max }) => [meter, max]));

        travel(ends - 1);
        expect(await w.state(A)).toMatchObject({ plan, endsAt: iso(ends) });
        travel(ends + 5000);
        await w.deliver(sub.is("past_due", ends + 5000, first));
        expect(await w.state(A)).toMatchObject({ plan, endsAt: iso(until), grace: { from: iso(ends), until: iso(until) }, subscription: { plan, every, status: "past_due" } });
        expect(await given()).toEqual(limits);

        travel(until - 1);
        expect([await planNow(), await given()]).toEqual([[plan, plan], limits]);
        travel(until);
        expect(await planNow()).toEqual(["free", "free"]);
        const state = await w.state(A);
        expect([state.endsAt, "grace" in state, state.subscription!.status]).toEqual([null, false, "past_due"]);
        // What was paid for stays as it was: the three days are never written as time paid.
        expect(w.planRow(A.userId)).toEqual({ plan, started_at: START, ends_at: ends });
        expect(w.rows("SELECT starts_at,ends_at FROM payment_periods")).toEqual([{ starts_at: first.start, ends_at: first.end }]);
      });

  test("told a little before the period ends, it says both dates, and the days count from that end", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends - HOUR);
    await w.deliver(sub.is("past_due", ends - HOUR, first));
    expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt: iso(ends), grace: { from: iso(ends), until: iso(ends + 72 * HOUR) } });
    travel(ends + 72 * HOUR - 1);
    expect(await planNow()).toEqual(["plus", "plus"]);
    travel(ends + 72 * HOUR);
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("until its news arrives there are no days: the plan ends with what was paid, and comes back for what is left of them", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + 10 * HOUR);
    expect(await planNow()).toEqual(["free", "free"]);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt: iso(ends + 72 * HOUR) });
  });

  test("news that comes when the days are over gives nothing", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + 72 * HOUR);
    await w.deliver(sub.is("past_due", ends + 1000, first), sub.is("unpaid", ends + 72 * HOUR, first));
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("more tries, repeated news and the end of the period told late never move the last day", async () => {
    const { sub, first, ends } = await subscribed(), until = iso(ends + 72 * HOUR), failure = sub.is("past_due", ends + 1000, first);
    travel(ends + 2000);
    await w.deliver(failure);
    for (const [hours, event] of [[1, failure], [20, sub.is("past_due", ends + 20 * HOUR, first)], [30, sub.is("expired", ends + 30 * HOUR, first)], [50, sub.is("unpaid", ends + 50 * HOUR, first)], [71, { ...failure, id: "evt_again", created_at: ends + 71 * HOUR }]] as [number, CreemEvent][]) {
      travel(ends + hours * HOUR);
      await w.deliver(event);
      expect([hours, (await w.state(A)).endsAt]).toEqual([hours, until]);
    }
    travel(ends + 72 * HOUR);
    await w.deliver(sub.is("past_due", ends + 72 * HOUR, first));
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("being called active again, with no payment, neither ends the days nor adds to them", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + HOUR);
    await w.deliver(sub.is("past_due", ends + 1000, first), sub.is("active", ends + HOUR, first));
    const state = await w.state(A);
    expect([state.endsAt, "renewsAt" in state]).toEqual([iso(ends + 72 * HOUR), false]);
    travel(ends + 72 * HOUR);
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("a failure of the period before, sent again near the next end without its date, is not this one's", async () => {
    const { sub, first, ends } = await subscribed(), second = paidFrom(ends);
    const again = sub.is("past_due", second.end - HOUR, first);
    await w.deliver(sub.is("past_due", ends + 1000, first), sub.paid(ends + DAY, second), { ...again, object: { ...again.object, updated_at: undefined } });
    expect("grace" in (await w.state(A))).toBe(false);
    travel(second.end);
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("with two subscriptions, of the same plan or not, a failure of one never lengthens what the other gave", async () => {
    for (const plan of ["pro", "plus"] as const) {
      const { sub, first, ends } = await subscribed(), before = { start: first.start - DAY, end: ends - DAY };
      const other = creemSubscription(await pageOfTheirs(plan));
      await w.deliver(other.paid(START - DAY, before), other.is("canceled", ends - DAY, before));
      w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at,granted) VALUES(?,?,?,1)").run(other.id, ends - DAY, ends + DAY);
      await w.deliver(sub.is("past_due", ends + 1000, first));
      travel(ends + HOUR);
      expect(await w.state(A)).toMatchObject({ plan, endsAt: iso(ends + DAY) });
      travel(ends + DAY);
      expect([plan, await planNow()]).toEqual([plan, ["free", "free"]]);
      for (const table of ["user_plans", "payment_subscriptions", "payment_checkouts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
      travel(START);
    }
  });

  test("time given by hand past those days is what lasts, and one that ends inside them is followed by the rest", async () => {
    const { sub, first, ends } = await subscribed();
    const grant = (to: number) => {
      w.db.sqlite.query("DELETE FROM payment_periods WHERE granted").run();
      w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at,granted) VALUES(?,?,?,1)").run(sub.id, ends, to);
      w.db.sqlite.query("UPDATE user_plans SET ends_at=?").run(to);
    };
    travel(ends + 1000);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    grant(ends + 5 * DAY);
    const longer = await w.state(A);
    expect([longer.endsAt, "grace" in longer]).toEqual([iso(ends + 5 * DAY), false]);
    grant(ends + DAY);
    expect(await w.state(A)).toMatchObject({ endsAt: iso(ends + DAY), grace: { from: iso(ends), until: iso(ends + 72 * HOUR) } });
  });
});

describe("paying after all", () => {
  test("within the days: the plan lasts as long as the period paid, without them on top", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + 1000);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    travel(ends + 2 * DAY);
    const second = paidFrom(ends);
    await w.deliver(sub.paid(ends + 2 * DAY, second));
    const state = await w.state(A);
    expect([state.plan, state.endsAt, "grace" in state]).toEqual(["plus", iso(second.end), false]);
    // An old try told now changes nothing, and neither does the end of the new period by itself.
    await w.deliver(sub.is("past_due", ends + DAY, first));
    expect(await w.state(A)).toEqual(state);
    travel(second.end);
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("a period that starts the day it is paid is kept as it is, and the month of the limits goes on", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + 1000);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    use(w.db.sqlite, A.userId, "links", 7);
    const before = await usage(), paid = ends + 2 * DAY;
    travel(paid);
    await w.deliver(sub.paid(paid, paidFrom(paid)));
    expect((await w.state(A)).endsAt).toBe(iso(addMonths(paid, 1)));
    // Failing to pay is no way to start the month over.
    expect(await usage()).toEqual(before);
    expect(before.limits.find((l) => l.meter === "links")).toMatchObject({ used: 7, max: 1000 });
  });

  test("once they are over: the plan comes back from the payment on, and its month starts then", async () => {
    const { sub, first, ends } = await subscribed();
    await w.deliver(sub.is("past_due", ends + 1000, first));
    const paid = ends + 72 * HOUR + 1;
    travel(paid);
    expect(await planNow()).toEqual(["free", "free"]);
    await w.deliver(sub.paid(paid, paidFrom(paid)));
    expect(w.planRow(A.userId)).toEqual({ plan: "plus", started_at: paid, ends_at: addMonths(paid, 1) });
  });

  test("the next renewal that fails has days of its own, from its own end", async () => {
    const { sub, first, ends } = await subscribed(), second = paidFrom(ends);
    await w.deliver(sub.is("past_due", ends + 1000, first), sub.paid(ends + DAY, second), sub.is("past_due", second.end + 1000, second));
    travel(second.end + 72 * HOUR - 1);
    expect(await planNow()).toEqual(["plus", "plus"]);
    travel(second.end + 72 * HOUR);
    expect(await planNow()).toEqual(["free", "free"]);
  });
});

describe("the monthly limits", () => {
  test("paid a little late, the months go on whether or not the failure is told, and one told later moves nothing", async () => {
    const { sub, first, ends } = await subscribed(), second = paidFrom(ends + DAY);
    travel(ends + DAY);
    await w.deliver(sub.paid(ends + DAY, second));
    expect(w.planRow(A.userId)).toEqual({ plan: "plus", started_at: second.start, ends_at: second.end });
    use(w.db.sqlite, A.userId, "links", 1000);
    const before = await usage();
    expect(before.resetsAt).toBe(iso(addMonths(START, 2)));
    await w.deliver(sub.is("past_due", ends + 1000, first));
    expect(await usage()).toEqual(before);
  });

  test("a payment for days still to come gives nothing before them, once the subscription is cancelled", async () => {
    const { sub, first, ends } = await subscribed(), second = paidFrom(ends + 2 * DAY);
    await w.deliver(sub.is("past_due", ends + 1000, first), sub.paid(ends + 2000, second), sub.is("canceled", ends + 3000, first));
    travel(ends + DAY);
    expect(await planNow()).toEqual(["free", "free"]);
    travel(second.start);
    expect(await planNow()).toEqual(["plus", "plus"]);
  });

  for (const every of ["month", "year"] as const)
    test(`paid by the ${every}, the months go on from the same day, and what is used in those days counts`, async () => {
      const { sub, first, ends } = await subscribed("plus", every);
      travel(ends - HOUR);
      use(w.db.sqlite, A.userId, "links", 900);
      travel(ends + HOUR);
      await w.deliver(sub.is("past_due", ends + 1000, first));
      // A month of the limits ends with the period, so another one starts.
      expect(await usage()).toMatchObject({ resetsAt: iso(addMonths(START, every === "year" ? 13 : 2)) });
      use(w.db.sqlite, A.userId, "links", 1000);
      const save = async () => (await w.call("/api/import", { cookie: A.cookie, body: { urls: [`https://qa.example/${crypto.randomUUID()}`] } })).status;
      expect(await save()).toBe(403);
      travel(ends + DAY);
      await w.deliver(sub.paid(ends + DAY, paidFrom(ends, every)));
      expect((await usage()).limits.find((l) => l.meter === "links")).toMatchObject({ used: 1000, max: 1000 });
      expect(await save()).toBe(403);
    });

  test("when the days end nothing saved goes, and Free's limits apply", async () => {
    const { sub, first, ends } = await subscribed();
    await w.deliver(sub.is("past_due", ends + 1000, first));
    travel(ends + DAY);
    const save = async (name: string) => (await w.call("/api/import", { cookie: A.cookie, body: { urls: [`https://qa.example/${name}`], tags: Array.from({ length: 12 }, (_, i) => `${name}${i}`) } })).status;
    expect(await save("grace")).toBe(200);
    const kept = () => w.rows("SELECT (SELECT count(*) FROM links) links,(SELECT count(*) FROM tags) tags");
    const before = kept();
    expect(before).toEqual([{ links: 1, tags: 12 }]);
    travel(ends + 72 * HOUR);
    expect((await usage()).limits.find((l) => l.meter === "tags")).toEqual({ meter: "tags", used: 12, max: 10 });
    expect(await save("free")).toBe(403);
    expect(kept()).toEqual(before);
  });
});

describe("who has no such days", () => {
  test("a sign-up whose first payment failed", async () => {
    const sub = await buy();
    await w.deliver(sub.completed(START), sub.is("past_due", START + 1000, paidFrom(START)), sub.is("unpaid", START + 2000, paidFrom(START)));
    expect(await planNow()).toEqual(["free", "free"]);
    expect("grace" in (await w.state(A))).toBe(false);
  });

  test("whoever cancelled: at the end of the period, during the days, or with the news in the other order", async () => {
    const { sub, first, ends } = await subscribed();
    await w.deliver(sub.is("scheduled_cancel", ends - 2 * HOUR, first), sub.is("past_due", ends - 3 * HOUR, first));
    travel(ends);
    expect(await planNow()).toEqual(["free", "free"]);
    await w.deliver(sub.ended(ends + 5 * HOUR, first), sub.is("past_due", ends + 6 * HOUR, first));
    travel(ends + 6 * HOUR);
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("whoever cancelled, when an old failure is sent again without its date", async () => {
    const { sub, first, ends } = await subscribed(), again = sub.is("past_due", ends + HOUR, first);
    await w.deliver(sub.is("past_due", ends - 3 * HOUR, first), sub.is("scheduled_cancel", ends - 2 * HOUR, first), { ...again, object: { ...again.object, updated_at: undefined } });
    travel(ends + HOUR);
    expect([await planNow(), (await w.state(A)).subscription!.status]).toEqual([["free", "free"], "scheduled_cancel"]);
  });

  test("whoever cancelled at the very time a charge failed", async () => {
    for (const reverse of [false, true]) {
      const { sub, first, ends } = await subscribed(), news = [sub.is("unpaid", ends - HOUR, first), sub.is("scheduled_cancel", ends - HOUR, first)];
      await w.deliver(...(reverse ? news.reverse() : news));
      const state = await w.state(A);
      expect([reverse, state.subscription!.status, "grace" in state]).toEqual([reverse, "scheduled_cancel", false]);
      for (const table of ["user_plans", "payment_subscriptions", "payment_checkouts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
    }
  });

  test("whoever cancelled, when the end of the period is told as if it were still active", async () => {
    const { sub, first, ends } = await subscribed();
    await w.deliver(sub.is("past_due", ends - 3 * HOUR, first), sub.is("scheduled_cancel", ends - 2 * HOUR, first), sub.is("expired", ends + HOUR, first));
    travel(ends + HOUR);
    expect([await planNow(), (await w.state(A)).subscription!.status]).toEqual([["free", "free"], "scheduled_cancel"]);
  });

  test("cancelling during them stops it at once, and they end when Creem confirms it", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + HOUR);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    expect(await cancel()).toBe(200);
    expect(w.creem.calls.at(-1)).toMatchObject({ method: "POST", body: { mode: "immediate" } });
    expect(await planNow()).toEqual(["plus", "plus"]);
    await w.deliver(sub.is("canceled", ends + HOUR + 1000, first));
    expect(await planNow()).toEqual(["free", "free"]);
    expect("grace" in (await w.state(A))).toBe(false);
  });

  test("cancelling with only time given by hand left stops it at once too, and that time stays", async () => {
    const { sub, first, ends } = await subscribed();
    w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at,granted) VALUES(?,?,?,1)").run(sub.id, ends, ends + DAY);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    travel(ends + HOUR);
    expect(await cancel()).toBe(200);
    expect(w.creem.calls.at(-1)).toMatchObject({ method: "POST", body: { mode: "immediate" } });
    await w.deliver(sub.is("canceled", ends + HOUR, first));
    const state = await w.state(A);
    expect([state.plan, state.endsAt, "grace" in state]).toEqual(["plus", iso(ends + DAY), false]);
  });

  test("whoever chose to pay by hand for the other interval, even if the renewal was tried all the same", async () => {
    const { sub, first, ends } = await subscribed();
    w.db.sqlite.query("UPDATE payment_subscriptions SET asked_every='year',asked_at=?").run(ends - DAY);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    travel(ends + 1000);
    expect(await planNow()).toEqual(["free", "free"]);
    // Once it goes on as it was, that choice is void.
    await w.deliver(sub.is("active", ends + 2000, first));
    expect(await planNow()).toEqual(["plus", "plus"]);
  });

  test("a charge that failed long before the period ended: it was for something else", async () => {
    const { sub, first, ends } = await subscribed();
    await w.deliver(sub.is("past_due", ends - 2 * DAY, first));
    expect("grace" in (await w.state(A))).toBe(false);
    travel(ends);
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("a change of plan or of interval whose charge failed, however near the end, or one that names no plan", async () => {
    for (const other of [{ productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }, { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS_YEARLY }, { product: { billing_period: "every-year" } }, { productId: "prod_other" }]) {
      const { sub, first, ends } = await subscribed();
      await w.deliver(sub.is("past_due", ends - HOUR, first, other));
      travel(ends);
      expect(await planNow()).toEqual(["free", "free"]);
      // The renewal itself, told after it.
      await w.deliver(sub.is("past_due", ends + 1000, first));
      expect(await planNow()).toEqual(["plus", "plus"]);
      for (const table of ["user_plans", "payment_subscriptions", "payment_checkouts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
      travel(START);
    }
  });

  test("a pause, or a renewal nobody said had failed", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + HOUR);
    await w.deliver(sub.is("expired", ends + 1000, first));
    expect(await planNow()).toEqual(["free", "free"]);
    await w.deliver(sub.is("past_due", ends + 2000, first), sub.is("paused", ends + 3000, first));
    expect(await planNow()).toEqual(["free", "free"]);
  });

  test("a plan given by hand, with no end, stays as it is", async () => {
    const { sub, first, ends } = await subscribed();
    w.db.sqlite.query("UPDATE user_plans SET ends_at=NULL").run();
    await w.deliver(sub.is("past_due", ends + 1000, first));
    travel(ends + 4 * DAY);
    const state = await w.state(A);
    expect([state.plan, state.endsAt, "grace" in state]).toEqual(["plus", null, false]);
  });
});

describe("never two charges", () => {
  test("nothing else is sold during the days, nor after them while the subscription can still charge", async () => {
    const { sub, first, ends } = await subscribed();
    await w.deliver(sub.is("past_due", ends + 1000, first));
    for (const ms of [ends + HOUR, ends + 72 * HOUR - 1, ends + 72 * HOUR, ends + 30 * DAY]) {
      travel(ms);
      expect([ms - ends, await buyAnother()]).toEqual([ms - ends, [409, "already-subscribed"]]);
    }
    expect(sold()).toBe(1);
  });

  test("cancelled during them, a plan is on sale only once Creem confirms that it charged for nothing more", async () => {
    const { sub, first, ends } = await subscribed();
    travel(ends + HOUR);
    await w.deliver(sub.is("past_due", ends + 1000, first));
    await cancel();
    expect(await buyAnother()).toEqual([409, "already-subscribed"]);
    await w.deliver(sub.is("canceled", ends + HOUR, first));
    // It charged just before: that payment's event is on its way.
    const answer = (end: number) => (w.creem.answer = () => Response.json({ id: sub.id, status: "canceled", current_period_end_date: iso(end) }));
    answer(paidFrom(ends).end);
    expect(await buyAnother()).toEqual([409, "not-over"]);
    await w.deliver(sub.paid(ends + HOUR - 1, paidFrom(ends)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt: iso(paidFrom(ends).end) });
    expect(sold()).toBe(1);
  });
});

describe("in any order", () => {
  const failed = (s: Sub, ends: number, first: ReturnType<typeof paidFrom>) => [s.paid(START, first), s.is("past_due", ends + 1000, first), s.is("past_due", ends + DAY, first), s.is("expired", ends + 2 * HOUR, first)];
  const lives: Record<string, { events: (s: Sub, ends: number, first: ReturnType<typeof paidFrom>) => CreemEvent[]; until: (ends: number) => number | null }> = {
    "a renewal that never went through": { events: failed, until: (ends) => ends + 72 * HOUR },
    "one paid on the second day": { events: (s, ends, first) => [...failed(s, ends, first), s.paid(ends + 2 * DAY, paidFrom(ends))], until: (ends) => addMonths(ends, 1) },
    "one cancelled on the second day": { events: (s, ends, first) => [...failed(s, ends, first), s.is("canceled", ends + 2 * DAY, first)], until: () => null },
  };
  for (const [name, { events, until }] of Object.entries(lives))
    test(`it ends the same: ${name}`, async () => {
      const sub = await buy(), first = paidFrom(START), ends = first.end, all = events(sub, ends, first);
      travel(ends + 2 * DAY + 1000);
      for (const order of orders([...all.keys()])) {
        for (const table of ["user_plans", "payment_subscriptions", "payment_events"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
        for (const i of order) expect((await w.send(all[i]!)).status).toBe(200);
        const at = until(ends);
        expect([order, (await w.state(A)).endsAt]).toEqual([order, at === null ? null : iso(at)]);
      }
    }, 60_000);
});

test("deleting the account during the days cancels the subscription, and its later news brings nothing back", async () => {
  const { sub, first, ends } = await subscribed();
  travel(ends + HOUR);
  await w.deliver(sub.is("past_due", ends + 1000, first));
  await deleteRows(w.env.DB, { id: A.userId, email: "a@example.test" });
  expect(w.rows("SELECT subscription_id FROM payment_cancellations")).toEqual([{ subscription_id: sub.id }]);
  expect((await w.send(sub.is("past_due", ends + DAY, first))).status).toBe(200);
  expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
  expect(w.rows("SELECT * FROM payment_subscriptions")).toEqual([]);
});

test("a plan with no such days reads as before", () => {
  const row = { plan: "plus", started_at: START, ends_at: START + DAY };
  expect([planAt(row, START + DAY - 1).id, planAt(row, START + DAY).id, planAt({ ...row, grace_ends_at: START + 2 * DAY }, START + 2 * DAY - 1).id]).toEqual(["plus", "free", "plus"]);
});
