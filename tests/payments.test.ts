// FAC-176, part 2: payments against a fake Creem, from the checkout to the signed webhook and the plan it gives
// (ADR 0016). No test here can reach a network: tests/support/payments.ts refuses every host but the fake's.
import { beforeEach, describe, expect, test } from "bun:test";
import { creemSignature, creemSubscription, returnUrl, askedOf, type CreemEvent } from "../qa/video/creem-events";
import { FAKE_CREEM_ENV } from "../qa/video/fake-creem";
import { finishCancellations } from "../worker/payments";
import { makeEnv, client, runCron } from "./support/env";
import { paymentsWorker } from "./support/payments";

const DAY = 86_400_000;
/** A monthly period that starts `days` from now. */
const now = Math.floor(Date.now() / 1000) * 1000;
const month = (from: number) => ({ start: now + from * DAY, end: now + (from + 30) * DAY });
const at = (days: number) => now + days * DAY;

type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
let w: Worker, A: Awaited<ReturnType<Worker["signIn"]>>, B: typeof A;
beforeEach(async () => {
  w = await paymentsWorker();
  A = await w.signIn("a@example.test");
  B = await w.signIn("b@example.test");
});
const subscribe = async (who: typeof A, plan = "plus", options = {}) => creemSubscription(await w.checkout(who, plan), options);

describe("off", () => {
  const paths = [["GET", "/api/payments/subscription"], ["POST", "/api/payments/checkout"], ["POST", "/api/payments/events"]] as const;
  const off: Record<string, Record<string, string | undefined>> = {
    "with no configuration": Object.fromEntries(Object.keys(FAKE_CREEM_ENV).map((k) => [k, undefined])),
    ...Object.fromEntries(Object.keys(FAKE_CREEM_ENV).map((k) => [`without ${k}`, { [k]: undefined }])),
    "with a live key": { CREEM_API_KEY: "creem_live_or_any_other_prefix" },
    "with one product for both plans": { CREEM_PRODUCT_PRO: FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS },
  };
  for (const [name, overrides] of Object.entries(off))
    test(`${name}, every route answers 404 and nothing calls out`, async () => {
      const s = await paymentsWorker(overrides), who = await s.signIn("a@example.test");
      for (const [method, path] of paths) {
        const res = await s.call(path, { method, cookie: who.cookie, ...(method === "POST" ? { body: { plan: "plus" } } : {}) });
        expect([path, res.status]).toEqual([path, 404]);
      }
      expect(s.creem.calls).toEqual([]);
    });

  for (const APP_ENV of ["preview", "production"])
    test(`a deployed Worker (${APP_ENV}) has no payments, even with the whole test configuration`, async () => {
      const s = await paymentsWorker();
      const { env } = makeEnv(s.db, { ...FAKE_CREEM_ENV, APP_ENV, BETTER_AUTH_URL: "https://linklog.example", BETTER_AUTH_SECRET: "k".repeat(40), EMAIL_FROM: "Linklog <auth@linklog.example>" });
      const body = JSON.stringify({ id: "evt_1" });
      const res = await client(env, "https://linklog.example")("/api/payments/events", { rawBody: body, headers: { "creem-signature": await creemSignature(body) } });
      expect(res.status).toBe(404);
    });
});

