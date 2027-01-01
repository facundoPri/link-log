// FAC-176, part 2: payments against a fake Creem, from the checkout to the signed webhook and the plan it gives
// (ADR 0016). No test here can reach a network: tests/support/payments.ts refuses every host but the fake's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { creemSignature, creemSubscription, returnUrl, askedOf, type CreemEvent } from "../qa/video/creem-events";
import { FAKE_CREEM_ENV } from "../qa/video/fake-creem";
import { creemConfig } from "../worker/creem";
import { deleteRows } from "../worker/delete-account";
import { applyEvent, finishCancellations, readEvent } from "../worker/payments";
import { testSession } from "./support/auth.test-instance";
import { makeEnv, client, runCron } from "./support/env";
import { orders, paymentsWorker, unseal } from "./support/payments";

const DAY = 86_400_000;
/** A monthly period that starts `days` from now. */
const now = Math.floor(Date.now() / 1000) * 1000;
const month = (from: number) => ({ start: now + from * DAY, end: now + (from + 30) * DAY });
const at = (days: number) => now + days * DAY;

type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
type Asked = ReturnType<typeof askedOf>;
type Sub = ReturnType<typeof creemSubscription>;
let w: Worker, A: Awaited<ReturnType<Worker["signIn"]>>, B: typeof A;
afterEach(unseal);
beforeEach(async () => {
  w = await paymentsWorker();
  A = await w.signIn("a@example.test");
  B = await w.signIn("b@example.test");
});
/** What the two reads every page makes say about payments. */
async function shown(call: Worker["call"], cookie: string) {
  const read = async (path: string) => (await (await call(path, { cookie })).json()) as Record<string, unknown>;
  return { usage: (await read("/api/usage/summary")).payments, settings: (await read("/api/settings")).payments };
}
const subscribe = async (who: typeof A, plan = "plus", options = {}) => {
  const url = await w.checkout(who, plan), sub = creemSubscription(url, options);
  w.paidAt(url, sub);
  return sub;
};
/** Two pages of one account that can both be paid, which takes Creem being wrong about the first one. */
const twoPages = async (who: typeof A) => {
  const plus = await w.checkout(who);
  w.becomes(plus, "expired");
  return [plus, await w.checkout(who, "pro")] as const;
};

describe("off", () => {
  const paths = [["GET", "/api/payments/subscription"], ["POST", "/api/payments/checkout"], ["POST", "/api/payments/check"], ["POST", "/api/payments/cancel"], ["POST", "/api/payments/interval"], ["POST", "/api/payments/events"]] as const;
  const off: Record<string, Record<string, string | undefined>> = {
    "with no configuration": Object.fromEntries(Object.keys(FAKE_CREEM_ENV).map((k) => [k, undefined])),
    // Without CREEM_SIMULATOR only what the simulator adds is off: tests/payments-interval.test.ts.
    ...Object.fromEntries(Object.keys(FAKE_CREEM_ENV).filter((k) => k !== "CREEM_SIMULATOR").map((k) => [`without ${k}`, { [k]: undefined }])),
    "with a live key": { CREEM_API_KEY: "creem_live_or_any_other_prefix" },
    "with one product for both plans": { CREEM_PRODUCT_PRO: FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS },
    "with one product for a month and for a year": { CREEM_PRODUCT_PRO_YEARLY: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO },
    // The simulator without a price for everything it sells: nobody may be asked to agree to an amount that isn't shown.
    ...Object.fromEntries(["", "{", "null", "5", "[500,500,500,500]", ...[undefined, 0, -500, 4.5, "500"].map((price) => JSON.stringify({ ...JSON.parse(FAKE_CREEM_ENV.CREEM_SIMULATOR_PRICES), [FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS_YEARLY]: price }))].map((prices) => [`with the prices ${prices}`, { CREEM_SIMULATOR_PRICES: prices }])),
  };
  for (const [name, overrides] of Object.entries(off))
    test(`${name}, every route answers 404 and nothing calls out`, async () => {
      const s = await paymentsWorker(overrides), who = await s.signIn("a@example.test");
      for (const [method, path] of paths) {
        const res = await s.call(path, { method, cookie: who.cookie, ...(method === "POST" ? { body: { plan: "plus" } } : {}) });
        expect([path, res.status]).toEqual([path, 404]);
      }
      expect(await shown(s.call, who.cookie)).toEqual({ usage: undefined, settings: undefined });
      expect(s.creem.calls).toEqual([]);
    });

  for (const APP_ENV of ["preview", "production"])
    test(`a deployed Worker (${APP_ENV}) shows and does nothing about payments, even with the whole test configuration`, async () => {
      const s = await paymentsWorker(), origin = "https://linklog.example";
      const { env } = makeEnv(s.db, { ...FAKE_CREEM_ENV, PLAN_LIMITS: "1", APP_ENV, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: "k".repeat(40), EMAIL_FROM: "Linklog <auth@linklog.example>" });
      const { cookie } = await testSession(env, "a@example.test"), call = client(env, origin);
      // It is signed in, so a 404 is the payments' own answer.
      expect((await call("/api/library", { cookie })).status).toBe(200);
      const body = JSON.stringify({ id: "evt_1" });
      expect((await call("/api/payments/events", { rawBody: body, headers: { "creem-signature": await creemSignature(body) } })).status).toBe(404);
      expect((await call("/api/payments/subscription", { cookie })).status).toBe(404);
      expect((await call("/api/payments/checkout", { cookie, origin, body: { plan: "plus" } })).status).toBe(404);
      expect((await call("/api/payments/check", { cookie, origin, body: {} })).status).toBe(404);
      expect((await call("/api/payments/cancel", { cookie, origin, body: {} })).status).toBe(404);
      expect((await call("/api/payments/interval", { cookie, origin, body: { every: "year", at: "2027-01-31T10:00:00.000Z" } })).status).toBe(404);
      // The same with a payment page left open.
      s.db.sqlite.exec("INSERT INTO payment_checkouts(user_id,checkout_id,url,plan,status,status_at) SELECT id,'ch_1','https://x','plus','pending',1 FROM user");
      expect((await call("/api/payments/check", { cookie, origin, body: {} })).status).toBe(404);
      expect(await shown(call, cookie)).toEqual({ usage: undefined, settings: undefined });
      expect(s.creem.calls).toEqual([]);
    });
});

describe("what the page is told", () => {
  test("the state and what each paid plan gives, with plan limits on or off, and nothing of the provider's", async () => {
    for (const PLAN_LIMITS of ["1", undefined]) {
      const s = await paymentsWorker({ PLAN_LIMITS }), who = await s.signIn("a@example.test"), other = await s.signIn("b@example.test");
      const sub = creemSubscription(await s.checkout(who));
      await s.deliver(sub.completed(at(-1)), sub.paid(at(-1), month(-1)));
      const { usage, settings } = await shown(s.call, who.cookie);
      expect(settings).toBe(true);
      expect(usage).toEqual({
        plan: "plus", endsAt: new Date(month(-1).end).toISOString(), subscription: { plan: "plus", every: "month", status: "active" }, interval: { at: new Date(month(-1).end).toISOString(), chosen: null }, checkout: null, every: ["month", "year"],
        plans: [
          { id: "plus", name: "Plus", links: 1000, autotags: 3000, lenses: 4000, saved: 10_000, tags: 30, price: { month: 500, year: 5000 } },
          { id: "pro", name: "Pro", links: 2500, autotags: 6000, lenses: 8000, saved: 50_000, tags: 50, price: { month: 1000, year: 10_000 } },
        ],
      });
      expect(JSON.stringify(usage)).not.toMatch(/sub_|prod_|ch_/);
      expect((await shown(s.call, other.cookie)).usage).toMatchObject({ plan: "free", endsAt: null, subscription: null });
    }
  });
});

