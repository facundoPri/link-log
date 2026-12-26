// FAC-176: a plan paid by the year, beside the monthly one. What is paid for lasts a year; its limits still count by the
// month. Everything else is as with a month: only the signed payment gives time, and there is one payment page at a time.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { askedOf, creemSubscription, type CreemEvent } from "../qa/video/creem-events";
import { FAKE_CREEM_ENV } from "../qa/video/fake-creem";
import { addMonths, planAt } from "../worker/plans";
import { paymentsWorker, unseal } from "./support/payments";

const DAY = 86_400_000;
type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
type Every = "month" | "year";
let w: Worker, A: Awaited<ReturnType<Worker["signIn"]>>, B: typeof A;
afterEach(() => {
  unseal();
  setSystemTime();
});
const signIn = async () => {
  w = await paymentsWorker();
  A = await w.signIn("a@example.test");
  B = await w.signIn("b@example.test");
};
beforeEach(signIn);
/** The clock moves on, and the account comes back with the same session, which would have ended long before. */
const travel = (ms: number) => {
  setSystemTime(new Date(ms));
  w.db.sqlite.query("UPDATE session SET expiresAt=?").run(iso(ms + DAY));
};

const iso = (ms: number) => new Date(ms).toISOString();
const paidFrom = (start: number, every: Every = "year") => ({ start, end: addMonths(start, every === "year" ? 12 : 1) });
const { CREEM_PRODUCT_PLUS: PLUS, CREEM_PRODUCT_PRO: PRO, CREEM_PRODUCT_PLUS_YEARLY: PLUS_YEARLY, CREEM_PRODUCT_PRO_YEARLY: PRO_YEARLY } = FAKE_CREEM_ENV;
const choose = async (plan = "plus", every?: Every, who = A) => {
  const res = await w.call("/api/payments/checkout", { cookie: who.cookie, body: { plan, ...(every && { every }) } });
  return { status: res.status, ...((await res.json()) as { url?: string; code?: string; error?: string }) };
};
/** Buys, with Creem knowing it and no event sent yet. */
const buy = async (plan = "plus", every: Every = "year", who = A) => {
  const url = await w.checkout(who, plan, every), sub = creemSubscription(url);
  w.paidAt(url, sub);
  return sub;
};
const created = () => w.creem.calls.filter((c) => c.method === "POST" && c.url.endsWith("/checkouts"));
/** Every order of `items`. */
const orders = <T,>(items: T[]): T[][] => (items.length < 2 ? [items] : items.flatMap((x, i) => orders(items.toSpliced(i, 1)).map((rest) => [x, ...rest])));

describe("choosing how often to pay", () => {
  test("each plan and interval is a product of its own, and Creem learns nothing more", async () => {
    const asked: string[] = [];
    for (const [plan, every] of [["plus", "month"], ["pro", "month"], ["plus", "year"], ["pro", "year"]] as const) {
      const who = await w.signIn(`${plan}-${every}@example.test`), { product_id, ...rest } = askedOf(await w.checkout(who, plan, every));
      asked.push(product_id);
      expect(Object.keys(rest).sort()).toEqual(["checkoutId", "metadata", "request_id", "success_url"]);
      expect(await w.state(who)).toEqual({ plan: "free", endsAt: null, subscription: null, checkout: { plan, every, open: true } });
    }
    expect(asked).toEqual([PLUS, PRO, PLUS_YEARLY, PRO_YEARLY]);
  });

  test("a server set up with the monthly products alone sells as before, and doesn't offer a year", async () => {
    w = await paymentsWorker({ CREEM_PRODUCT_PLUS_YEARLY: undefined, CREEM_PRODUCT_PRO_YEARLY: undefined });
    A = await w.signIn("a@example.test");
    const offered = async () => ((await (await w.call("/api/usage/summary", { cookie: A.cookie })).json()) as { payments: { every: Every[] } }).payments.every;
    expect(await offered()).toEqual(["month"]);
    expect(await choose("plus", "year")).toMatchObject({ status: 400 });
    expect(w.creem.calls).toEqual([]);
    expect(await choose("plus", "month")).toMatchObject({ status: 200 });
    // A year sold before it was taken out of the configuration: the money is not silent.
    const yearly = creemSubscription(await w.checkout(A), {}), start = Date.now();
    await w.deliver(yearly.paid(start, paidFrom(start), { productId: PLUS_YEARLY }));
    expect(w.rows("SELECT cause FROM alerts")).toEqual([{ cause: "unknown_product" }]);
  });
});

