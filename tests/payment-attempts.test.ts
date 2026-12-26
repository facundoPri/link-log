// FAC-176: one account, one payment at a time. Whatever the user does while Creem hasn't confirmed a payment (wait, reload,
// choose again, choose the other plan, use another tab), there is never a second page to pay on.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { askedOf, creemSubscription } from "../qa/video/creem-events";
import { fakeCreem } from "../qa/video/fake-creem";
import { runCron } from "./support/env";
import { paymentsWorker, unseal } from "./support/payments";

const DAY = 86_400_000;
type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
let w: Worker, A: Awaited<ReturnType<Worker["signIn"]>>, B: typeof A;
afterEach(() => {
  unseal();
  setSystemTime();
});
beforeEach(async () => {
  w = await paymentsWorker();
  A = await w.signIn("a@example.test");
  B = await w.signIn("b@example.test");
});
const from = (start: number) => ({ start, end: start + 30 * DAY });
type Answer = { status: number; url?: string; code?: string; error?: string };
/** Asks to pay for `plan`, as any tab would. */
const choose = async (plan = "plus", who = A): Promise<Answer> => {
  const res = await w.call("/api/payments/checkout", { cookie: who.cookie, body: { plan } });
  return { status: res.status, ...((await res.json()) as object) };
};
const check = async (who = A) => (await w.call("/api/payments/check", { cookie: who.cookie, body: {} })).status;
const FREE = { plan: "free", endsAt: null, subscription: null };

/** The checkouts asked of Creem: a page nobody was given can't be paid. */
const created = () => w.creem.calls.filter((c) => c.method === "POST" && c.url.endsWith("/checkouts")).length;

describe("a payment Creem hasn't confirmed", () => {
  test("paid, more than a minute without an event, and tried again: there is no second page, for either plan", async () => {
    const url = await w.checkout(A);
    w.paidAt(url, creemSubscription(url));
    setSystemTime(new Date(Date.now() + 61_000));
    for (const plan of ["plus", "pro"]) expect(await choose(plan)).toMatchObject({ status: 409 });
    expect(created()).toBe(1);
  });

  test("still being processed: no page either, and the page is told that it is on its way", async () => {
    const url = await w.checkout(A);
    w.becomes(url, "processing");
    for (const plan of ["plus", "pro"]) expect(await choose(plan)).toMatchObject({ status: 409, code: "payment-pending" });
    expect(await w.state(A)).toEqual({ ...FREE, checkout: { plan: "plus", every: "month", open: false } });
    // The card was declined after all: the same page can be paid.
    w.becomes(url, "pending");
    expect(await choose()).toEqual({ status: 200, url });
    expect(await w.state(A)).toMatchObject({ checkout: { plan: "plus", every: "month", open: true } });
  });

  test("checking asks Creem: a paid one shows its subscription at once, and gives no plan until the signed event", async () => {
    const url = await w.checkout(A, "pro"), sub = creemSubscription(url), start = Date.now();
    expect(await w.state(A)).toEqual({ ...FREE, checkout: { plan: "pro", every: "month", open: true } });
    w.paidAt(url, sub);
    expect([await check(), await check()]).toEqual([200, 200]);
    expect(w.creem.calls.at(-1)).toMatchObject({ method: "GET", url: `https://test-api.creem.io/v1/checkouts?checkout_id=${askedOf(url).checkoutId}` });
    expect(w.creem.inits.at(-1)).toEqual({ redirect: "manual", limited: true });
    const waiting = { ...FREE, subscription: { plan: "pro", every: "month", status: "active" }, checkout: { plan: "pro", every: "month", open: false }, renewal: { every: "month", at: null } };
    expect(await w.state(A)).toEqual(waiting);
    // The events come late, in any order, and count once.
    await w.deliver(sub.paid(start, from(start)), sub.completed(start), sub.paid(start, from(start)));
    const endsAt = new Date(from(start).end).toISOString();
    expect(await w.state(A)).toEqual({ plan: "pro", endsAt, subscription: { plan: "pro", every: "month", status: "active" }, checkout: null, renewal: { every: "month", at: endsAt } });
    expect(w.rows("SELECT id FROM payment_subscriptions")).toEqual([{ id: sub.id }]);
  });

  test("a subscription cancelled before its payment is reported can't be bought again: that month was paid", async () => {
    const url = await w.checkout(A), sub = creemSubscription(url), start = Date.now();
    w.paidAt(url, sub);
    await check();
    expect((await w.call("/api/payments/cancel", { cookie: A.cookie, body: {} })).status).toBe(200);
    await w.deliver(sub.is("canceled", start + 1, from(start)));
    expect(await w.state(A)).toMatchObject({ ...FREE, subscription: { status: "canceled" }, checkout: { plan: "plus", every: "month", open: false } });
    expect(await choose("pro")).toMatchObject({ status: 409, code: "payment-pending" });
    await w.deliver(sub.paid(start, from(start)));
    expect(await w.state(A)).toMatchObject({ plan: "plus", checkout: null });
    expect(await choose("pro")).toMatchObject({ status: 409, code: "already-subscribed" });
    expect(created()).toBe(1);
  });

  test("an operator hears of one that stays unconfirmed, from the cron alone", async () => {
    const url = await w.checkout(A), unpaid = await w.checkout(B);
    w.paidAt(url, creemSubscription(url));
    const alerts = () => w.rows("SELECT cause FROM alerts WHERE subject='payments/event'");
    await check();
    await runCron(w.env);
    expect(alerts()).toEqual([]);
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    await runCron(w.env);
    expect(alerts()).toEqual([{ cause: "unconfirmed" }]);
    expect(w.creem.checkouts.get(askedOf(unpaid).checkoutId)!.status).toBe("pending");
  });

  test("news that comes while Creem is being asked is not undone by its older answer", async () => {
    for (const [who, stale] of [[A, "pending"], [B, "expired"]] as const) {
      const url = await w.checkout(who), sub = creemSubscription(url);
      w.creem.answer = async () => {
        await w.deliver(sub.completed(Date.now()));
        return Response.json({ ...w.creem.checkouts.get(askedOf(url).checkoutId)!, status: stale });
      };
      expect(await check(who)).toBe(200);
      w.creem.answer = undefined;
      expect(await w.state(who)).toMatchObject({ subscription: { status: "active" }, checkout: { open: false } });
    }
  });

  test("the account is the one whose page it is, even if Creem's answer carries no reference", async () => {
    const url = await w.checkout(A), sub = creemSubscription(url);
    w.paidAt(url, sub);
    w.becomes(url, "completed", { metadata: undefined, request_id: undefined });
    await check();
    expect(await w.state(A)).toMatchObject({ subscription: { status: "active" } });
  });
});