describe("cancelling", () => {
  const cancel = (who = A, body: unknown = {}) => w.call("/api/payments/cancel", { cookie: who.cookie, body });
  const asked = () => w.creem.calls.filter((c) => c.url.endsWith("/cancel")).map((c) => [c.url.split("/").at(-2), c.body]);
  const AT_THE_END = { mode: "scheduled", onExecute: "cancel" };

  test("asks Creem to stop at the end of the paid month, and changes nothing until its event says so", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.completed(at(-9)), sub.paid(at(-9), month(-9)));
    const { interval, ...before } = await w.state(A);
    expect((await cancel()).status).toBe(200);
    expect(asked()).toEqual([[sub.id, AT_THE_END]]);
    expect(await w.state(A)).toEqual({ ...before, interval });
    await w.deliver(sub.is("scheduled_cancel", at(0), month(-9)));
    expect(await w.state(A)).toEqual({ ...before, subscription: { plan: "plus", every: "month", status: "scheduled_cancel" } });
    // Once more, from another tab: it is already done.
    expect((await cancel()).status).toBe(200);
    expect(asked()).toHaveLength(1);
  });

  test("asked twice before the event arrives, it asks Creem for the same thing", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-9), month(-9)));
    expect([(await cancel()).status, (await cancel()).status]).toEqual([200, 200]);
    expect(asked()).toEqual([[sub.id, AT_THE_END], [sub.id, AT_THE_END]]);
  });

  test("with no paid time of its own there is no end to wait for: it stops now, and a payment on its way still counts", async () => {
    const unpaid = await subscribe(A), lapsed = await subscribe(B, "pro");
    await w.deliver(unpaid.completed(at(0)), lapsed.paid(at(-40), month(-40)), lapsed.is("past_due", at(-9), month(-10)));
    expect([(await cancel(A)).status, (await cancel(B)).status]).toEqual([200, 200]);
    expect(asked()).toEqual([[unpaid.id, { mode: "immediate" }], [lapsed.id, { mode: "immediate" }]]);
    await w.deliver(unpaid.is("canceled", at(0.1), month(0)), unpaid.paid(at(0), month(0)), lapsed.is("canceled", at(0), month(-10)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", endsAt: new Date(month(0).end).toISOString(), subscription: { status: "canceled" } });
    expect(await w.state(B)).toMatchObject({ plan: "free", subscription: { status: "canceled" } });
    expect((await w.call("/api/payments/checkout", { cookie: B.cookie, body: { plan: "plus" } })).status).toBe(200);
  });

  test("with two live subscriptions it cancels both, each at the end of what it was paid for", async () => {
    const [one, two] = (await twoPages(A)).map((u) => creemSubscription(u));
    await w.deliver(one!.paid(at(-9), month(-9)), two!.completed(at(-1)));
    expect((await cancel()).status).toBe(200);
    expect(asked().sort()).toEqual([[one!.id, AT_THE_END], [two!.id, { mode: "immediate" }]].sort());
  });

  test("while one of two subscriptions still charges, that is the one shown, however new the other's news is", async () => {
    const [one, two] = (await twoPages(A)).map((u) => creemSubscription(u));
    await w.deliver(one!.paid(at(-9), month(-9)), two!.paid(at(-8), month(-8)));
    let calls = 0;
    w.creem.answer = () => (calls++ ? new Response("no", { status: 500 }) : Response.json({}));
    expect((await cancel()).status).toBe(502);
    w.creem.answer = undefined;
    await w.deliver(one!.is("scheduled_cancel", at(0), month(-9)));
    expect((await w.state(A)).subscription).toEqual({ plan: "pro", every: "month", status: "active" });
    // Again: only the one that is left.
    const before = asked().length;
    expect((await cancel()).status).toBe(200);
    expect(asked().slice(before)).toEqual([[two!.id, AT_THE_END]]);
    await w.deliver(two!.is("canceled", at(0.1), month(-8)));
    expect((await w.state(A)).subscription?.status).toBe("scheduled_cancel");
  });

  test("with one that can be tried again and one that can't, it says to try again, in either order", async () => {
    for (const who of [A, B]) {
      const [one, two] = (await twoPages(who)).map((u) => creemSubscription(u));
      await w.deliver(one!.completed(at(-2)), two!.completed(at(-1)));
      const down = who === A ? one!.id : two!.id;
      w.creem.answer = (request) => new Response("{}", { status: request.url.includes(down) ? 500 : 404 });
      const res = await cancel(who);
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([502, "payments-unavailable"]);
      w.creem.answer = undefined;
    }
  });

  test("reaches only the account's own, and takes nothing from the browser", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-9), month(-9)));
    const refused = await cancel(B);
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([409, "no-subscription"]);
    for (const body of [{ id: sub.id }, { subscription: sub.id }, { mode: "immediate" }]) expect([(await cancel(B, body)).status, (await cancel(A, body)).status]).toEqual([400, 400]);
    expect((await w.call("/api/payments/cancel", { body: {} })).status).toBe(401);
    expect((await w.call("/api/payments/cancel", { cookie: A.cookie, body: {}, origin: "https://evil.example" })).status).toBe(403);
    expect(asked()).toEqual([]);
  });

  test("there is nothing to cancel on Free, once cancelled, or on a plan given by hand", async () => {
    expect((await cancel()).status).toBe(409);
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-9), month(-9)), sub.is("canceled", at(-1), month(-9)));
    expect((await cancel()).status).toBe(409);
    w.db.sqlite.query("INSERT INTO user_plans(user_id,plan,started_at) VALUES(?,'plus',?)").run(B.userId, at(-3));
    expect((await cancel(B)).status).toBe(409);
    expect(asked()).toEqual([]);
  });

  test("Creem down or refusing is a 502, and the plan and the subscription stay as they were", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-9), month(-9)));
    const before = await w.state(A);
    for (const answer of [() => Promise.reject(new Error("down")), () => new Response("no", { status: 500 }), () => new Response("no", { status: 401 })]) {
      w.creem.answer = answer;
      const res = await cancel();
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([502, "payments-unavailable"]);
    }
    // One Creem doesn't know: trying again would never work, so it doesn't say to.
    w.creem.answer = () => new Response("no", { status: 404 });
    const unknown = await cancel(), { error, code } = (await unknown.json()) as { error: string; code: string };
    expect([unknown.status, code, /try again/i.test(error)]).toEqual([502, "subscription-unknown", false]);
    expect(await w.state(A)).toEqual(before);
  });
});