describe("one payment at a time, whatever changes", () => {
  const all = [["plus", "month"], ["plus", "year"], ["pro", "month"], ["pro", "year"]] as const;

  test("with a page open, any other plan or interval is refused, and the same one gives the same page", async () => {
    for (const [i, [plan, every]] of all.entries()) {
      const who = await w.signIn(`open${i}@example.test`), url = await w.checkout(who, plan, every);
      for (const [p, e] of all) {
        const answer = await choose(p, e, who);
        if (p === plan && e === every) expect(answer).toEqual({ status: 200, url });
        else expect(answer).toMatchObject({ status: 409, code: "checkout-open" });
      }
      const other = await choose(plan, every === "year" ? "month" : "year", who);
      expect(other.error).toContain(`for ${plan === "pro" ? "Pro" : "Plus"}, paid ${every === "year" ? "yearly" : "monthly"}`);
    }
    expect(created()).toHaveLength(4);
    // Saying nothing is a month, so it doesn't get the page of a year.
    await w.checkout(A, "plus", "year");
    expect(await choose("plus")).toMatchObject({ status: 409, code: "checkout-open" });
  });

  test("a payment not confirmed, a live subscription and paid time left refuse every plan and interval", async () => {
    const start = Date.now(), sub = await buy("plus", "year");
    const refused = async (code: string) => {
      for (const [plan, every] of all) expect(await choose(plan, every)).toMatchObject({ status: 409, code });
    };
    w.becomes(await w.checkout(B, "pro", "year"), "processing");
    for (const [plan, every] of all) expect(await choose(plan, every, B)).toMatchObject({ status: 409, code: "payment-pending" });
    await w.deliver(sub.completed(start));
    await refused("already-subscribed");
    await w.deliver(sub.paid(start, paidFrom(start)), sub.is("scheduled_cancel", start + 1, paidFrom(start)));
    await refused("already-subscribed");
    await w.deliver(sub.is("canceled", start + 2, paidFrom(start)));
    await refused("already-subscribed");
    expect(created()).toHaveLength(2);
  });

  test("a month and a year asked for at once: one page", async () => {
    const answers = await Promise.all(all.map(([plan, every]) => choose(plan, every)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409, 409]);
    expect(w.rows("SELECT * FROM payment_checkouts")).toHaveLength(1);
  });

  test("once the page of a year expired, a month can be chosen", async () => {
    w.becomes(await w.checkout(A, "plus", "year"), "expired");
    expect(await choose("plus", "month")).toMatchObject({ status: 200 });
    expect(await w.state(A)).toMatchObject({ checkout: { plan: "plus", every: "month", open: true } });
  });
});