describe("checkout", () => {
  test("asks Creem's test API for the plan's monthly product, and sends nothing that says who the user is", async () => {
    const url = await w.checkout(A, "pro");
    expect(w.creem.calls).toHaveLength(1);
    const { method, url: asked, body } = w.creem.calls[0]!;
    expect([method, asked]).toEqual(["POST", "https://test-api.creem.io/v1/checkouts"]);
    expect(body).toEqual({ product_id: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO, request_id: expect.any(String), success_url: "http://localhost:3000/settings/usage", metadata: { linklog_ref: body.request_id } });
    expect(JSON.stringify(body)).not.toMatch(new RegExp(`${A.userId}|example\\.test`));
    expect(askedOf(url).request_id).toBe(body.request_id);
  });

  test("the reference is the account's own, and stays the same in its next checkouts", async () => {
    const [first, again, other] = [askedOf(await w.checkout(A)), askedOf(await w.checkout(A, "pro")), askedOf(await w.checkout(B))];
    expect(again.request_id).toBe(first.request_id);
    expect(other.request_id).not.toBe(first.request_id);
  });

  test("takes only a paid plan: no product, price, account or period from the browser", async () => {
    for (const body of [{}, { plan: "free" }, { plan: "yearly" }, { plan: "toString" }, { plan: ["plus"] }, { plan: "plus", product_id: "prod_x" }, { plan: "plus", userId: B.userId }, { plan: "plus", period: "year" }])
      expect([body, (await w.call("/api/payments/checkout", { cookie: A.cookie, body })).status]).toEqual([body, 400]);
    expect(w.creem.calls).toEqual([]);
  });

  test("needs a session and the app's own origin", async () => {
    expect((await w.call("/api/payments/checkout", { body: { plan: "plus" } })).status).toBe(401);
    expect((await w.call("/api/payments/subscription")).status).toBe(401);
    expect((await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "plus" }, origin: "https://evil.example" })).status).toBe(403);
  });

  test("Creem down, refusing or answering without a page is a 502, with nothing given", async () => {
    for (const answer of [() => Promise.reject(new Error("down")), () => new Response("no", { status: 401 }), () => new Response("<html>"), () => Response.json({ id: "ch_1" }), () => Response.json({ checkout_url: "javascript:alert(1)" })]) {
      w.creem.answer = answer;
      const res = await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "plus" } });
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([502, "payments-unavailable"]);
    }
    expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: null });
  });

  test("coming back from the checkout gives nothing: an abandoned or unpaid one stays Free", async () => {
    const back = new URL(returnUrl(await w.checkout(A)));
    expect(back.searchParams.get("checkout_id")).toStartWith("ch_");
    for (const path of [back.pathname + back.search, `/api/payments/subscription${back.search}`]) expect((await w.call(path, { cookie: A.cookie })).status).toBe(200);
    expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: null });
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
  });

  test("a second subscription is refused while there is one at Creem, and allowed once it is cancelled", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.completed(at(0)), sub.paid(at(0), month(0)));
    const again = () => w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "pro" } });
    const refused = await again();
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([409, "already-subscribed"]);
    await w.deliver(sub.is("past_due", at(1), month(0)));
    expect((await again()).status).toBe(409);
    await w.deliver(sub.is("canceled", at(2), month(0)));
    expect((await again()).status).toBe(200);
    expect((await w.call("/api/payments/checkout", { cookie: B.cookie, body: { plan: "pro" } })).status).toBe(200);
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

  test("a payment that doesn't say what it paid for is a fault, so Creem sends it again and an admin hears of it", async () => {
    for (const dates of [{ current_period_end_date: undefined }, { current_period_end_date: "soon" }, { current_period_end_date: event.object.current_period_start_date }])
      expect((await w.send({ ...event, object: { ...event.object, ...dates } })).status).toBe(500);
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
    expect(await w.state(A)).toEqual({ plan: "free", endsAt: null, subscription: { plan: "pro", status: "active" } });
    await w.deliver(sub.is("active", at(0), month(0)));
    expect((await w.state(A)).plan).toBe("free");
    await w.deliver(sub.paid(at(0), month(0)));
    expect(await w.state(A)).toEqual({ plan: "pro", endsAt: new Date(month(0).end).toISOString(), subscription: { plan: "pro", status: "active" } });
    expect(w.planRow(A.userId)).toEqual({ plan: "pro", started_at: month(0).start, ends_at: month(0).end });
    const usage = (await (await w.call("/api/usage/summary", { cookie: A.cookie })).json()) as { plan: { id: string } };
    expect(usage.plan.id).toBe("pro");
  });

  test("a renewal moves the end and keeps the start, so the month and what was used of it go on", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-30), month(-30)), sub.paid(at(0), month(0)));
    expect(w.planRow(A.userId)).toEqual({ plan: "plus", started_at: month(-30).start, ends_at: month(0).end });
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

  test("a payment that fails gives no more time: the plan ends with the month already paid, and paying later brings it back", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-31), month(-31)), sub.is("past_due", at(-1), month(-1)), sub.is("unpaid", at(-0.5), month(-1)), sub.is("expired", at(-0.4), month(-1)));
    expect(await w.state(A)).toMatchObject({ plan: "free", endsAt: null });
    expect(w.planRow(A.userId)!.ends_at).toBe(month(-31).end);
    await w.deliver(sub.paid(at(0), month(-1)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { status: "active" } });
    expect(w.planRow(A.userId)).toMatchObject({ started_at: month(-31).start, ends_at: month(-1).end });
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

  test("a yearly or unknown product gives nothing, and an admin hears that it was paid", async () => {
    const sub = await subscribe(A);
    for (const over of [{ product: { billing_period: "every-year" } }, { productId: "prod_other" }]) await w.deliver(sub.paid(at(0), month(0), over));
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
    expect(w.rows("SELECT subject,cause,count FROM alerts")).toEqual([{ subject: "payments/paid", cause: "unknown_product", count: 2 }]);
  });

  test("a refund or a dispute, whole or partial, is written down and changes no plan while the policy is undecided", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-1), month(-1)));
    const before = [w.planRow(A.userId), await w.state(A)];
    await w.deliver(sub.refund(at(0)), sub.refund(at(0), 50), sub.dispute(at(0)));
    expect([w.planRow(A.userId), await w.state(A)]).toEqual(before);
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
  });

  test("an old event sent again by hand has a new id and time, and still can't undo a later change", async () => {
    const sub = await subscribe(A), first = sub.paid(at(-9), month(-9));
    await w.deliver(first, sub.is("update", at(-5), month(-9), { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }), sub.is("scheduled_cancel", at(-2), month(-9), { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }));
    await w.deliver({ ...first, id: "evt_resent", created_at: at(0) });
    expect(await w.state(A)).toMatchObject({ plan: "pro", subscription: { plan: "pro", status: "scheduled_cancel" } });
  });

  test("a cancelled subscription never comes back, however new the event that says so", async () => {
    const sub = await subscribe(A);
    await w.deliver(sub.paid(at(-9), month(-9)), sub.is("canceled", at(-2), month(-9)), sub.is("expired", at(-1), month(-9)), sub.is("update", at(0), month(-9), { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }));
    expect(await w.state(A)).toMatchObject({ plan: "plus", subscription: { plan: "plus", status: "canceled" } });
  });

  /** Every order of `items`. */
  const orders = <T,>(items: T[]): T[][] => (items.length < 2 ? [items] : items.flatMap((x, i) => orders(items.toSpliced(i, 1)).map((rest) => [x, ...rest])));
  const life = (sub: ReturnType<typeof creemSubscription>) => [
    sub.completed(at(-60)),
    sub.paid(at(-60), month(-60)),
    sub.is("past_due", at(-30), month(-30)),
    sub.paid(at(-29), month(-30)),
    sub.is("update", at(-20), month(-30), { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }),
    sub.is("scheduled_cancel", at(-10), month(-30), { productId: FAKE_CREEM_ENV.CREEM_PRODUCT_PRO }),
  ];
  const END = { plan: "pro", started_at: month(-60).start, ends_at: month(-30).end };

  test("every order of a subscription's events ends in the same plan", async () => {
    const url = await w.checkout(A);
    const { ref } = w.rows("SELECT ref FROM payment_accounts WHERE user_id=?", A.userId)[0]!;
    const all = orders([0, 1, 2, 3, 4, 5]);
    expect(all).toHaveLength(720);
    for (const order of all) {
      const events = life(creemSubscription(url));
      for (const table of ["user_plans", "payment_subscriptions", "payment_events"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
      for (const i of order) expect((await w.send(events[i]!)).status).toBe(200);
      expect([order, w.planRow(A.userId)]).toEqual([order, END]);
      expect(w.rows("SELECT plan,status FROM payment_subscriptions")).toEqual([{ plan: "pro", status: "scheduled_cancel" }]);
    }
    expect(ref).toBe(askedOf(url).request_id);
  }, 60_000);

  test("a payment that arrives before anything says whose it is, is asked for again and counts then", async () => {
    // The sample events carry the checkout's metadata, but no page of Creem's says that they always do.
    const sub = await subscribe(A, "plus", { metadata: false });
    const [completed, ...rest] = life(sub);
    let waiting = [...rest].reverse();
    for (const event of waiting) expect((await w.send(event)).status).toBe(event.eventType === "subscription.paid" ? 503 : 200);
    expect(w.rows("SELECT * FROM payment_events")).toEqual([]);
    await w.deliver(completed!);
    await w.deliver(...waiting.filter((e) => e.eventType === "subscription.paid"));
    expect(w.planRow(A.userId)).toEqual({ ...END, plan: "plus" });
  });

  test("with two subscriptions, the one paid for longest decides, whichever event comes last", async () => {
    const [plus, pro] = [creemSubscription(await w.checkout(A, "plus")), creemSubscription(await w.checkout(A, "pro"))];
    await w.deliver(plus.paid(at(-9), month(-9)), pro.paid(at(-2), month(-2)), plus.is("canceled", at(-1), month(-9)));
    expect(w.planRow(A.userId)).toEqual({ plan: "pro", started_at: month(-9).start, ends_at: month(-2).end });
  });
});