describe("a payment page left behind", () => {
  test("abandoned or declined: the same page is given back, from any tab, however long after", async () => {
    const url = await w.checkout(A);
    setSystemTime(new Date(Date.now() + 5 * DAY));
    expect([await choose(), await choose()]).toEqual([{ status: 200, url }, { status: 200, url }]);
    expect(await check()).toBe(200);
    expect(await w.state(A)).toEqual({ ...FREE, checkout: { plan: "plus", every: "month", open: true } });
    expect(created()).toBe(1);
  });

  test("the other plan waits while that page can be paid, and is sold once Creem says it expired", async () => {
    const url = await w.checkout(A);
    const refused = await choose("pro");
    expect(refused).toMatchObject({ status: 409, code: "checkout-open" });
    expect(refused.error).toContain("Plus");
    w.becomes(url, "expired");
    const next = await choose("pro");
    expect([next.status, askedOf(next.url!).checkoutId === askedOf(url).checkoutId]).toEqual([200, false]);
    expect(await w.state(A)).toEqual({ ...FREE, checkout: { plan: "pro", every: "month", open: true } });
  });

  test("Creem doesn't have to say its address again", async () => {
    const url = await w.checkout(A);
    w.becomes(url, "pending", { checkout_url: undefined });
    expect(await check()).toBe(200);
    expect(await choose()).toEqual({ status: 200, url });
  });

  test("checking one that expired forgets it", async () => {
    w.becomes(await w.checkout(A), "expired");
    await check();
    expect(await w.state(A)).toEqual({ ...FREE, checkout: null });
  });

  test("its plan can be bought again when the paid month ends, whichever events arrived", async () => {
    const start = Date.now() - 31 * DAY;
    setSystemTime(new Date(start));
    const url = await w.checkout(A), sub = creemSubscription(url);
    w.paidAt(url, sub);
    // Only the payment's own event: nothing said which checkout it was from.
    await w.deliver(sub.paid(start, from(start)), sub.is("canceled", start + 1, from(start)));
    expect(await choose()).toMatchObject({ status: 409, code: "already-subscribed" });
    setSystemTime();
    const again = await choose("pro");
    expect([again.status, again.url === url]).toEqual([200, false]);
    const second = creemSubscription(again.url!), then = Date.now();
    w.paidAt(again.url!, second);
    // The first one's events, sent again late, say nothing of the second.
    await w.deliver(sub.completed(start), sub.is("canceled", start + 2, from(start)));
    expect(await choose("pro")).toMatchObject({ status: 409 });
    await w.deliver(second.paid(then, from(then)), second.completed(then));
    expect(await w.state(A)).toMatchObject({ plan: "pro", checkout: null });
  });
});