describe("the life of a year", () => {
  test("paid, renewed late, cancelled and ended: the plan lasts what was paid for, and then it is Free", async () => {
    const start = Date.parse("2027-03-10T15:00:00.000Z");
    setSystemTime(new Date(start));
    await signIn();
    const sub = await buy("pro", "year"), first = paidFrom(start), second = paidFrom(first.end);
    await w.deliver(sub.completed(start));
    expect(await w.state(A)).toMatchObject({ plan: "free", subscription: { plan: "pro", every: "year", status: "active" }, checkout: { plan: "pro", every: "year", open: false } });
    await w.deliver(sub.paid(start, first));
    expect(await w.state(A)).toEqual({ plan: "pro", endsAt: "2028-03-10T15:00:00.000Z", subscription: { plan: "pro", every: "year", status: "active" }, checkout: null, renewal: { every: "year", at: "2028-03-10T15:00:00.000Z" } });

    // Nothing paid when the year ends: it is Free from that moment, and the renewal brings the plan back for its own year.
    const at = (ms: number) => {
      travel(ms);
      return w.state(A);
    };
    expect(await at(first.end - 1)).toMatchObject({ plan: "pro" });
    expect(await at(first.end)).toMatchObject({ plan: "free", endsAt: null, subscription: { every: "year", status: "active" } });
    expect(await choose("plus", "month")).toMatchObject({ status: 409, code: "already-subscribed" });
    await w.deliver(sub.paid(first.end + DAY, second));
    expect(await at(first.end + DAY)).toMatchObject({ plan: "pro", endsAt: "2029-03-10T15:00:00.000Z" });

    // Cancelled months before: it keeps the year, and stops at its end with no event at all.
    expect((await w.call("/api/payments/cancel", { cookie: A.cookie, body: {} })).status).toBe(200);
    expect(w.creem.calls.at(-1)).toMatchObject({ url: `https://test-api.creem.io/v1/subscriptions/${sub.id}/cancel`, body: { mode: "scheduled", onExecute: "cancel" } });
    await w.deliver(sub.is("scheduled_cancel", first.end + 2 * DAY, second), sub.is("canceled", first.end + 3 * DAY, second));
    expect(await at(second.end - 1)).toMatchObject({ plan: "pro", endsAt: iso(second.end), subscription: { status: "canceled" } });
    expect(await at(second.end)).toMatchObject({ plan: "free", endsAt: null, subscription: { status: "canceled" } });
    expect(await choose("plus", "month")).toMatchObject({ status: 200 });
  });

  test("a payment that fails at the renewal takes nothing of the year already paid", async () => {
    const start = Date.now() - 300 * DAY, sub = await buy();
    await w.deliver(sub.paid(start, paidFrom(start)), sub.is("past_due", Date.now(), paidFrom(start)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt: iso(paidFrom(start).end), subscription: { every: "year", status: "past_due" } });
  });

  test("the limits count by the month all year long, and a renewal starts nothing over", async () => {
    const start = Date.parse("2027-01-31T10:00:00.000Z");
    setSystemTime(new Date(start));
    await signIn();
    const sub = await buy(), first = paidFrom(start);
    await w.deliver(sub.paid(start, first), sub.paid(first.end, paidFrom(first.end)));
    const months = [["2027-02-15", "2027-01-31", "2027-02-28"], ["2027-03-01", "2027-02-28", "2027-03-31"], ["2028-01-30", "2027-12-31", "2028-01-31"], ["2028-02-10", "2028-01-31", "2028-02-29"]] as const;
    for (const [day, from, to] of months) {
      const now = Date.parse(`${day}T12:00:00.000Z`);
      expect([day, planAt(w.planRow(A.userId), now)]).toEqual([day, { id: "plus", period: { start: Date.parse(`${from}T10:00:00.000Z`), end: Date.parse(`${to}T10:00:00.000Z`) } }]);
      // What the user sees: Plus's own monthly amounts, not twelve times them.
      travel(now);
      const { plan } = (await (await w.call("/api/usage/summary", { cookie: A.cookie })).json()) as { plan: { resetsAt: string; limits: { meter: string; max: number }[] } };
      expect([plan.resetsAt, plan.limits.find((l) => l.meter === "links")!.max]).toEqual([`${to}T10:00:00.000Z`, 1000]);
    }
  });

  for (const [bought, ends] of [["2028-02-29", "2029-02-28"], ["2027-02-28", "2028-02-28"], ["2027-12-31", "2028-12-31"], ["2027-06-15", "2028-06-15"]] as const)
    test(`bought on ${bought}, it ends on ${ends}, to the millisecond`, async () => {
      const start = Date.parse(`${bought}T23:59:59.999Z`), row = { plan: "plus", started_at: start, ends_at: paidFrom(start).end };
      expect(iso(row.ends_at)).toBe(`${ends}T23:59:59.999Z`);
      expect([planAt(row, row.ends_at - 1).id, planAt(row, row.ends_at).id]).toEqual(["plus", "free"]);
      setSystemTime(new Date(start));
      await signIn();
      await w.deliver((await buy()).paid(start, paidFrom(start)));
      expect(w.planRow(A.userId)).toEqual(row);
      expect(w.rows("SELECT * FROM alerts")).toEqual([]);
    });
});