describe("whose subscription it is", () => {
  test("a payment changes only the account whose checkout it was", async () => {
    const [a, b] = [await subscribe(A), await subscribe(B, "pro")];
    await w.deliver(a.paid(at(0), month(0)));
    expect(await w.state(B)).toEqual({ plan: "free", endsAt: null, subscription: null });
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
    for (const metadata of [{ userId: B.userId }, { linklog_ref: B.userId }, { linklog_ref: { $ne: null } }]) await w.send({ ...event, id: crypto.randomUUID(), object: { ...event.object, metadata } });
    expect(w.rows("SELECT * FROM user_plans")).toEqual([]);
  });

  test("what the user reads has no id of the provider's, and the database no email, name or country of the buyer's", async () => {
    const sub = await subscribe(A), events = [sub.completed(at(0)), sub.paid(at(0), month(0)), sub.refund(at(0))];
    await w.deliver(...events);
    expect(JSON.stringify(await w.state(A))).not.toMatch(/sub_|cust_|evt_|ch_|prod_/);
    const stored = JSON.stringify(["payment_accounts", "payment_subscriptions", "payment_events", "payment_cancellations", "user_plans"].map((t) => w.rows(`SELECT * FROM ${t}`)));
    expect(stored).not.toMatch(/buyer@|cust_|tran_|"AR"|121/);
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
    expect(cancels()).toEqual([{ method: "POST", url: `https://test-api.creem.io/v1/subscriptions/${a.id}/cancel`, body: { mode: "immediate" } }]);
    expect(pending()).toEqual([]);
    for (const table of ["payment_accounts", "payment_subscriptions", "payment_events", "user_plans"]) expect([table, w.rows(`SELECT user_id FROM ${table}`)]).toEqual([table, [{ user_id: B.userId }]]);
  });

  test("one already cancelled is not cancelled again", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(0), month(0)), a.is("canceled", at(1), month(0)));
    await remove(A, "a@example.test");
    expect(cancels()).toEqual([]);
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
    w.creem.answer = () => answers.shift()!;
    await expect(finishCancellations(w.env)).rejects.toThrow("500");
    expect(pending()).toEqual(["sub_1"]);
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
    await w.deliver(a.paid(at(0), month(0)), a.completed(at(-30)), a.is("canceled", at(0), month(0)), a.refund(at(0)));
    for (const table of ["payment_accounts", "payment_subscriptions", "payment_events", "user_plans"]) expect(w.rows(`SELECT * FROM ${table}`)).toEqual([]);
    // Cancelled already: a late event doesn't ask for it again.
    await runCron(w.env);
    expect(cancels()).toHaveLength(calls);
  });

  test("a checkout paid after the account was deleted is cancelled too, and an admin hears of the payment", async () => {
    const a = await subscribe(A);
    await remove(A, "a@example.test");
    await w.deliver(a.completed(at(0)), a.paid(at(0), month(0)));
    expect(pending()).toEqual([a.id]);
    expect(w.rows("SELECT subject,cause FROM alerts")).toEqual([{ subject: "payments/paid", cause: "deleted_account" }]);
    await runCron(w.env);
    expect(pending()).toEqual([]);
    expect(cancels()).toHaveLength(1);
  });

  test("Creem's own word that it is cancelled settles it, and the note goes days later", async () => {
    const a = await subscribe(A);
    await w.deliver(a.paid(at(0), month(0)));
    w.creem.answer = () => new Response("", { status: 400 });
    await remove(A, "a@example.test");
    expect(pending()).toEqual([a.id]);
    await w.deliver(a.is("canceled", at(0), month(0)));
    expect(pending()).toEqual([]);
    await finishCancellations(w.env);
    expect(w.rows("SELECT subscription_id FROM payment_cancellations")).toHaveLength(1);
    await finishCancellations(w.env, Date.now() + 8 * DAY);
    expect(w.rows("SELECT subscription_id FROM payment_cancellations")).toEqual([]);
  });
});
