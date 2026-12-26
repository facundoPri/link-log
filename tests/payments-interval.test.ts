// FAC-176: moving a live plan from the month to the year, or back, when the period already paid ends. Against the
// simulated Creem (qa/video/creem-simulator.ts), which keeps the change and carries it out at the renewal. Asking for it
// charges nothing and gives nothing: the time still comes only from a signed payment.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type { CreemEvent } from "../qa/video/creem-events";
import { askedOf, creemSubscription } from "../qa/video/creem-events";
import { creemSimulator, SIMULATOR_PATH, simulatedCheckout } from "../qa/video/creem-simulator";
import { FAKE_CREEM_ENV, fakeCreem } from "../qa/video/fake-creem";
import type { PayEvery } from "../src/types";
import { addMonths } from "../worker/plans";
import { orders, paymentsWorker, unseal } from "./support/payments";

const ORIGIN = "http://localhost:3000", DAY = 86_400_000, START = Date.parse("2027-01-31T10:00:00.000Z");
const { CREEM_PRODUCT_PLUS: PLUS, CREEM_PRODUCT_PLUS_YEARLY: PLUS_YEARLY, CREEM_PRODUCT_PRO_YEARLY: PRO_YEARLY } = FAKE_CREEM_ENV;
const other = (every: PayEvery): PayEvery => (every === "year" ? "month" : "year");
const iso = (ms: number) => new Date(ms).toISOString();
const after = (start: number, every: PayEvery) => addMonths(start, every === "year" ? 12 : 1);
type Who = { cookie: string; userId: string };
let w: Awaited<ReturnType<typeof paymentsWorker>>, A: Who, B: Who, simulator: ReturnType<typeof creemSimulator>;
let stored: string | null;
/** The last event the simulator holds back. */
const held = () => (JSON.parse(stored!) as { held: CreemEvent[] }).held.at(-1)!;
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
const buy = async (every: PayEvery, plan = "plus", who = A) => {
  const url = await w.checkout(who, plan, every);
  await post(simulatedCheckout(url, ORIGIN), { action: "pay" });
  return askedOf(url).checkoutId.replace("ch_", "sub_");
};
const state = (who = A) => w.state(who);
const ask = async (every: unknown, { who = A, at, ...more }: { who?: Who; at?: unknown } & Record<string, unknown> = {}) => {
  const res = await w.call("/api/payments/interval", { cookie: who.cookie, body: { every, at: at === undefined ? (await state(who)).renewal?.at : at, ...more } });
  return { status: res.status, ...((await res.json()) as { requested?: boolean; code?: string; error?: string }) };
};
const cancel = async (who = A) => (await w.call("/api/payments/cancel", { cookie: who.cookie, body: {} })).status;
const periods = () => w.rows("SELECT starts_at,ends_at FROM payment_periods ORDER BY starts_at") as { starts_at: number; ends_at: number }[];
const checkouts = () => w.creem.calls.filter((c) => c.url.endsWith("/checkouts"));
const changes = () => w.creem.calls.filter((c) => c.url.endsWith("/next-product"));
const usage = async (who = A) => (await (await w.call("/api/usage/summary", { cookie: who.cookie })).json()) as { plan: { resetsAt: string; limits: { meter: string; used: number; max: number }[] }; payments: unknown };