describe("repeated, late and out of order", () => {
  const start = Date.now() - 400 * DAY;
  // Each in the order it happened, with what it ends in.
  const lives: Record<string, { events: (s: ReturnType<typeof creemSubscription>) => CreemEvent[]; plan: string; every: Every; status: string; end: number }> = {
    "a year renewed, then a cancellation asked for": {
      events: (s) => [s.completed(start), s.paid(start, paidFrom(start)), s.is("past_due", start + 366 * DAY, paidFrom(paidFrom(start).end)), s.paid(start + 367 * DAY, paidFrom(paidFrom(start).end)), s.is("scheduled_cancel", start + 380 * DAY, paidFrom(paidFrom(start).end))],
      plan: "plus", every: "year", status: "scheduled_cancel", end: paidFrom(paidFrom(start).end).end,
    },
    "Creem moves it from a year to a month: the year paid stays whole": {
      events: (s) => [s.completed(start), s.paid(start, paidFrom(start)), s.is("update", start + 10 * DAY, paidFrom(start), { productId: PLUS }), s.paid(paidFrom(start).end, paidFrom(paidFrom(start).end, "month"), { productId: PLUS })],
      plan: "plus", every: "month", status: "active", end: paidFrom(paidFrom(start).end, "month").end,
    },
    "news of the same date about the plan and the interval": {
      events: (s) => [s.paid(start, paidFrom(start)), s.is("update", start, paidFrom(start), { productId: PLUS }), s.is("update", start, paidFrom(start), { productId: PRO }), s.is("update", start, paidFrom(start), { productId: PRO_YEARLY })],
      plan: "pro", every: "year", status: "active", end: paidFrom(start).end,
    },
    "an upgrade to a year of Pro whose charge failed": {
      events: (s) => [s.completed(start), s.paid(start, paidFrom(start)), s.is("past_due", start + DAY, paidFrom(start), { productId: PRO }), s.refund(start + 2 * DAY)],
      plan: "plus", every: "year", status: "past_due", end: paidFrom(start).end,
    },
  };
  for (const [name, { events, plan, every, status, end }] of Object.entries(lives))
    test(`every order ends the same, each event sent twice: ${name}`, async () => {
      const url = await w.checkout(A, "plus", "year"), count = events(creemSubscription(url)).length;
      for (const order of orders([...Array(count).keys()])) {
        const all = events(creemSubscription(url));
        for (const table of ["user_plans", "payment_subscriptions", "payment_events"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
        await w.deliver(...order.flatMap((i) => [all[i]!, all[i]!]));
        expect([order, w.planRow(A.userId)]).toEqual([order, { plan, started_at: start, ends_at: end }]);
        expect([order, w.rows("SELECT plan,every,status FROM payment_subscriptions"), w.rows("SELECT id FROM payment_events").length]).toEqual([order, [{ plan, every, status }], count]);
      }
    }, 60_000);

  test("the first year's payment, sent again by hand after the renewal, changes nothing and is never silent", async () => {
    const sub = await buy(), first = sub.paid(start, paidFrom(start)), next = paidFrom(paidFrom(start).end);
    await w.deliver(first, sub.paid(next.start, next));
    const before = [w.planRow(A.userId), await w.state(A)];
    await w.deliver({ ...first, id: "evt_again", created_at: Date.now() });
    expect([w.planRow(A.userId), await w.state(A)]).toEqual(before);
    expect(w.rows("SELECT cause FROM alerts")).toEqual([{ cause: "no_new_time" }]);
  });

  test("moved to a month inside a year already paid: it is charged for time it had, so an operator hears of it in either order, and the page says when it charges next", async () => {
    const now = Date.now(), month = paidFrom(now + 10 * DAY, "month");
    for (const [i, who] of [A, B].entries()) {
      const sub = await buy("plus", "year", who), events = [sub.paid(now, paidFrom(now)), sub.paid(month.start, month, { productId: PLUS })];
      await w.deliver(...(i ? events.reverse() : events));
      expect(await w.state(who)).toMatchObject({ plan: "plus", endsAt: iso(paidFrom(now).end), renewsAt: iso(month.end), subscription: { every: "month" } });
      expect(w.rows("SELECT cause,count FROM alerts")).toEqual([{ cause: "no_new_time", count: i + 1 }]);
      // That month over and the next payment not heard of, no date is made up. Once cancelled, there is none to give.
      travel(month.end + 1);
      expect(await w.state(who)).toMatchObject({ plan: "plus", renewsAt: null });
      setSystemTime();
      await w.deliver(sub.is("scheduled_cancel", month.start + 1, month, { productId: PLUS }));
      expect(await w.state(who)).not.toHaveProperty("renewsAt");
    }
  });

  test("two subscriptions of one account paid for the same year are an alert; the same year of two accounts is not", async () => {
    const now = Date.now(), first = await w.checkout(A, "plus", "year"), one = creemSubscription(first);
    // It takes Creem being wrong about the first page.
    w.becomes(first, "expired");
    const two = creemSubscription(await w.checkout(A, "plus", "year")), theirs = await buy("plus", "year", B);
    await w.deliver(one.paid(now, paidFrom(now)), theirs.paid(now, paidFrom(now)));
    expect(w.rows("SELECT * FROM alerts")).toEqual([]);
    expect(await w.state(A)).not.toHaveProperty("renewsAt");
    await w.deliver(two.completed(now + 1), one.is("canceled", now + 2, paidFrom(now)));
    // The live one has paid for nothing yet, so the end of the other's year is not when it charges.
    expect(await w.state(A)).toMatchObject({ endsAt: iso(paidFrom(now).end), renewsAt: null, subscription: { status: "active" } });
    await w.deliver(two.paid(now, paidFrom(now)));
    expect(w.rows("SELECT cause,count FROM alerts")).toEqual([{ cause: "no_new_time", count: 1 }]);
  });

  test("a payment that comes late, between two others or before them, is no such thing", async () => {
    const sub = await buy(), one = paidFrom(start), two = paidFrom(one.end), three = paidFrom(two.end);
    await w.deliver(sub.paid(three.start, three), sub.paid(one.start, one), sub.paid(two.start, two));
    expect(w.planRow(A.userId)).toMatchObject({ started_at: start, ends_at: three.end });
    expect(w.rows("SELECT * FROM alerts")).toEqual([]);
  });

  test("a product set up as yearly that Creem charges every month, or the other way round, gives nothing and says so", async () => {
    const [year, month] = [await buy("plus", "year"), await buy("plus", "month", B)], now = Date.now();
    await w.deliver(year.paid(now, paidFrom(now), { product: { billing_period: "every-month" } }), month.paid(now, paidFrom(now), { product: { billing_period: "every-year" } }));
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
    expect(w.rows("SELECT cause,count FROM alerts")).toEqual([{ cause: "unknown_product", count: 2 }]);
  });
});

test("two accounts, one by the month and one by the year: neither changes the other's", async () => {
  const now = Date.now(), [a, b] = [await buy("plus", "year"), await buy("plus", "month", B)];
  await w.deliver(b.paid(now, paidFrom(now, "month")), a.paid(now, paidFrom(now)));
  const theirs = await w.state(B);
  expect(theirs).toMatchObject({ endsAt: iso(paidFrom(now, "month").end), subscription: { every: "month" } });
  expect(await w.state(A)).toMatchObject({ endsAt: iso(paidFrom(now).end), subscription: { every: "year" } });
  await w.deliver(a.is("canceled", now + 1, paidFrom(now)));
  expect(await w.state(B)).toEqual(theirs);
  expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { every: "year", status: "canceled" } });
});

test("what an account had before the interval was kept is monthly", async () => {
  // As the Worker before 0045 writes it.
  w.db.sqlite.query("INSERT INTO payment_subscriptions(id,user_id,plan,plan_at,status,status_at) VALUES('sub_old',?,'plus',1,'active',1)").run(A.userId);
  w.db.sqlite.query("INSERT INTO payment_checkouts(user_id,checkout_id,url,plan,status,status_at) VALUES(?,'ch_old','https://x','pro','pending',1)").run(B.userId);
  expect(await w.state(A)).toMatchObject({ subscription: { every: "month" } });
  expect(await w.state(B)).toMatchObject({ checkout: { plan: "pro", every: "month", open: true } });
});

test("while Creem has named no plan in good standing, no interval is claimed for it either", async () => {
  const sub = await buy();
  await w.deliver(sub.is("past_due", Date.now(), paidFrom(Date.now())));
  expect((await w.state(A)).subscription).toEqual({ plan: null, every: null, status: "past_due" } as never);
});