describe("at once", () => {
  /** Creem answers the first `n` that ask for a page only when all of them have asked: none knows of another's. */
  const together = (n: number) => {
    let waiting = 0, go = () => {};
    const all = new Promise<void>((resolve) => (go = resolve));
    w.creem.answer = async (request) => {
      if (request.method === "POST" && ++waiting <= n) {
        if (waiting === n) go();
        await all;
      }
      return fakeCreem(request, w.creem.checkouts);
    };
  };

  test("two requests for the same plan get the same page", async () => {
    together(3);
    const answers = await Promise.all([choose(), choose(), choose()]);
    expect(created()).toBe(3);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(new Set(answers.map((a) => a.url)).size).toBe(1);
  });

  test("two plans at once: one page, and the other is refused", async () => {
    together(2);
    const answers = await Promise.all([choose("plus"), choose("pro")]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)!.code).toBe("checkout-open");
  });

  test("the same when the page before had expired", async () => {
    w.becomes(await w.checkout(A), "expired");
    together(3);
    const answers = await Promise.all([choose("plus"), choose("pro"), choose("plus")]), urls = answers.flatMap((a) => a.url ?? []);
    expect([urls.length > 0, new Set(urls).size]).toEqual([true, 1]);
  });

  test("a request held up while another tab opened, paid and was confirmed gets no page", async () => {
    let first = true;
    w.creem.answer = async (request) => {
      const answer = await fakeCreem(request, w.creem.checkouts);
      if (!first) return answer;
      first = false;
      const url = await w.checkout(A, "pro"), sub = creemSubscription(url), start = Date.now();
      w.paidAt(url, sub);
      await w.deliver(sub.completed(start), sub.paid(start, from(start)));
      return answer;
    };
    expect(await choose("plus")).toMatchObject({ status: 409, code: "already-subscribed" });
    expect(await w.state(A)).toMatchObject({ plan: "pro", checkout: null });
  });
});

describe("when Creem's answer is lost", () => {
  test("opening the page: nobody was given it, so the next try opens one", async () => {
    w.creem.answer = () => { throw new TypeError("connection lost"); };
    expect(await choose()).toMatchObject({ status: 502 });
    expect(await w.state(A)).toEqual({ ...FREE, checkout: null });
    w.creem.answer = undefined;
    expect(await choose()).toMatchObject({ status: 200 });
  });

  test("Linklog's own answer lost: the next try gets the same page", async () => {
    await choose();
    const [only] = [...w.creem.checkouts.values()];
    expect(await choose()).toEqual({ status: 200, url: only!.checkout_url });
  });

  test("asking about one: down, unknown, unreadable or another one's is not a proof that nothing was charged", async () => {
    const url = await w.checkout(A), { checkoutId } = askedOf(url), known = w.creem.checkouts.get(checkoutId)!;
    const answers = [
      () => { throw new TypeError("connection lost"); },
      () => new Response("no", { status: 500 }),
      () => Response.json({ message: ["Checkout not found."] }, { status: 404 }),
      () => new Response("<html>"),
      () => Response.json({ ...known, status: "something-new" }),
      () => Response.json({ ...known, id: "ch_other", status: "expired" }),
    ];
    for (const answer of answers) {
      w.creem.answer = answer;
      expect([(await choose()).status, await check()]).toEqual([502, 502]);
      expect(await w.state(A)).toEqual({ ...FREE, checkout: { plan: "plus", every: "month", open: true } });
    }
    w.creem.answer = undefined;
    expect(await choose()).toEqual({ status: 200, url });
    expect(created()).toBe(1);
  });
});

describe("whose it is", () => {
  test("one account's payment neither shows in another nor holds it up", async () => {
    const url = await w.checkout(A), theirs = await choose("pro", B);
    expect([theirs.status, theirs.url === url]).toEqual([200, false]);
    w.paidAt(url, creemSubscription(url));
    await check(B);
    expect(await w.state(B)).toEqual({ ...FREE, checkout: { plan: "pro", every: "month", open: true } });
    expect(await w.state(A)).toEqual({ ...FREE, checkout: { plan: "plus", every: "month", open: true } });
  });

  test("checking takes nothing from the browser, and with nothing open asks Creem nothing", async () => {
    expect((await w.call("/api/payments/check", { cookie: A.cookie, body: { checkout_id: "ch_1" } })).status).toBe(400);
    expect((await w.call("/api/payments/check", { body: {} })).status).toBe(401);
    expect(await check()).toBe(200);
    expect(w.creem.calls).toEqual([]);
  });

  test("deleting the account forgets it", async () => {
    await w.checkout(A);
    w.db.sqlite.query(`DELETE FROM "user" WHERE id=?`).run(A.userId);
    expect(w.rows("SELECT * FROM payment_checkouts")).toEqual([]);
  });
});