describe("checkout", () => {
  test("asks Creem's test API for the plan's monthly product when it doesn't say how often, and sends nothing that says who the user is", async () => {
    const url = await w.checkout(A, "pro");
    expect(w.creem.calls).toHaveLength(1);
    const { method, url: asked, body } = w.creem.calls[0]!;
    expect([method, asked]).toEqual(["POST", "https://creem-simulator.invalid/v1/checkouts"]);
    expect(body).toEqual({ product_id: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO, request_id: expect.any(String), success_url: "http://localhost:3000/settings/usage", metadata: { linklog_ref: body.request_id } });
    expect(JSON.stringify(body)).not.toMatch(new RegExp(`${A.userId}|example\\.test`));
    expect(askedOf(url).request_id).toBe(body.request_id);
    expect(w.creem.inits).toEqual([{ redirect: "manual", limited: true }]);
  });

  test("the reference is the account's own, and stays the same in its next checkouts", async () => {
    const [first, again, other] = [...(await twoPages(A)), await w.checkout(B)].map(askedOf) as [Asked, Asked, Asked];
    expect(again.request_id).toBe(first.request_id);
    expect(other.request_id).not.toBe(first.request_id);
  });

  test("takes only a paid plan and how often: no product, price, account or dates from the browser", async () => {
    for (const body of [{}, { plan: "free" }, { plan: "yearly" }, { plan: "toString" }, { plan: ["plus"] }, { plan: "plus", product_id: "prod_x" }, { plan: "plus", userId: B.userId }, { plan: "plus", period: "year" }, ...["", "monthly", "day", null, ["year"], "constructor"].map((every) => ({ plan: "plus", every })), { every: "year" }])
      expect([body, (await w.call("/api/payments/checkout", { cookie: A.cookie, body })).status]).toEqual([body, 400]);
    expect(w.creem.calls).toEqual([]);
  });

  test("needs a session and the app's own origin", async () => {
    expect((await w.call("/api/payments/checkout", { body: { plan: "plus" } })).status).toBe(401);
    expect((await w.call("/api/payments/subscription")).status).toBe(401);
    expect((await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "plus" }, origin: "https://evil.example" })).status).toBe(403);
  });

  test("Creem down, refusing or answering without a page is a 502, with nothing given", async () => {
    for (const answer of [() => Promise.reject(new Error("down")), () => new Response("no", { status: 401 }), () => new Response("<html>"), () => Response.json({ id: "ch_1" }), () => Response.json({ checkout_url: "https://creem.qa.example" }), () => Response.json({ id: "ch_1", checkout_url: "javascript:alert(1)" })]) {
      w.creem.answer = answer;
      const res = await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "plus" } });
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([502, "payments-unavailable"]);
    }
    expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: null, checkout: null });
  });

  test("coming back from the checkout gives nothing: an abandoned or unpaid one stays Free", async () => {
    const back = new URL(returnUrl(await w.checkout(A)));
    expect(back.searchParams.get("checkout_id")).toStartWith("ch_");
    for (const path of [back.pathname + back.search, `/api/payments/subscription${back.search}`]) expect((await w.call(path, { cookie: A.cookie })).status).toBe(200);
    expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: null, checkout: { plan: "plus", every: "month", open: true } });
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
  });

  test("another subscription is refused while one is live, or while there is paid time left that it would charge again", async () => {
    const again = (who = A) => w.call("/api/payments/checkout", { cookie: who.cookie, body: { plan: "plus" } });
    const sub = await subscribe(A, "pro");
    await w.deliver(sub.completed(at(-40)));
    const refused = await again();
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([409, "already-subscribed"]);
    await w.deliver(sub.paid(at(-40), month(-40)), sub.is("past_due", at(-9), month(-10)));
    expect((await again()).status).toBe(409);
    await w.deliver(sub.is("canceled", at(-8), month(-10)));
    expect((await again()).status).toBe(200);
    const next = creemSubscription(((await (await again()).json()) as { url: string }).url);
    await w.deliver(next.paid(at(-5), month(-5)), next.is("canceled", at(-1), month(-5)));
    expect((await again()).status).toBe(409);
    expect((await again(B)).status).toBe(200);
  });

  test("a plan given by hand, with no end, is not sold over", async () => {
    w.db.sqlite.query("INSERT INTO user_plans(user_id,plan,started_at) VALUES(?,'plus',?)").run(A.userId, at(-3));
    expect((await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "pro" } })).status).toBe(409);
  });
});

describe("who may send an event", () => {
  let event: CreemEvent, body: string;
  beforeEach(async () => {
    event = (await subscribe(A)).paid(at(0), month(0));
    body = JSON.stringify(event);
  });
  const nothing = () => expect([w.rows("SELECT * FROM user_plans"), w.rows("SELECT * FROM payment_events")]).toEqual([[], []]);

  test("only Creem: a missing, malformed or foreign signature is 401 and changes nothing", async () => {
    const good = await creemSignature(body);
    for (const signature of ["", "x", good.slice(0, -1), `${good}00`, good.replace(/./, (c) => (c === "0" ? "1" : "0")), await creemSignature(body, "another secret"), await creemSignature(`${body} `)])
      expect((await w.send(body, signature)).status).toBe(401);
    expect((await w.call("/api/payments/events", { rawBody: body, cookie: A.cookie })).status).toBe(401);
    nothing();
  });

  test("a body changed after signing is 401, one byte or a whole plan", async () => {
    const good = await creemSignature(body);
    for (const changed of [`${body}\n`, body.replace(FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS, FAKE_CREEM_ENV.CREEM_PRODUCT_PRO)]) expect((await w.send(changed, good)).status).toBe(401);
    nothing();
  });

  test("signed but unreadable, or from live mode, is 400", async () => {
    for (const bad of ["", "{", "null", "[]", "{}", JSON.stringify({ ...event, id: 7 }), JSON.stringify({ ...event, created_at: "soon" }), JSON.stringify({ ...event, object: null }), JSON.stringify({ ...event, object: { ...event.object, mode: "prod" } })])
      expect([bad.slice(0, 40), (await w.send(bad)).status]).toEqual([bad.slice(0, 40), 400]);
    nothing();
  });

  test("a payment that doesn't say what it paid for is a fault, so Creem sends it again and an operator hears of it", async () => {
    for (const dates of [{ current_period_end_date: undefined }, { current_period_end_date: "soon" }, { current_period_end_date: event.object.current_period_start_date }])
      expect((await w.send({ ...event, object: { ...event.object, ...dates, last_transaction: undefined } })).status).toBe(500);
    nothing();
    expect(w.rows("SELECT cause FROM alerts")).toEqual([{ cause: "payment-unreadable" }]);
  });

  test("events that are not about a subscription are accepted and ignored", async () => {
    for (const eventType of ["credits.granted", "customer_credits.exhausted", "something.new"]) expect((await w.send({ ...event, eventType })).status).toBe(200);
    await w.deliver({ ...event, eventType: "checkout.completed", object: { id: "ch_1", object: "checkout", product: { id: FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS }, metadata: event.object.metadata } });
    nothing();
  });
});