for (const now of ["month", "year"] as const) {
  const next = other(now), end = after(START, now);
  describe(`from the ${now} to the ${next}`, () => {
    test("choosing it charges nothing, gives nothing and changes nothing until what was paid ends; the renewal does the rest", async () => {
      const id = await buy(now), row = w.planRow(A.userId);
      expect(await state()).toMatchObject({ subscription: { every: now }, renewal: { every: now, at: iso(end) } });
      travel(START + 3 * DAY);
      expect(await ask(next)).toEqual({ status: 200, requested: true });

      const scheduled = { plan: "plus", endsAt: iso(end), subscription: { plan: "plus", every: now, status: "active" }, checkout: null, renewal: { every: next, at: iso(end) } };
      expect(await state()).toEqual(scheduled);
      expect([w.planRow(A.userId), periods(), checkouts().length]).toEqual([row, [{ starts_at: START, ends_at: end }], 1]);
      expect(sent.map((e) => e.eventType)).toEqual(["checkout.completed", "subscription.paid", "subscription.update"]);

      travel(end - 1);
      expect(await state()).toEqual(scheduled);
      travel(end);
      expect(await state()).toMatchObject({ plan: "free", endsAt: null, renewal: { every: next, at: null } });
      await control("renew", id);
      // One subscription, paid for without a gap or an overlap, and no page to pay on was opened.
      expect(await state()).toEqual({ plan: "plus", endsAt: iso(after(end, next)), subscription: { plan: "plus", every: next, status: "active" }, checkout: null, renewal: { every: next, at: iso(after(end, next)) } });
      expect(periods()).toEqual([{ starts_at: START, ends_at: end }, { starts_at: end, ends_at: after(end, next) }]);
      expect([w.rows("SELECT id FROM payment_subscriptions"), checkouts().length, w.rows("SELECT * FROM alerts")]).toEqual([[{ id }], 1, []]);

      // It goes on that way: the change was for good, not for one period.
      travel(after(end, next));
      await control("renew", id);
      expect((await state()).endsAt).toBe(iso(after(after(end, next), next)));
    });

    test("withdrawn before the end, it renews as it was", async () => {
      const id = await buy(now), before = await state();
      await ask(next);
      travel(end - 1);
      expect(await ask(now)).toEqual({ status: 200, requested: true });
      expect(await state()).toEqual(before);
      travel(end);
      await control("renew", id);
      expect(await state()).toMatchObject({ endsAt: iso(after(end, now)), subscription: { every: now }, renewal: { every: now } });
    });

    test("once what was paid ended it is too late to choose it or to withdraw it", async () => {
      await buy(now);
      await ask(next);
      travel(end);
      for (const every of [now, next]) for (const at of [undefined, iso(end)]) expect(await ask(every, { at: at ?? null })).toMatchObject({ status: at ? 409 : 400 });
      expect(changes()).toHaveLength(1);
      expect(await state()).toMatchObject({ renewal: { every: next, at: null } });
    });

    for (const pending of [false, true])
      test(`cancelling ${pending ? "with the change pending" : "with nothing pending"} keeps what was paid, gives nothing back and leaves nothing to renew`, async () => {
        const id = await buy(now), row = w.planRow(A.userId);
        if (pending) await ask(next);
        expect(await cancel()).toBe(200);
        expect(w.creem.calls.at(-1)).toMatchObject({ url: `https://test-api.creem.io/v1/subscriptions/${id}/cancel`, body: { mode: "scheduled", onExecute: "cancel" } });
        const cancelled = { plan: "plus", endsAt: iso(end), subscription: { plan: "plus", every: now, status: "scheduled_cancel" }, checkout: null };
        expect(await state()).toEqual(cancelled);
        // Neither can be asked for any more, from a tab that still shows it.
        for (const every of [now, next]) expect(await ask(every, { at: iso(end) })).toMatchObject({ status: 409, code: "interval-refused" });
        travel(end - 1);
        expect(await state()).toEqual(cancelled);
        expect(w.planRow(A.userId)).toEqual(row);
        travel(end);
        // The simulator has nothing to renew either.
        await control("renew", id);
        await control("fail", id);
        expect(await state()).toMatchObject({ plan: "free", subscription: { status: "scheduled_cancel" } });
        await control("end", id);
        await control("renew", id);
        expect(await state()).toMatchObject({ plan: "free", subscription: { status: "canceled" } });
        expect([periods(), w.rows("SELECT type FROM payment_events WHERE type LIKE 'refund%'")]).toEqual([[{ starts_at: START, ends_at: end }], []]);
        expect((await w.checkout(A, "plus", next)).length).toBeGreaterThan(0);
      });

    test("the payment of the renewal late: Free meanwhile, no new purchase, and then the time it paid for and no more", async () => {
      const id = await buy(now), before = w.planRow(A.userId)!;
      await ask(next);
      travel(end);
      await control("hold");
      await control("renew", id);
      travel(end + 2 * DAY);
      expect(await state()).toMatchObject({ plan: "free", subscription: { every: now, status: "active" }, renewal: { every: next, at: null } });
      await expect(w.checkout(A, "plus", next)).rejects.toThrow("already-subscribed");
      await control("next");
      expect(w.planRow(A.userId)).toEqual({ ...before, ends_at: after(end, next) });
      // Delivered again, as it was or sent by hand.
      const paid = sent.at(-1)!;
      await w.deliver(paid, { ...paid, id: "evt_by_hand", created_at: Date.now() });
      expect(w.planRow(A.userId)).toEqual({ ...before, ends_at: after(end, next) });
      expect(periods()).toHaveLength(2);
    });

    test("a payment that fails at the renewal gives nothing, and charges as chosen when it goes through", async () => {
      const id = await buy(now);
      await ask(next);
      travel(end);
      await control("fail", id);
      expect(await state()).toMatchObject({ plan: "free", subscription: { every: now, status: "past_due" }, renewal: { every: next, at: null } });
      travel(end + DAY);
      await control("renew", id);
      expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(after(end, next)), subscription: { every: next, status: "active" } });
    });

    test("a payment that failed before the end: the change can still be withdrawn, and the failure stays said", async () => {
      const id = await buy(now);
      await ask(next);
      await control("fail", id);
      expect(await ask(now)).toMatchObject({ status: 200 });
      expect(await state()).toMatchObject({ subscription: { every: now, status: "past_due" }, renewal: { every: now, at: iso(end) } });
      travel(end);
      await control("renew", id);
      expect(await state()).toMatchObject({ subscription: { every: now, status: "active" } });
    });

    test("every order of its events, each sent twice, ends the same", async () => {
      const id = await buy(now);
      await ask(next);
      await ask(now);
      await ask(next);
      travel(end);
      await control("renew", id);
      const [final, plan] = [await state(), w.planRow(A.userId)], events = sent.filter((e) => e.eventType !== "checkout.completed");
      expect([final.subscription!.every, events.length]).toEqual([next, 5]);
      for (const order of orders(events)) {
        for (const table of ["user_plans", "payment_subscriptions", "payment_events"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
        await w.deliver(...order.flatMap((e) => [e, e]));
        expect([order.map((e) => e.created_at), await state(), w.planRow(A.userId)]).toEqual([order.map((e) => e.created_at), final, plan]);
      }
    }, 60_000);
  });
}