describe("the life of a subscription", () => {
  test("the first payment gives the plan it bought until the end of the paid month, and Usage applies it", async () => {
    const sub = await subscribe(A, "pro");
    await w.deliver(sub.completed(at(0)));
    expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: { plan: "pro", every: "month", status: "active" }, checkout: { plan: "pro", every: "month", open: false } });
    await w.deliver(sub.is("active", at(0), month(0)));
    expect((await w.state(A)).plan).toBe("free");
    await w.deliver(sub.paid(at(0), month(0)));
    const endsAt = new Date(month(0).end).toISOString();
    expect(await w.state(A)).toEqual({ plan: "pro", endsAt, subscription: { plan: "pro", every: "month", status: "active" }, checkout: null, interval: { at: endsAt, chosen: null } });
    expect(w.planRow(A.userId)).toEqual({ plan: "pro", started_at: month(0).start, ends_at: month(0).end });
    const usage = (await (await w.call("/api/usage/summary", { cookie: A.cookie })).json()) as { plan: { id: string } };
    expect(usage.plan.id).toBe("pro");
  });

  test("a renewal moves the end and keeps the start, so the month and what was used of it go on", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-30), month(-30)), sub.paid(at(0), month(0)));
    expect(w.planRow(A.userId)).toEqual({ plan: "plus", started_at: month(-30).start, ends_at: month(0).end });
  });

  test("the time given is the payment's own, not what the subscription says by then", async () => {
    const paid = (await subscribe(A)).paid(at(-9), month(-9));
    await w.deliver({ ...paid, object: { ...paid.object, current_period_end_date: new Date(at(300)).toISOString() } });
    expect(w.planRow(A.userId)!.ends_at).toBe(month(-9).end);
  });

  test("transaction dates in another form are not believed: the subscription's are used", async () => {
    const seconds = (ms: number) => ms / 1000, micros = (ms: number) => ms * 1000, iso = (ms: number) => new Date(ms).toISOString();
    for (const [i, form] of [seconds, micros, iso, () => null].entries()) {
      const who = await w.signIn(`form${i}@example.test`), paid = (await subscribe(who)).paid(at(0), month(0));
      Object.assign(paid.object.last_transaction, { period_start: form(month(0).start), ...(i < 3 ? { period_end: form(month(0).end) } : {}) });
      await w.deliver(paid);
      expect(w.planRow(who.userId)).toEqual({ plan: "plus", started_at: month(0).start, ends_at: month(0).end });
    }
  });

  test("a payment that gives no new time is never silent", async () => {
    const sub = await subscribe(A), first = sub.paid(at(-30), month(-30)), renewal = sub.paid(at(0), month(0));
    await w.deliver(first);
    expect(w.rows("SELECT * FROM alerts")).toEqual([]);
    await w.deliver({ ...renewal, object: { ...renewal.object, last_transaction: first.object.last_transaction } });
    expect(w.rows("SELECT subject,cause FROM alerts")).toEqual([{ subject: "payments/paid", cause: "no_new_time" }]);
  });

  test("time added by hand as one more period lasts, and events go on from it", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-9), month(-9)));
    w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at) VALUES(?,?,?)").run(sub.id, month(-9).end, at(100));
    await w.deliver(sub.is("scheduled_cancel", at(-1), month(-9)));
    expect(w.planRow(A.userId)).toEqual({ plan: "plus", started_at: month(-9).start, ends_at: at(100) });
  });

  test("a short period inside a longer one leaves no gap", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-60), { start: at(-60), end: at(0) }), sub.paid(at(-50), { start: at(-50), end: at(-40) }), sub.paid(at(-10), { start: at(-10), end: at(20) }));
    expect(w.planRow(A.userId)).toMatchObject({ started_at: at(-60), ends_at: at(20) });
  });

  test("a plan given by hand, with no end, survives a payment, late or not", async () => {
    const sub = await subscribe(A);
    w.db.sqlite.query("INSERT INTO user_plans(user_id,plan,started_at) VALUES(?,'pro',?)").run(A.userId, at(-100));
    await w.deliver(sub.paid(at(-90), month(-90)), sub.paid(at(0), month(0)));
    expect(w.planRow(A.userId)).toEqual({ plan: "pro", started_at: at(-100), ends_at: null });
  });

  test("a cancellation asked for, or already in force, leaves the paid month whole", async () => {
    const sub = await subscribe(A), paid = w.planRow;
    await w.deliver(sub.paid(at(-10), month(-10)));
    const before = paid(A.userId);
    await w.deliver(sub.is("scheduled_cancel", at(-5), month(-10)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "scheduled_cancel" } });
    await w.deliver(sub.is("canceled", at(-1), month(-10)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "canceled" } });
    expect(paid(A.userId)).toEqual(before);
  });

  test("a payment that fails is no time paid: days later the plan is over (payments-grace.test.ts), and paying that month brings it back", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-34), month(-34)), sub.is("past_due", at(-4), month(-4)), sub.is("unpaid", at(-3.5), month(-4)), sub.is("expired", at(-3.4), month(-4)));
    expect(await w.state(A)).toMatchObject({ plan: "free", endsAt: null, subscription: { status: "unpaid" } });
    expect(w.planRow(A.userId)!.ends_at).toBe(month(-34).end);
    await w.deliver(sub.paid(at(0), month(-4)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "active" } });
    expect(w.planRow(A.userId)).toMatchObject({ started_at: month(-34).start, ends_at: month(-4).end });
  });

  test("a payment after a time without a plan starts a new month", async () => {
    const first = await subscribe(A);
    await w.deliver(first.paid(at(-90), month(-90)), first.is("canceled", at(-70), month(-90)));
    await w.deliver((await subscribe(A, "pro")).paid(at(0), month(0)));
    expect(w.planRow(A.userId)).toEqual({ plan: "pro", started_at: month(0).start, ends_at: month(0).end });
  });

  test("a change between Plus and Pro changes only the plan, both ways", async () => {
    const sub = await subscribe(A), { CREEM_PRODUCT_PLUS: plus, CREEM_PRODUCT_PRO: pro } = FAKE_CREEM_ENV;
    await w.deliver(sub.paid(at(-9), month(-9)));
    const { started_at, ends_at } = w.planRow(A.userId)!;
    await w.deliver(sub.is("update", at(-5), month(-9), { productId: pro }));
    expect(w.planRow(A.userId)).toEqual({ plan: "pro", started_at, ends_at });
    await w.deliver(sub.is("update", at(-4), month(-9), { productId: plus }));
    expect(w.planRow(A.userId)).toEqual({ plan: "plus", started_at, ends_at });
    // An upgrade whose charge failed is not in force.
    await w.deliver(sub.is("past_due", at(-3), month(-9), { productId: pro }));
    expect(w.planRow(A.userId)).toEqual({ plan: "plus", started_at, ends_at });
  });

  test("a trial or a pause gives nothing by itself", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.is("trialing", at(0), month(0)), sub.is("paused", at(1), month(0)));
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
  });

  test("a product charged at another interval than it was set up with, or an unknown one, gives nothing, and an operator hears that it was paid", async () => {
    const sub = await subscribe(A);
    for (const over of [{ product: { billing_period: "every-year" } }, { productId: "prod_other" }]) await w.deliver(sub.paid(at(0), month(0), over));
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
    expect(w.rows("SELECT subject,cause,count FROM alerts")).toEqual([{ subject: "payments/paid", cause: "unknown_product", count: 2 }]);
  });

  test("a refund of a part, or a dispute, is written down and changes no plan", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-1), month(-1)));
    const before = [w.planRow(A.userId), await w.state(A)];
    await w.deliver(sub.refund(at(0), month(-1), { amount: 499 }), sub.refund(at(0), month(-1), { amount: 50 }), sub.dispute(at(0)));
    expect([w.planRow(A.userId), await w.state(A)]).toEqual([before[0], { ...before[1], refund: { at: new Date(at(0)).toISOString(), kind: "part" } }] as never);
    expect(w.rows("SELECT type,subscription_id FROM payment_events WHERE type NOT LIKE 'subscription.%'").map((r) => [r.type, r.subscription_id])).toEqual([["refund.created", sub.id], ["refund.created", sub.id], ["dispute.created", sub.id]]);
  });
});

describe("repeated, late and out of order", () => {
  test("the same event twice, or at once, counts once", async () => {
    const sub = await subscribe(A), paid = sub.paid(at(0), month(0));
    expect((await Promise.all([w.send(paid), w.send(paid), w.send(paid)])).map((r) => r.status)).toEqual([200, 200, 200]);
    await w.deliver(sub.is("scheduled_cancel", at(1), month(0)), paid);
    expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "scheduled_cancel" } });
    expect(w.rows("SELECT id FROM payment_events WHERE type='subscription.paid'")).toEqual([{ id: paid.id }]);
    // A repeated event must never look like one of a deleted account.
    expect(w.rows("SELECT * FROM payment_cancellations")).toEqual([]);
  });

  test("an old event sent again by hand has a new id and time, and still can't undo a later change", async () => {
    const sub = await subscribe(A), first = sub.paid(at(-9), month(-9));
    await w.deliver(first, sub.is("update", at(-5), month(-9), { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }), sub.is("scheduled_cancel", at(-2), month(-9), { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }));
    await w.deliver({ ...first, id: "evt_resent", created_at: at(0) });
    expect(await w.state(A)).toMatchObject({ plan: "pro", subscription: { plan: "pro", every: "month", status: "scheduled_cancel" } });
  });

  test("without the subscription's own date, the event's says which news is newer", async () => {
    const sub = await subscribe(A), undated = (e: CreemEvent) => ({ ...e, object: { ...e.object, updated_at: undefined } });
    await w.deliver(undated(sub.paid(at(-9), month(-9))), undated(sub.is("scheduled_cancel", at(-1), month(-9))), undated(sub.is("past_due", at(-5), month(-9))));
    expect((await w.state(A)).subscription!.status).toBe("scheduled_cancel");
  });

  test("a cancelled subscription never comes back, however new the event that says so", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-9), month(-9)), sub.is("canceled", at(-2), month(-9)), sub.is("expired", at(-1), month(-9)), sub.is("update", at(0), month(-9)));
    expect((await w.state(A)).subscription!.status).toBe("canceled");
  });

  type Sub = ReturnType<typeof creemSubscription>;
  const PRO = { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO };
  // Each in the order it happened, with what it ends in.
  const lives: Record<string, { events: (s: Sub) => CreemEvent[]; plan: string; status: string; start: number; end: number }> = {
    "a failed payment recovered, an upgrade and a cancellation asked for": {
      events: (s) => [s.completed(at(-60)), s.paid(at(-60), month(-60)), s.is("past_due", at(-30), month(-30)), s.paid(at(-29), month(-30)), s.is("update", at(-20), month(-30), PRO), s.is("scheduled_cancel", at(-10), month(-30), PRO)],
      plan: "pro", status: "scheduled_cancel", start: month(-60).start, end: month(-30).end,
    },
    "a renewal paid as Pro, then cancelled": {
      events: (s) => [s.completed(at(-40)), s.paid(at(-40), month(-40)), s.paid(at(-10), month(-10), PRO), s.is("canceled", at(-1), month(-10), PRO), s.refund(at(0), month(-40))],
      plan: "pro", status: "canceled", start: month(-40).start, end: month(-10).end,
    },
    "an upgrade, then a failed payment": {
      events: (s) => [s.completed(at(-9)), s.paid(at(-9), month(-9)), s.is("update", at(-5), month(-9), PRO), s.is("past_due", at(-1), month(-9), PRO)],
      plan: "pro", status: "past_due", start: month(-9).start, end: month(-9).end,
    },
    "an upgrade whose charge failed": {
      events: (s) => [s.completed(at(-9)), s.paid(at(-9), month(-9)), s.is("past_due", at(-5), month(-9), PRO), s.dispute(at(-4))],
      plan: "plus", status: "past_due", start: month(-9).start, end: month(-9).end,
    },
    "cancelled, and then an event that still calls it active": {
      events: (s) => [s.completed(at(-9)), s.paid(at(-9), month(-9)), s.is("canceled", at(-2), month(-9)), s.is("expired", at(-1), month(-9))],
      plan: "plus", status: "canceled", start: month(-9).start, end: month(-9).end,
    },
    "three months in a row": {
      events: (s) => [s.paid(at(-70), month(-70)), s.paid(at(-40), month(-40)), s.paid(at(-10), month(-10))],
      plan: "plus", status: "active", start: month(-70).start, end: month(-10).end,
    },
    "a gap between payments": {
      events: (s) => [s.paid(at(-90), month(-90)), s.is("unpaid", at(-55), month(-60)), s.paid(at(-40), month(-40)), s.paid(at(-10), month(-10))],
      plan: "plus", status: "active", start: month(-40).start, end: month(-10).end,
    },
    "news with the same date": {
      events: (s) => [s.paid(at(-9), month(-9)), s.is("update", at(-9), month(-9), PRO), s.is("scheduled_cancel", at(-9), month(-9))],
      plan: "pro", status: "scheduled_cancel", start: month(-9).start, end: month(-9).end,
    },
  };
  for (const [name, { events, plan, status, start, end }] of Object.entries(lives))
    for (const metadata of [true, false])
      // Without the checkout's metadata only `checkout.completed` says whose it is, so a life needs one.
      if (metadata || events(creemSubscription("https://checkout.creem.qa.example/x?asked={}")).some((e) => e.eventType === "checkout.completed"))
        test(`every order ends the same: ${name}${metadata ? "" : ", when no event but the checkout's says whose it is"}`, async () => {
          const url = await w.checkout(A), count = events(creemSubscription(url)).length;
          for (const order of orders([...Array(count).keys()])) {
            const sub = creemSubscription(url, { metadata }), all = events(sub);
            for (const table of ["user_plans", "payment_subscriptions", "payment_events", "payment_checkouts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
            w.db.sqlite.query("INSERT INTO payment_checkouts(user_id,checkout_id,url,plan,status,status_at) VALUES(?,?,'https://x','plus','pending',1)").run(A.userId, askedOf(url).checkoutId);
            // Creem sends again what was not accepted.
            let waiting = order.map((i) => all[i]!);
            for (let attempt = 0; waiting.length && attempt < 5; attempt++) {
              const left: CreemEvent[] = [];
              for (const event of waiting) {
                const res = await w.send(event);
                if (res.status !== 200) expect([metadata, res.status]).toEqual([false, 503]), left.push(event);
              }
              waiting = left;
            }
            expect([order, w.planRow(A.userId)]).toEqual([order, { plan, started_at: start, ends_at: end }]);
            expect([order, w.rows("SELECT status FROM payment_subscriptions"), w.rows("SELECT id FROM payment_events").length]).toEqual([order, [{ status }], count]);
            // Paid and known by its checkout, there is nothing left to pay or to wait for.
            if (all.some((e) => e.eventType === "checkout.completed")) expect([order, w.rows("SELECT * FROM payment_checkouts")]).toEqual([order, []]);
          }
          expect(w.rows("SELECT * FROM payment_cancellations")).toEqual([]);
        }, 60_000);

  test("an event nothing ties to an account is asked for again, and an operator hears of it only when it goes on", async () => {
    const sub = await subscribe(A, "plus", { metadata: false }), minutes = (n: number) => Date.now() - n * 60_000;
    for (const event of [sub.paid(minutes(1), month(0)), sub.is("canceled", minutes(1), month(0)), sub.refund(minutes(1), month(0)), sub.dispute(minutes(1))]) expect([event.eventType, (await w.send(event)).status]).toEqual([event.eventType, 503]);
    expect(w.rows("SELECT * FROM alerts")).toEqual([]);
    expect((await w.send(sub.paid(minutes(31), month(0)))).status).toBe(503);
    expect(w.rows("SELECT subject,cause FROM alerts")).toEqual([{ subject: "payments/event", cause: "unmatched" }]);
    expect(w.rows("SELECT * FROM payment_events")).toEqual([]);
  });

  test("another product of the same store is none of Linklog's business", async () => {
    const sub = await subscribe(A, "plus", { metadata: false }), other = { productId: "prod_other" };
    await w.deliver(sub.paid(at(-1), month(-1), other), sub.is("canceled", at(0), month(-1), other));
    expect([w.rows("SELECT * FROM payment_events"), w.rows("SELECT * FROM payment_cancellations"), w.rows("SELECT * FROM alerts")]).toEqual([[], [], []]);
    // One that names no product, a year of ours, or one with a reference may be: they wait for an account.
    const canceled = sub.is("canceled", at(0), month(-1)), withRef = sub.paid(at(0), month(0), other);
    for (const event of [{ ...canceled, object: { ...canceled.object, product: undefined } }, sub.paid(at(0), month(0), { product: { billing_period: "every-year" } }), { ...withRef, object: { ...withRef.object, metadata: { linklog_ref: "unknown" } } }])
      expect((await w.send(event)).status).toBe(503);
  });

  test("a checkout is known by its request_id when it comes without metadata", async () => {
    const sub = await subscribe(A, "plus", { metadata: false }), completed = sub.completed(at(-1));
    await w.deliver({ ...completed, object: { ...completed.object, metadata: undefined } }, sub.paid(at(-1), month(-1)));
    expect((await w.state(A)).plan).toBe("plus");
  });

  test("with two subscriptions, the one paid for longest decides, whichever event comes last", async () => {
    const [plus, pro] = (await twoPages(A)).map((u) => creemSubscription(u)) as [Sub, Sub];
    await w.deliver(plus.paid(at(-9), month(-9)), pro.paid(at(-2), month(-2)), plus.is("canceled", at(-1), month(-9)));
    expect(w.planRow(A.userId)).toEqual({ plan: "pro", started_at: month(-9).start, ends_at: month(-2).end });
    // Both cancelled: the state shows the newest.
    await w.deliver(pro.is("canceled", at(-0.5), month(-2)));
    expect((await w.state(A)).subscription).toEqual({ plan: "pro", every: "month", status: "canceled" });
  });

  test("with two paid for equally long, it is Pro", async () => {
    const [plus, pro] = (await twoPages(A)).map((u) => creemSubscription(u)) as [Sub, Sub];
    await w.deliver(pro.paid(at(-2), month(-2)), plus.paid(at(-1), month(-2)));
    expect(w.planRow(A.userId)!.plan).toBe("pro");
  });
});