describe("the limits", () => {
  test("count by the month before, during and after the change, and nothing used is given back", async () => {
    const id = await buy("month");
    for (const n of [1, 2]) expect((await w.call("/api/links", { cookie: A.cookie, body: { url: `https://example.com/${n}` } })).status).toBeLessThan(300);
    const links = async () => {
      const { plan } = await usage(), { used, max } = plan.limits.find((l) => l.meter === "links")!;
      return [used, max, plan.resetsAt];
    };
    const before = await links();
    expect(before).toEqual([2, 1000, "2027-02-28T10:00:00.000Z"]);
    await ask("year");
    expect(await links()).toEqual(before);
    await ask("month");
    await ask("year");
    expect(await links()).toEqual(before);
    travel(after(START, "month"));
    await control("renew", id);
    // The year goes on from the same day of the month.
    expect([w.planRow(A.userId)!.started_at, await links()]).toEqual([START, [0, 1000, "2027-03-31T10:00:00.000Z"]]);
  });
});

describe("repeated requests and other tabs", () => {
  test("a double click, or two tabs at once, is one change", async () => {
    const id = await buy("month"), answers = await Promise.all([ask("year"), ask("year"), ask("year")]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(await state()).toMatchObject({ renewal: { every: "year" } });
    travel(after(START, "month"));
    await control("renew", id);
    expect(periods()).toHaveLength(2);
  });

  test("one tab chooses while another withdraws: both show what the provider will do", async () => {
    const id = await buy("month");
    await Promise.all([ask("year"), ask("month"), ask("year"), ask("month")]);
    const { every } = (await state()).renewal!;
    travel(after(START, "month"));
    await control("renew", id);
    expect((await state()).subscription!.every).toBe(every);
  });

  test("a tab left open since before the renewal can't change the next one", async () => {
    const id = await buy("month"), { at } = (await state()).renewal!;
    await ask("year");
    travel(Date.parse(at!));
    await control("renew", id);
    const renewed = await state();
    // It says "keep monthly", about a month that is over.
    expect(await ask("month", { at })).toMatchObject({ status: 409, code: "interval-refused" });
    expect(await state()).toEqual(renewed);
  });

  test("the provider refuses: what was asked for before, and isn't confirmed, is still said", async () => {
    await buy("month");
    await control("hold");
    await ask("year");
    const before = await state();
    expect(before.renewal).toMatchObject({ every: "month", asked: "year" });
    w.creem.answer = () => new Response("another period", { status: 409 });
    expect(await ask("month")).toMatchObject({ status: 409, code: "interval-refused" });
    expect(await state()).toEqual(before);
  });

  test("two requests that overlap: the news of the first doesn't confirm the second", async () => {
    await buy("month");
    const at = (await state()).renewal!.at;
    let first = () => {}, second: Promise<unknown> | undefined;
    // The year is asked for first and takes longer to get there; the month is asked for meanwhile, and its event is lost.
    w.creem.answer = async (request) => {
      if (second) return simulated(request);
      const turn = new Promise<void>((go) => (first = go));
      setSystemTime(new Date(START + 100));
      let done: Response;
      second = (async () => {
        w.creem.answer = async (later) => {
          setSystemTime(new Date(START + 200));
          done = await simulated(request);
          await control("hold");
          setSystemTime(new Date(START + 300));
          return simulated(later);
        };
        expect(await ask("month", { at })).toMatchObject({ status: 200 });
        first();
      })();
      await turn;
      return done!;
    };
    expect(await ask("year", { at })).toMatchObject({ status: 200 });
    await second;
    expect((await state()).renewal).toEqual({ every: "year", asked: "month", at });
    await control("next");
    expect((await state()).renewal).toEqual({ every: "month", at });
  });

  test("a refusal doesn't erase what another tab asked for meanwhile", async () => {
    await buy("month");
    const at = (await state()).renewal!.at;
    w.creem.answer = async () => {
      w.creem.answer = simulated;
      await control("hold");
      expect(await ask("year", { at })).toMatchObject({ status: 200 });
      return new Response("refused", { status: 409 });
    };
    setSystemTime(new Date(START + 100));
    expect(await ask("month", { at })).toMatchObject({ status: 409 });
    expect((await state()).renewal).toEqual({ every: "month", asked: "year", at });
  });

  test("the provider keeps the change only for the period under way", async () => {
    const id = await buy("month"), end = after(START, "month");
    expect(await simulator.renewAs(id, PLUS_YEARLY, end + 1)).toBeNull();
    travel(end);
    expect(await simulator.renewAs(id, PLUS_YEARLY, end)).toBeNull();
    expect(sent.map((e) => e.eventType)).toEqual(["checkout.completed", "subscription.paid"]);
  });

  test("nothing is charged for the next period while the paid one runs", async () => {
    const id = await buy("month");
    await ask("year");
    const before = await state();
    travel(after(START, "month") - 1);
    await control("renew", id);
    expect([await state(), periods().length]).toEqual([before, 1]);
  });

  test("asked for in one tab and not confirmed, another tab knows, and can take it back", async () => {
    const id = await buy("month");
    await control("hold");
    await ask("year");
    expect((await state()).renewal).toEqual({ every: "month", asked: "year", at: iso(after(START, "month")) });
    expect(await ask("month")).toMatchObject({ status: 200 });
    expect((await state()).renewal).toMatchObject({ every: "month", asked: "month" });
    // The two events, in order: each says how it is by then, and the last one settles it.
    await control("next");
    await control("next");
    expect((await state()).renewal).toEqual({ every: "month", at: iso(after(START, "month")) });
    travel(after(START, "month"));
    await control("renew", id);
    expect((await state()).subscription!.every).toBe("month");
  });

  test("two changes of the same date: the same one stays, whichever arrives first", async () => {
    const url = await w.checkout(A), sub = creemSubscription(url), period = { start: START, end: after(START, "month") };
    const [change, none] = [sub.is("update", START + 1, period, { next: PLUS_YEARLY }), sub.is("update", START + 1, period)];
    for (const events of [[change, none], [none, change]]) {
      for (const table of ["user_plans", "payment_subscriptions", "payment_events"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
      await w.deliver(sub.paid(START, period), ...events);
      expect((await state()).renewal!.every).toBe("year");
    }
  });

  test("cancelled in one tab and changed in another at once: it never renews", async () => {
    for (const first of [ask, cancel] as (() => Promise<unknown>)[]) {
      await start();
      const id = await buy("month"), at = iso(after(START, "month"));
      const both = [() => ask("year", { at }), () => cancel()];
      await Promise.all((first === ask ? both : both.reverse()).map((go) => go()));
      expect(await state()).toMatchObject({ plan: "plus", subscription: { status: "scheduled_cancel" } });
      expect(await state()).not.toHaveProperty("renewal");
      travel(Date.parse(at));
      await control("renew", id);
      expect(periods()).toHaveLength(1);
      travel(START);
    }
  });
});

describe("the provider doesn't answer as it should", () => {
  test("a change that failed says so, changes nothing and can be asked for again", async () => {
    await buy("month");
    const before = await state(), log = spyOn(console, "error").mockImplementation(() => {});
    for (const answer of [() => new Response("no", { status: 500 }), () => { throw new Error("reset"); }]) {
      w.creem.answer = answer;
      expect(await ask("year")).toEqual({ status: 502, code: "payments-unavailable", error: "The change wasn't confirmed. Try again." });
    }
    // No id of the provider's is written down.
    expect(log.mock.calls.map(String).join()).toMatch(/payment_interval_failed/);
    expect(log.mock.calls.map(String).join()).not.toMatch(/sub_|prod_/);
    log.mockRestore();
    // Nobody knows whether it was made, so it isn't said to be: only that it was asked for.
    expect(await state()).toEqual({ ...before, renewal: { ...before.renewal!, asked: "year" } });
    w.creem.answer = simulated;
    expect(await ask("year")).toMatchObject({ status: 200 });
    expect((await state()).renewal).toEqual({ every: "year", at: before.renewal!.at });
  });

  test("it made the change and the answer was lost: the event says what will happen, and asking again is the same", async () => {
    await buy("month");
    const log = spyOn(console, "error").mockImplementation(() => {});
    w.creem.answer = async (request) => (await simulated(request), new Response("late", { status: 504 }));
    expect(await ask("year")).toMatchObject({ status: 502 });
    log.mockRestore();
    expect(await state()).toMatchObject({ renewal: { every: "year" } });
    w.creem.answer = simulated;
    expect(await ask("year")).toMatchObject({ status: 200 });
    expect(await state()).toMatchObject({ renewal: { every: "year" } });
  });

  test("confirmed late: until the event comes, the page is told what was known and what was asked for", async () => {
    await buy("year");
    const before = await state();
    await control("hold");
    expect(await ask("month")).toMatchObject({ status: 200 });
    expect(await state()).toEqual({ ...before, renewal: { ...before.renewal!, asked: "month" } });
    await control("next");
    expect((await state()).renewal).toEqual({ every: "month", at: before.renewal!.at });
  });

  test("the change made, and both its answer and its event lost: it still says that it isn't confirmed, and the renewal's payment settles it", async () => {
    const id = await buy("month"), end = after(START, "month"), log = spyOn(console, "error").mockImplementation(() => {});
    await control("hold");
    w.creem.answer = async (request) => (await simulated(request), new Response("late", { status: 504 }));
    expect(await ask("year")).toMatchObject({ status: 502 });
    log.mockRestore();
    expect((await state()).renewal).toEqual({ every: "month", asked: "year", at: iso(end) });
    travel(end);
    expect(await state()).toMatchObject({ plan: "free", renewal: { every: "month", asked: "year", at: null } });
    await control("renew", id);
    // Its own event never came.
    await w.deliver(held());
    expect(await state()).toMatchObject({ plan: "plus", subscription: { every: "year" }, renewal: { every: "year", at: iso(after(end, "year")) } });
    expect((await state()).renewal).not.toHaveProperty("asked");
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
    expect([await state(B), changes().map((c) => c.url.split("/").at(-2))]).toEqual([theirs, [id]]);
    expect((await w.call("/api/payments/interval", { body: { every: "year", at } })).status).toBe(401);
    expect((await w.call("/api/payments/interval", { cookie: A.cookie, body: { every: "year", at }, origin: "https://evil.example" })).status).toBe(403);
  });

  test("it takes an interval on offer and the end of the period the page shows, and nothing else", async () => {
    await buy("month");
    const at = (await state()).renewal!.at;
    for (const body of [{}, { every: "year" }, { at }, { every: "week", at }, { every: "year", at: "soon" }, { every: "year", at, plan: "pro" }, { every: "year", at: Date.parse(at!) }])
      expect([body, (await w.call("/api/payments/interval", { cookie: A.cookie, body })).status]).toEqual([body, 400]);
    expect(changes()).toEqual([]);
  });

  test("a change of plan is never taken for one of interval", async () => {
    const url = await w.checkout(A), sub = creemSubscription(url), period = { start: START, end: after(START, "month") };
    await w.deliver(sub.paid(START, period), sub.is("update", START + 1, period, { next: PRO_YEARLY }));
    expect(await state()).toMatchObject({ renewal: { every: "month" } });
    await w.deliver(sub.is("update", START + 2, period, { next: PLUS_YEARLY }), sub.is("update", START + 3, period, { next: PLUS }));
    expect(await state()).toMatchObject({ renewal: { every: "month" } });
  });

  test("the account deleted with a change pending: it is cancelled at once and nothing renews", async () => {
    const id = await buy("month");
    await ask("year");
    expect((await w.call("/api/account", { method: "DELETE", cookie: A.cookie, body: { email: "a@example.test" } })).status).toBe(200);
    travel(after(START, "month"));
    await control("renew", id);
    expect(sent.at(-1)!.eventType).toBe("subscription.canceled");
    expect(sent.at(-1)!.object).not.toHaveProperty("simulated_next_product");
  });
});

describe("only with the simulator", () => {
  test("with a key and products of Creem's test mode there is no such thing: no offer, no route and no call", async () => {
    await start({ CREEM_SIMULATOR: undefined, CREEM_API_KEY: "creem_test_somebody_elses" });
    w.creem.answer = (request) => fakeCreem(new Request(request, { headers: { "x-api-key": FAKE_CREEM_ENV.CREEM_API_KEY } }), simulator.checkouts, simulator);
    await buy("month");
    const now = await state(), calls = w.creem.calls.length;
    expect(now).toMatchObject({ plan: "plus" });
    expect(now).not.toHaveProperty("renewal");
    expect(await ask("year", { at: now.endsAt })).toMatchObject({ status: 404 });
    // Creem's documentation has no such field. If one like it came, it would mean nothing.
    const sub = creemSubscription(await w.checkout(B)), period = { start: START, end: after(START, "month") };
    await w.deliver(sub.paid(START, period), sub.is("update", START + 1, period, { next: PLUS_YEARLY }));
    expect(w.rows("SELECT next_every FROM payment_subscriptions")).toEqual([{ next_every: null }, { next_every: null }]);
    expect(changes()).toEqual([]);
    expect(w.creem.calls.length).toBe(calls + 1);
  });

  test("the call goes to a name that can't exist, with no key", async () => {
    await buy("month");
    const headers: (string | null)[] = [];
    w.creem.answer = (request) => (headers.push(request.headers.get("x-api-key")), simulated(request));
    await ask("year");
    expect([new URL(changes()[0]!.url).hostname, headers]).toEqual(["creem-simulator.invalid", [null]]);
    expect(w.creem.inits.at(-1)).toEqual({ redirect: "manual", limited: true });
  });

  test("without the yearly products there is nothing to change to", async () => {
    await start({ CREEM_PRODUCT_PLUS_YEARLY: undefined, CREEM_PRODUCT_PRO_YEARLY: undefined });
    await buy("month");
    expect(await state()).not.toHaveProperty("renewal");
    expect(await ask("year", { at: iso(after(START, "month")) })).toMatchObject({ status: 400 });
  });
});