describe("whose subscription it is", () => {
  test("a payment changes only the account whose checkout it was", async () => {
    const [a, b] = [await subscribe(A), await subscribe(B, "pro")];
    await w.deliver(a.paid(at(0), month(0)));
    expect(await w.state(B)).toEqual({ plan: "free", endsAt: null, subscription: null, checkout: { plan: "pro", every: "month", open: true } });
    await w.deliver(b.paid(at(0), month(0)), a.is("canceled", at(1), month(0)));
    expect(await w.state(B)).toMatchObject({ plan: "pro", subscription: { status: "active" } });
  });

  test("a subscription stays with its account, even if a later event carries another one's reference", async () => {
    const a = await subscribe(A), refB = askedOf(await w.checkout(B)).request_id;
    await w.deliver(a.paid(at(-30), month(-30)));
    const renewal = a.paid(at(0), month(0));
    await w.deliver({ ...renewal, object: { ...renewal.object, metadata: { linklog_ref: refB } } });
    expect((await w.state(A)).plan).toBe("plus");
    expect((await w.state(B)).subscription).toBeNull();
  });

  test("an account can't be named by its id, which a payment link lets a buyer write", async () => {
    const event = (await subscribe(A)).paid(at(0), month(0));
    for (const metadata of [{ userId: B.userId }, { linklog_ref: B.userId }, { linklog_ref: { $ne: null } }]) expect((await w.send({ ...event, id: crypto.randomUUID(), object: { ...event.object, metadata } })).status).toBe(503);
    expect(w.rows("SELECT * FROM payment_cancellations")).toEqual([]);
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
  });

  test("what the user reads has no id of the provider's, and the database no email, name or country of the buyer's", async () => {
    // The ids are Creem's to choose, and any can have the digits of the amount in it.
    const sub = await subscribe(A, "plus", { subscriptionId: "sub_121a0121" }), events = [sub.completed(at(0)), sub.paid(at(0), month(0)), sub.refund(at(0), month(0), { amount: 121 })].map((e, i) => ({ ...e, id: `evt_121${i}f121` }));
    await w.deliver(...events);
    expect(JSON.stringify(await w.state(A))).not.toMatch(/sub_|cust_|evt_|ch_|prod_/);
    const stored = JSON.stringify(["payment_accounts", "payment_subscriptions", "payment_periods", "payment_charges", "payment_events", "payment_cancellations", "user_plans"].map((t) => w.rows(`SELECT * FROM ${t}`)));
    expect(stored).toContain("evt_1210f121");
    // Each is in what Creem sent, so it would be seen here if it were kept: alone, or inside a copy of the event.
    for (const secret of [/buyer@/, /cust_/, /\bAR\b/, /\b500\b/, /\b121\b/]) {
      expect(JSON.stringify([JSON.stringify(events)])).toMatch(secret);
      expect(stored).not.toMatch(secret);
    }
  });
});

describe("deleting the account", () => {
  const remove = (who: typeof A, email: string) => w.call("/api/account", { method: "DELETE", cookie: who.cookie, body: { email } });
  const cancels = () => w.creem.calls.filter((c) => c.url.endsWith("/cancel"));
  const pending = () => w.rows("SELECT subscription_id FROM payment_cancellations WHERE cancelled_at IS NULL").map((r) => r.subscription_id);

  test("cancels its live subscription at Creem at once, and leaves the other account alone", async () => {
    const [a, b] = [await subscribe(A), await subscribe(B)];
    await w.deliver(a.paid(at(0), month(0)), b.paid(at(0), month(0)));
    expect((await remove(A, "a@example.test")).status).toBe(200);
    expect(cancels()).toEqual([{ method: "POST", url: `https://creem-simulator.invalid/v1/subscriptions/${a.id}/cancel`, body: { mode: "immediate" } }]);
    expect(pending()).toEqual([]);
    for (const table of ["payment_accounts", "payment_subscriptions", "payment_events", "user_plans"]) expect([table, w.rows(`SELECT user_id FROM ${table}`)]).toEqual([table, [{ user_id: B.userId }]]);
  });

  test("one that an event called cancelled, and Creem didn't confirm, is asked for once", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(0), month(0)), a.is("canceled", at(1), month(0)));
    await remove(A, "a@example.test");
    expect([cancels().length, pending(), await runCron(w.env), cancels().length]).toEqual([1, [], 0, 1]);
  });

  test("Creem down: the account goes all the same, and the cron cancels until it works", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(0), month(0)));
    w.creem.answer = () => new Response("down", { status: 503 });
    expect((await remove(A, "a@example.test")).status).toBe(200);
    expect(w.rows('SELECT id FROM "user" WHERE id=?', A.userId)).toEqual([]);
    expect(pending()).toEqual([a.id]);
    expect(await runCron(w.env)).toBe(1);
    expect(w.rows("SELECT subject FROM alerts")).toEqual([{ subject: "cron/finishCancellations" }]);
    w.creem.answer = undefined;
    expect(await runCron(w.env)).toBe(0);
    expect(pending()).toEqual([]);
    const n = cancels().length;
    await runCron(w.env);
    expect(cancels()).toHaveLength(n);
  });

  test("one that fails doesn't hold up the rest, and one Creem doesn't know is settled", async () => {
    w.db.sqlite.exec("INSERT INTO payment_cancellations(subscription_id,requested_at) VALUES('sub_1',1),('sub_2',2),('sub_3',3)");
    const answers = [new Response("", { status: 500 }), new Response("", { status: 404 }), Response.json({})];
    w.creem.answer = (request) => (request.method === "GET" ? new Response("", { status: 500 }) : answers.shift()!);
    await expect(finishCancellations(w.env)).rejects.toThrow("500");
    // The newest was the first tried.
    expect(pending()).toEqual(["sub_3"]);
  });

  test("any number that always fail never keep a new one waiting", async () => {
    for (let i = 0; i < 45; i++) w.db.sqlite.query("INSERT INTO payment_cancellations(subscription_id,requested_at) VALUES(?,?)").run(`sub_stuck${i}`, i);
    const stuck = () => new Response("", { status: 400 });
    w.creem.answer = stuck;
    for (let i = 0; i < 3; i++) await finishCancellations(w.env, now + i).catch(() => {});
    expect(new Set(cancels().map((c) => c.url)).size).toBe(45);
    const a = await (async () => { w.creem.answer = undefined; return subscribe(A); })();
    await w.deliver(a.paid(at(0), month(0)));
    w.creem.calls.length = 0;
    await remove(A, "a@example.test");
    expect(cancels()[0]!.url).toContain(a.id);
    expect(pending()).not.toContain(a.id);
    // The request only tries a few: the cron has the rest.
    expect(cancels().length).toBeLessThanOrEqual(3);
  });

  test("an account deleted while its event is being applied: the subscription is cancelled and nothing is written", async () => {
    const a = await subscribe(A), batch = w.env.DB.batch.bind(w.env.DB);
    const racing = { ...w.env, DB: { prepare: w.env.DB.prepare.bind(w.env.DB), batch: async (s: D1PreparedStatement[]) => (await deleteRows(w.env.DB, { id: A.userId, email: "a@example.test" }), batch(s)) } } as unknown as Env;
    const paid = a.paid(at(0), month(0));
    expect(await applyEvent(racing, creemConfig(w.env)!, readEvent(JSON.stringify(paid)))).toBe("applied");
    expect(pending()).toEqual([a.id]);
    for (const table of ["payment_subscriptions", "payment_periods", "payment_events", "user_plans"]) expect(w.rows(`SELECT * FROM ${table}`)).toEqual([]);
  });

  test("tables lost while the user is still there cancel nobody: an operator hears of it instead", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(-30), month(-30)));
    for (const table of ["payment_periods", "payment_events", "payment_subscriptions", "payment_accounts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
    const minutesAgo = Date.now() - 31 * 60_000;
    expect((await w.send(a.paid(minutesAgo, month(0)))).status).toBe(503);
    expect(w.rows("SELECT * FROM payment_cancellations")).toEqual([]);
    expect(w.rows("SELECT cause FROM alerts")).toEqual([{ cause: "unmatched" }]);
  });

  test("a cancellation left when payments are turned off is a fault, not silence", async () => {
    w.db.sqlite.exec("INSERT INTO payment_cancellations(subscription_id,requested_at) VALUES('sub_1',1)");
    await expect(finishCancellations({ ...w.env, CREEM_API_KEY: undefined } as Env)).rejects.toThrow("payments are off");
    expect(pending()).toEqual(["sub_1"]);
  });

  test("events that arrive after the deletion are accepted and bring nothing back", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(-30), month(-30)));
    await remove(A, "a@example.test");
    const calls = cancels().length;
    await w.deliver(a.paid(at(0), month(0)), a.completed(at(-30)), a.is("canceled", at(0), month(0)), a.refund(at(0), month(0)));
    for (const table of ["payment_accounts", "payment_subscriptions", "payment_events", "user_plans"]) expect(w.rows(`SELECT * FROM ${table}`)).toEqual([]);
    // Cancelled already: a late event doesn't ask for it again.
    await runCron(w.env);
    expect(cancels()).toHaveLength(calls);
  });

  test("late events of a deleted account that carry no reference are known by their subscription, months later too", async () => {
    const a = await subscribe(A, "plus", { metadata: false });
    await w.deliver(a.completed(at(-9)), a.paid(at(-9), month(-9)));
    await remove(A, "a@example.test");
    await finishCancellations(w.env, Date.now() + 100 * DAY);
    await w.deliver(a.refund(at(-1), month(-9)), a.is("past_due", at(-1), month(-9)));
    expect(w.rows("SELECT * FROM alerts")).toEqual([]);
  });

  test("one that goes on charging after it was cancelled is cancelled again, each time", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(-30), month(-30)));
    w.creem.answer = () => new Response("", { status: 404 });
    await remove(A, "a@example.test");
    for (const renewal of [1, 2]) {
      const asked = cancels().length;
      await w.deliver(a.paid(at(30 * renewal), month(30 * renewal)));
      expect(pending()).toEqual([a.id]);
      await finishCancellations(w.env, at(30 * renewal) + 1);
      expect(cancels()).toHaveLength(asked + 1);
    }
    expect(w.rows("SELECT cause,count FROM alerts")).toEqual([{ cause: "deleted_account", count: 2 }]);
  });

  test("one bought and cancelled around the deletion is asked for once, whichever of its events comes first", async () => {
    const a = await subscribe(A), events = [a.completed(at(-3)), a.is("canceled", at(-2), month(-3)), a.paid(at(-1), month(-1))];
    await remove(A, "a@example.test");
    for (const order of orders(events)) {
      const types = order.map((e) => e.eventType), asked = cancels().length;
      w.db.sqlite.exec("DELETE FROM payment_cancellations");
      await w.deliver(...order);
      expect([types, pending()]).toEqual([types, [a.id]]);
      for (let i = 0; i < 2; i++) expect([types, await runCron(w.env), pending(), cancels().length]).toEqual([types, 0, [], asked + 1]);
    }
  });

  // The end of a period can be told as either, both with the status `canceled`.
  describe.each(["canceled", "expired"] as const)("an end told as subscription.%s, when Creem refused to cancel", (name) => {
    /** What Creem says of the subscription when it is asked, and whether it does what it is asked. */
    let truth: { status: string; accepts: boolean };
    beforeEach(() => {
      truth = { status: "active", accepts: false };
    });
    const creemSays = (sub: Sub) => {
      w.creem.answer = (request) => {
        if (request.method === "GET") return truth.status === "down" ? new Response("", { status: 503 }) : Response.json({ id: sub.id, object: "subscription", status: truth.status, current_period_end_date: new Date(at(30)).toISOString() });
        if (truth.accepts) truth.status = "canceled";
        return truth.accepts ? Response.json({}) : new Response("", { status: 400 });
      };
    };
    const ended = (sub: Sub, when: number) => ({ ...sub.is("canceled", when, month(-30)), eventType: `subscription.${name}` });
    const alerts = () => w.rows("SELECT subject,cause FROM alerts ORDER BY subject").map((r) => (r.subject === "cron/finishCancellations" ? r.subject : r.cause));
    /** Its account is gone, and the subscription goes on. */
    const refused = async () => {
      const a = await subscribe(A);
      await w.deliver(a.paid(at(-30), month(-30)));
      creemSays(a);
      await remove(A, "a@example.test");
      expect(pending()).toEqual([a.id]);
      return a;
    };

    test("an old one, late or sent again, never outweighs a newer charge, in any order", async () => {
      const a = await refused(), end = ended(a, at(-1)), paid = a.paid(at(0), month(0)), byHand = { ...end, id: "evt_by_hand", created_at: Date.now() };
      for (const events of orders([end, paid, byHand, paid])) {
        const order = events.map((e) => (e === paid ? "paid" : "ended"));
        w.db.sqlite.exec("UPDATE payment_cancellations SET cancelled_at=NULL,tried_at=NULL; DELETE FROM alerts");
        Object.assign(truth, { status: "active", accepts: false });
        await w.deliver(...events);
        expect([order, pending()]).toEqual([order, [a.id]]);
        // It is asked for each time, and an operator hears of it, until Creem does it.
        for (let i = 0; i < 2; i++) expect([order, await runCron(w.env), pending()]).toEqual([order, 1, [a.id]]);
        expect([order, alerts()]).toEqual([order, ["cron/finishCancellations", "deleted_account"]]);
        truth.accepts = true;
        expect([order, await runCron(w.env), pending()]).toEqual([order, 0, []]);
      }
    });

    test("nor does it when both came before the deletion, in any order", async () => {
      for (const order of orders(["ended", "paid"])) {
        const who = await w.signIn(`${order[0]}@example.test`), a = await subscribe(who);
        await w.deliver(a.paid(at(-30), month(-30)), ...order.map((what) => (what === "paid" ? a.paid(at(0), month(0)) : ended(a, at(-1)))));
        w.db.sqlite.exec("DELETE FROM alerts");
        Object.assign(truth, { status: "active", accepts: false });
        creemSays(a);
        await remove(who, `${order[0]}@example.test`);
        expect([order, pending()]).toEqual([order, [a.id]]);
        expect([order, await runCron(w.env), pending(), alerts()]).toEqual([order, 1, [a.id], ["cron/finishCancellations"]]);
        truth.accepts = true;
        expect([order, await runCron(w.env), pending()]).toEqual([order, 0, []]);
        w.creem.answer = undefined;
      }
    });

    describe("Creem confirmed the end of the last period charged", () => {
      /** Its time is over, and the page had Creem asked about it. */
      const confirmed = async () => {
        const a = await subscribe(A), first = a.paid(at(-60), month(-60)), end = { ...a.is("canceled", at(-29), month(-60)), eventType: `subscription.${name}` };
        await w.deliver(first, end);
        expect((await w.call("/api/payments/check", { cookie: A.cookie, body: {} })).status).toBe(200);
        expect(w.rows("SELECT confirmed_end FROM payment_subscriptions")).toEqual([{ confirmed_end: month(-60).end }]);
        creemSays(a);
        return { a, first, end };
      };

      test("it isn't asked for again, with time given by hand too, whatever comes repeated", async () => {
        const { a, first, end } = await confirmed();
        w.db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at,granted) VALUES(?,?,?,1)").run(a.id, month(-30).start, month(-30).end);
        await remove(A, "a@example.test");
        await w.deliver(end, first, end);
        expect([pending(), await runCron(w.env), cancels()]).toEqual([[], 0, []]);
      });

      test("nor does news that it was active, told before the deletion, hide a charge told after it", async () => {
        const { a, first } = await confirmed();
        await w.deliver(a.is("active", at(-19), month(-20)));
        await remove(A, "a@example.test");
        await w.deliver(first);
        expect(pending()).toEqual([]);
        await w.deliver(a.paid(at(-20), month(-20)));
        expect([pending(), await runCron(w.env)]).toEqual([[a.id], 1]);
      });

      for (const when of ["before", "after"]) for (const order of ["charge", "charge,end", "end,charge"])
        test(`a charge since then opens it again, told ${when} the deletion: ${order}`, async () => {
          const { a, first, end } = await confirmed(), events = order.split(",").map((what) => (what === "end" ? end : a.paid(at(-20), month(-20))));
          if (when === "before") await w.deliver(...events);
          await remove(A, "a@example.test");
          // One from before, sent again, changes nothing either way.
          await w.deliver(...(when === "after" ? events : []), first);
          expect([pending(), await runCron(w.env), pending()]).toEqual([[a.id], 1, [a.id]]);
          expect(alerts()).toContain("cron/finishCancellations");
          truth.accepts = true;
          expect([await runCron(w.env), pending()]).toEqual([0, []]);
        });
    });

    test("nor does it once Creem had cancelled, and then charged", async () => {
      const a = await refused(), end = ended(a, at(-1));
      truth.accepts = true;
      expect([await runCron(w.env), pending()]).toEqual([0, []]);
      Object.assign(truth, { status: "active", accepts: false });
      await w.deliver(a.paid(Date.now() + 60_000, month(0)), end, end);
      expect(pending()).toEqual([a.id]);
      expect(await runCron(w.env)).toBe(1);
    });

    test("one in force settles it, told or not, and what comes late doesn't open it again", async () => {
      const a = await refused(), end = ended(a, Date.now()), paid = a.paid(at(-1), month(-1));
      truth.status = "canceled";
      for (const events of [[], [end], [end, end, paid], [paid, end, paid]]) {
        const order = events.map((e) => e.eventType);
        w.db.sqlite.exec("UPDATE payment_cancellations SET cancelled_at=NULL,tried_at=NULL");
        await w.deliver(...events);
        expect([order, await runCron(w.env), pending()]).toEqual([order, 0, []]);
        const asked = w.creem.calls.length;
        await w.deliver(end, paid);
        expect([order, await runCron(w.env), pending(), w.creem.calls.length]).toEqual([order, 0, [], asked]);
      }
      expect(alerts()).toEqual(["deleted_account"]);
    });

    test("a charge told while Creem is still answering is not taken as settled by that answer", async () => {
      const a = await refused(), renewed = a.paid(Date.now() + 60_000, month(0));
      let during: (() => Promise<unknown>) | undefined;
      const answer = w.creem.answer!;
      w.creem.answer = async (request) => {
        const said = await answer(request), work = during;
        during = undefined;
        await work?.();
        return said;
      };
      // Alone, and with another run that settles it before the charge comes.
      for (const work of [() => w.deliver(renewed), async () => (await finishCancellations(w.env, Date.now() + 1), await w.deliver(renewed))]) {
        w.db.sqlite.exec("UPDATE payment_cancellations SET cancelled_at=NULL,tried_at=NULL");
        Object.assign(truth, { status: "active", accepts: true });
        during = work;
        await finishCancellations(w.env);
        expect(pending()).toEqual([a.id]);
        await finishCancellations(w.env, Date.now() + 120_000);
        expect(pending()).toEqual([]);
      }
    });

    test("only Creem's clear word that it is cancelled counts: anything else is asked again, with an alert", async () => {
      const a = await refused();
      await w.deliver(ended(a, Date.now()));
      for (const status of ["active", "scheduled_cancel", "expired", "past_due", "down"]) {
        truth.status = status;
        expect([status, await runCron(w.env), pending()]).toEqual([status, 1, [a.id]]);
      }
      expect(alerts()).toEqual(["cron/finishCancellations"]);
    });
  });

  test("a checkout paid after the account was deleted is cancelled too, and an operator hears of the payment", async () => {
    const a = await subscribe(A);
    await remove(A, "a@example.test");
    // Whatever was sold: the money was taken.
    await w.deliver(a.completed(at(0)), a.paid(at(0), month(0), { productId: "prod_other" }));
    expect(pending()).toEqual([a.id]);
    expect(w.rows("SELECT subject,cause FROM alerts")).toEqual([{ subject: "payments/paid", cause: "deleted_account" }]);
    await runCron(w.env);
    expect(pending()).toEqual([]);
    expect(cancels()).toHaveLength(1);
  });

  test("Creem's own word that it is cancelled settles it, and the note goes half a year later", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(0), month(0)));
    w.creem.answer = () => new Response("", { status: 400 });
    await remove(A, "a@example.test");
    expect(pending()).toEqual([a.id]);
    await w.deliver(a.is("canceled", at(0), month(0)));
    w.creem.answer = (request) => (request.method === "GET" ? Response.json({ id: a.id, status: "canceled", current_period_end_date: new Date(at(30)).toISOString() }) : new Response("", { status: 400 }));
    await finishCancellations(w.env);
    expect(pending()).toEqual([]);
    expect(w.rows("SELECT subscription_id FROM payment_cancellations")).toHaveLength(1);
    await finishCancellations(w.env, Date.now() + 181 * DAY);
    expect(w.rows("SELECT subscription_id FROM payment_cancellations")).toEqual([]);
  });
});
