// A part of a payment given back, or the whole of one of two for the same time (ADR 0016), with the clock moved by hand: the plan,
// its renewal and the limits stay as they were. Before a payment given back whole takes anything away, Creem's list of payments
// has to say that no other one is left.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { creemSubscription, customerOf, type CreemEvent } from "../qa/video/creem-events";
import { fakeCreem, type FakeCharge } from "../qa/video/fake-creem";
import { deleteRows } from "../worker/delete-account";
import { addMonths, GRACE_MS } from "../worker/plans";
import type { PayEvery } from "../src/types";
import { runCron } from "./support/env";
import { orders, paymentsWorker, unseal } from "./support/payments";
import { stock, use } from "./support/plan";

const HOUR = 3_600_000, DAY = 24 * HOUR, START = Date.parse("2026-01-10T10:30:00.000Z"), NOW = START + 9 * DAY;
type Worker = Awaited<ReturnType<typeof paymentsWorker>>;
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
const travel = (ms: number) => {
  setSystemTime(new Date(ms));
  w.db.sqlite.query("UPDATE session SET expiresAt=?").run(iso(ms + DAY));
};
const paidFrom = (start: number, every: PayEvery = "month"): Period => ({ start, end: addMonths(start, every === "year" ? 12 : 1) });
const buy = async (plan: Plan = "plus", every: PayEvery = "month") => {
  const url = await w.checkout(A, plan, every), sub = creemSubscription(url);
  w.paidAt(url, sub);
  return { sub, period: paidFrom(START, every) };
};
const paid = async (plan: Plan = "plus", every: PayEvery = "month") => {
  const { sub, period } = await buy(plan, every);
  await w.deliver(sub.completed(START), sub.paid(START, period));
  travel(NOW);
  return { sub, period };
};
const TWICE = { transaction: "tran_twice" };
/** The same time, charged twice. */
const paidTwice = async (plan: Plan = "plus", every: PayEvery = "month") => {
  const { sub, period } = await paid(plan, every);
  await w.deliver(sub.paid(START + HOUR, period, TWICE));
  w.db.sqlite.exec("DELETE FROM alerts");
  return { sub, period };
};
const state = () => w.state(A) as Promise<Awaited<ReturnType<Worker["state"]>> & { refunded?: true; renewsAt?: string | null }>;
const usage = async () => ((await (await w.call("/api/usage/summary", { cookie: A.cookie })).json()) as { plan: { id: string; resetsAt: string; limits: { meter: string; used: number; max: number }[] } }).plan;
/** What a refund like these must leave as it was: all but the line that tells of it. */
const kept = async () => {
  const { refund: _, ...rest } = await state();
  return { ...rest, usage: await usage(), row: w.rows("SELECT * FROM user_plans"), links: w.rows("SELECT count(*) n FROM links WHERE user_id=?", A.userId), creem: [...w.told.values()].map((s) => s.status) };
};
const refund = async () => (await state()).refund;
const cancels = () => w.creem.calls.filter((c) => c.url.endsWith("/cancel"));
const looks = () => w.creem.calls.filter((c) => c.url.includes("/transactions/search"));
const waiting = () => w.rows("SELECT subscription_id FROM payment_cancellations WHERE cancelled_at IS NULL").length;
const alerts = () => w.rows("SELECT subject,cause FROM alerts ORDER BY subject,cause").map((r) => `${r.subject} ${r.cause}`);
const again = (event: CreemEvent, sent = Date.now()): CreemEvent => ({ ...event, id: `evt_${crypto.randomUUID()}`, created_at: sent });
const ask = async () => ((await (await w.call("/api/payments/checkout", { cookie: A.cookie, body: { plan: "plus" } })).json()) as { code?: string }).code;
/** Creem answers the list of payments with `list`, and everything else as always. */
const lists = (list: (request: Request) => Response | Promise<Response>) => void (w.creem.answer = (request) =>
  request.url.includes("/transactions/search") ? list(request) : fakeCreem(request, w.creem.checkouts, { get: (id) => w.told.get(id), charges: w.listed, cancelled: (id) => void (w.told.get(id)!.status = "canceled") }));
const answers = (items: FakeCharge[], pagination: object = {}) => lists(() => Response.json({ items, pagination: { total_records: items.length, total_pages: 1, current_page: 1, next_page: null, prev_page: null, ...pagination } }));

describe("a part of the payment", () => {
  for (const plan of ["plus", "pro"] as const)
    for (const every of ["month", "year"] as const)
      test(`${plan} by the ${every}: nothing changes, and it is told`, async () => {
        const { sub, period } = await paid(plan, every);
        stock(w.db.sqlite, A.userId, 1200);
        use(w.db.sqlite, A.userId, "links", 7);
        const before = await kept(), part = sub.refund(NOW, period, { amount: 100 });
        expect(before).toMatchObject({ plan, endsAt: iso(period.end), subscription: { status: "active" }, creem: ["active"] });
        await w.deliver(part, part, again(part), sub.paid(START, period));
        expect([await kept(), await refund()]).toEqual([before, { at: iso(NOW), kind: "part" }]);
        // Another part: the newest is told, whichever comes last.
        travel(NOW + 2 * DAY);
        await w.deliver(sub.refund(NOW + DAY, period, { amount: 300 }), again(part));
        expect([await refund(), cancels(), looks(), waiting(), alerts().filter((a) => a.includes("refund")), await ask()]).toEqual([{ at: iso(NOW + DAY), kind: "part" }, [], [], 0, [], "already-subscribed"]);
        expect(await kept()).toEqual(before);
      });

  test("of a renewal charged before it starts: it is told once it does", async () => {
    const { sub, period } = await paid(), next = paidFrom(period.end), early = next.start - HOUR;
    travel(early);
    await w.deliver(sub.paid(early, next, { transaction: "tran_next" }), sub.refund(early, next, { transaction: "tran_next", amount: 100 }));
    expect(await refund()).toBeUndefined();
    travel(next.start + HOUR);
    expect(await refund()).toEqual({ at: iso(early), kind: "part" });
  });

  for (const dated of [true, false])
    test(`of another payment that nobody told of, ${dated ? "with" : "without"} its dates: an operator hears, and until its event comes nothing else is sold`, async () => {
      const { sub, period } = await paid(), other = sub.paid(START + HOUR, period, TWICE), part = sub.refund(NOW, period, { ...TWICE, amount: 1 });
      w.tell(other);
      w.tell(part);
      const { period_start: _, period_end: __, ...undated } = part.object.transaction;
      await w.send(dated ? part : { ...part, object: { ...part.object, transaction: undated } });
      w.db.sqlite.exec("DELETE FROM alerts");
      travel(NOW + HOUR);
      await runCron(w.env);
      expect(alerts()).toEqual(["payments/event untold_payment"]);
      // All over, and the time known here ended.
      w.tell(sub.is("canceled", NOW + HOUR, period));
      await w.send(sub.is("canceled", NOW + HOUR, period));
      travel(period.end + HOUR);
      expect([(await state()).plan, await ask()]).toEqual(["free", "not-over"]);
      await w.deliver(other);
      expect(await ask()).toBeUndefined();
    });

  test("told before its payment", async () => {
    const { sub, period } = await buy();
    await w.deliver(sub.completed(START), sub.refund(START + HOUR, period, { amount: 100 }), sub.paid(START, period));
    expect([(await state()).plan, await refund(), cancels()]).toEqual(["plus", { at: iso(START + HOUR), kind: "part" }, []]);
  });

  test("of one that had cancelled: it still ends then, and isn't brought back", async () => {
    const { sub, period } = await paid();
    await w.deliver(sub.is("scheduled_cancel", NOW, period));
    const before = await kept();
    await w.deliver(sub.refund(NOW + HOUR, period, { amount: 100 }));
    expect([await kept(), (await refund())!.kind]).toEqual([before, "part"]);
    travel(period.end + HOUR);
    await w.deliver(sub.is("canceled", period.end, period));
    expect([(await state()).plan, await refund()]).toEqual(["free", undefined]);
  });

  test("its renewal goes on, with the next period and its 72 hours, and the line goes", async () => {
    const { sub, period } = await paid(), next = paidFrom(period.end);
    await w.deliver(sub.refund(NOW, period, { amount: 100 }));
    travel(period.end + HOUR);
    await w.deliver(sub.is("past_due", period.end + 1000, period));
    expect((await state()).grace?.until).toBe(iso(period.end + GRACE_MS));
    await w.deliver(sub.paid(period.end + HOUR, next));
    expect(await state()).toMatchObject({ plan: "plus", endsAt: iso(next.end) });
    expect(await refund()).toBeUndefined();
    // Told again, or a late one of the month before: nothing of this one.
    await w.deliver(sub.refund(period.end + HOUR, period, { amount: 200 }));
    expect([await refund(), cancels()]).toEqual([undefined, []]);
  });

  test("parts that make the whole: it is then a payment given back, and the account goes to Free", async () => {
    const { sub, period } = await paid("plus", "year");
    await w.deliver(sub.refund(NOW, period, { amount: 1000 }));
    expect([(await state()).plan, cancels().length]).toEqual(["plus", 0]);
    const whole = sub.refund(NOW + HOUR, period);
    await w.deliver(whole, again(sub.refund(NOW, period, { amount: 1000 })));
    expect([await state(), cancels().length]).toEqual([expect.objectContaining({ plan: "free", refunded: true }), 1]);
    expect(await refund()).toBeUndefined();
  });
});

describe("one of two payments for the same time", () => {
  for (const plan of ["plus", "pro"] as const)
    for (const every of ["month", "year"] as const)
      test(`${plan} by the ${every}: nothing changes, and it is told`, async () => {
        const { sub, period } = await paidTwice(plan, every);
        stock(w.db.sqlite, A.userId, 1200);
        use(w.db.sqlite, A.userId, "links", 7);
        const before = await kept(), back = sub.refund(NOW, period, TWICE);
        await w.deliver(back, again(back), again(sub.paid(START + HOUR, period, TWICE)), again(sub.paid(START, period)), sub.is("update", NOW + 1000, period));
        expect([await kept(), await refund(), cancels(), waiting(), await ask()]).toEqual([before, { at: iso(NOW), kind: "one" }, [], 0, "already-subscribed"]);
      });

  for (const back of ["first", "second"] as const)
    for (const last of ["first", "second"] as const)
      test(`the ${back} given back, in every order, where Creem names the ${last} as the last: never cancelled, never on Free once paid`, async () => {
        const { sub, period } = await buy("plus", "year"), at = START + 2 * HOUR;
        const events = { first: sub.paid(START, period), second: sub.paid(START + HOUR, period, TWICE), refund: sub.refund(at, period, back === "second" ? TWICE : {}) };
        travel(START + 3 * HOUR);
        for (const order of orders(["first", "second", "refund"] as const)) {
          for (const table of ["user_plans", "payment_subscriptions", "payment_events", "payment_charges", "payment_cancellations", "alerts"]) w.db.sqlite.exec(`DELETE FROM ${table}`);
          w.told.clear();
          w.charges.clear();
          w.creem.calls.length = 0;
          for (const one of last === "first" ? (["second", "first"] as const) : (["first", "second"] as const)) w.tell(events[one]);
          w.tell(events.refund);
          let known = false;
          for (const name of order) {
            expect((await w.send(events[name])).status).toBe(200);
            known ||= name !== "refund";
            expect([order, name, (await state()).plan, cancels().length]).toEqual([order, name, known ? "plus" : "free", 0]);
          }
          for (const event of Object.values(events)) expect((await w.send(again(event))).status).toBe(200);
          await runCron(w.env);
          expect([order, await state(), cancels(), waiting(), w.told.get(sub.id)!.status]).toEqual([order, expect.objectContaining({ plan: "plus", endsAt: iso(period.end), refund: { at: iso(at), kind: "one" }, subscription: { plan: "plus", every: "year", status: "active" } }), [], 0, "active"]);
        }
      }, 60_000);

  test("the other one wasn't told yet: Creem's list says it, and an operator hears if it never comes", async () => {
    const { sub, period } = await paid(), other = sub.paid(START + HOUR, period, TWICE);
    w.tell(other);
    const before = await kept();
    await w.deliver(sub.refund(NOW, period));
    expect([await kept(), await refund(), cancels(), waiting(), await runCron(w.env), alerts()]).toEqual([before, { at: iso(NOW), kind: "one" }, [], 0, 0, []]);
    travel(NOW + HOUR);
    await runCron(w.env);
    expect(alerts()).toEqual(["payments/event untold_payment"]);
    w.db.sqlite.exec("DELETE FROM alerts");
    await w.deliver(other);
    await runCron(w.env);
    expect([await kept(), alerts().filter((a) => a.includes("untold"))]).toEqual([before, []]);
  });

  test("the payment came without its id, and the refund with one: they can't be told to be the same, so nothing changes and no other payment is made up", async () => {
    const { sub, period } = await buy(), payment = sub.paid(START, period);
    await w.deliver({ ...payment, object: { ...payment.object, last_transaction: undefined } });
    travel(NOW);
    const before = await kept();
    await w.deliver(sub.refund(NOW, period));
    expect([await kept(), await refund(), cancels(), alerts()]).toEqual([before, { at: iso(NOW), kind: "unmatched" }, [], ["payments/refund unknown_payment"]]);
    // Another one with its id does keep it.
    await w.deliver(sub.paid(NOW, period, TWICE));
    expect(await refund()).toEqual({ at: iso(NOW), kind: "one" });
  });

  test("of two subscriptions, the one given back takes its plan away: nothing says that the plan is the same", async () => {
    const page = await w.checkout(A, "plus", "year");
    w.becomes(page, "expired");
    const plus = creemSubscription(page), pro = creemSubscription(await w.checkout(A, "pro", "year")), year = paidFrom(START, "year");
    await w.deliver(plus.paid(START, year), pro.paid(START, year));
    travel(NOW);
    expect((await state()).plan).toBe("pro");
    await w.deliver(pro.refund(NOW, year));
    expect([(await state()).plan, await refund(), cancels().length]).toEqual(["plus", undefined, 1]);
  });

  test("both given back: Free, and it stops", async () => {
    const { sub, period } = await paidTwice();
    await w.deliver(sub.refund(NOW, period, TWICE), sub.refund(NOW + HOUR, period));
    expect([await state(), cancels().length]).toEqual([expect.objectContaining({ plan: "free", refunded: true }), 1]);
    expect(await refund()).toBeUndefined();
  });

  test("one whole and a part of the other: nothing changes, told or not that the other was paid", async () => {
    const { sub, period } = await paid(), before = await kept();
    await w.deliver(sub.refund(NOW, period, { ...TWICE, amount: 100 }), sub.refund(NOW + HOUR, period));
    expect([await kept(), (await refund())!.kind, cancels()]).toEqual([before, "one", []]);
  });

  test("the same payment told twice is one payment: given back, the account goes to Free", async () => {
    const { sub, period } = await paid();
    await w.deliver(again(sub.paid(START, period)), sub.paid(START + HOUR, period), sub.refund(NOW, period));
    expect([await state(), cancels().length]).toEqual([expect.objectContaining({ plan: "free", refunded: true }), 1]);
  });

  test("of one that had cancelled: it still ends then, and isn't brought back", async () => {
    const { sub, period } = await paidTwice();
    await w.deliver(sub.is("scheduled_cancel", NOW, period));
    const before = await kept();
    await w.deliver(sub.refund(NOW + HOUR, period, TWICE));
    expect([await kept(), cancels(), (await refund())!.kind]).toEqual([before, [], "one"]);
  });

  test("once it was all over at Creem: the time paid stays, and nothing else is sold", async () => {
    const { sub, period } = await paid("plus", "year");
    w.tell(sub.paid(START + HOUR, period, TWICE));
    await w.deliver(sub.is("canceled", NOW, period));
    const before = await kept();
    await w.deliver(sub.refund(NOW + HOUR, period));
    expect([await kept(), await ask(), cancels(), waiting()]).toEqual([before, "already-subscribed", [], 0]);
  });
});

describe("asking Creem for the payments before anything is taken away", () => {
  test("a payment given back whole, alone: the list is asked for, by customer, and then it is Free", async () => {
    const { sub, period } = await paid();
    await w.deliver(sub.refund(NOW, period));
    expect(looks().map((c) => new URL(c.url).search)).toEqual([`?customer_id=${customerOf(sub.id)}&page_number=1`]);
    expect([(await state()).plan, cancels().length, JSON.stringify(w.rows("SELECT * FROM payment_charges"))]).toEqual(["free", 1, expect.not.stringContaining("cust_")]);
  });

  /** Payments of other years, and of another subscription of the same person. */
  const history = (n: number, over: object = {}): FakeCharge[] => Array.from({ length: n }, (_, i) => ({ id: `tran_old${i}`, type: "invoice", status: "paid", subscription: "sub_before", period_start: START - (i + 2) * 31 * DAY, period_end: START - (i + 1) * 31 * DAY, ...over }));
  const past = (sub: { id: string }) => history(25, { customer: customerOf(sub.id) }).forEach((c) => w.charges.set(c.id, c));

  for (const other of [false, true])
    test(`every page is read: another payment on the last one ${other ? "keeps the plan" : "isn't there, so it is Free"}`, async () => {
      const { sub, period } = await paid();
      // The oldest comes last.
      const mine = [...w.charges.values()];
      w.charges.clear();
      if (other) w.charges.set("tran_twice", { ...mine[0]!, id: "tran_twice" });
      past(sub);
      mine.forEach((c) => w.charges.set(c.id, c));
      await w.deliver(sub.refund(NOW, period));
      expect([(await state()).plan, looks().length, cancels().length]).toEqual(other ? ["plus", 3, 0] : ["free", 3, 1]);
    });

  const mine = (sub: { id: string }, period: Period, over: object = {}): FakeCharge => ({ id: `tran_${sub.id.slice(4)}${period.start}`, type: "invoice", status: "refunded", subscription: sub.id, period_start: period.start, period_end: period.end, ...over });
  const broken: Record<string, (sub: { id: string }, period: Period) => void> = {
    "an error": () => lists(() => new Response("", { status: 500 })),
    "it isn't found": () => lists(() => new Response("", { status: 404 })),
    "no answer": () => lists(() => Promise.reject(new Error("timeout"))),
    "something else": () => lists(() => new Response("<html>")),
    "no list": () => lists(() => Response.json({ pagination: { total_records: 1, total_pages: 1, current_page: 1, next_page: null, prev_page: null } })),
    "no pages": (sub, period) => lists(() => Response.json({ items: [mine(sub, period)] })),
    "nothing": () => answers([]),
    "fewer than it says": (sub, period) => answers([mine(sub, period)], { total_records: 2 }),
    "the same one twice": (sub, period) => answers([mine(sub, period), mine(sub, period)]),
    "another page than asked for": (sub, period) => answers([mine(sub, period)], { current_page: 2 }),
    "pages that go round": (sub, period) => answers([mine(sub, period)], { total_records: 2, total_pages: 2, next_page: 1 }),
    "an error with a list": (sub, period) => lists(() => Response.json({ items: [mine(sub, period)], pagination: { total_records: 1, total_pages: 1, current_page: 1, next_page: null, prev_page: null } }, { status: 500 })),
    "more pages, and no next one": (sub, period) => answers([mine(sub, period)], { total_pages: 2 }),
    "no word of how many pages": (sub, period) => answers([mine(sub, period)], { total_pages: undefined }),
    "a next page that skips one": (sub, period) => lists((request) => { const page = Number(new URL(request.url).searchParams.get("page_number")); return Response.json({ items: page === 1 ? [mine(sub, period)] : [], pagination: { total_records: 1, total_pages: 3, current_page: page, next_page: page === 1 ? 3 : null, prev_page: null } }); }),
    "a list that gets shorter between pages": (sub, period) => lists((request) => { const page = Number(new URL(request.url).searchParams.get("page_number")); return Response.json({ items: page === 1 ? [mine(sub, period)] : history(1), pagination: { total_records: 4 - page, total_pages: 2, current_page: page, next_page: page === 1 ? 2 : null, prev_page: null } }); }),
    "a page that says there are fewer": (sub, period) => lists((request) => { const page = Number(new URL(request.url).searchParams.get("page_number")); return Response.json({ items: page === 1 ? [mine(sub, period)] : history(1), pagination: { total_records: 2, total_pages: 3 - page, current_page: page, next_page: page === 1 ? 2 : null, prev_page: null } }); }),
    "no pages, with a payment": (sub, period) => answers([mine(sub, period)], { total_pages: 0 }),
    "no customer to ask about": (sub, period) => { answers([mine(sub, period)]); const list = w.creem.answer!; w.creem.answer = async (request) => { const res = (await list(request))!; return request.url.includes("/transactions/search") || !res.ok ? res : Response.json({ ...((await res.json()) as object), customer: undefined }); }; },
    "a last payment that isn't in the list": (sub, period) => { w.told.get(sub.id)!.last_transaction_id = "tran_x"; answers([mine(sub, period)]); },
    "another one dated in seconds": (sub, period) => answers([mine(sub, period), mine(sub, period, { id: "tran_x", status: "paid", period_start: period.start / 1000, period_end: period.end / 1000 })]),
    "the other one twice, paid and then not": (sub, period) => lists((request) => { const page = Number(new URL(request.url).searchParams.get("page_number")), other = mine(sub, period, { id: "tran_x", status: page === 1 ? "paid" : "void" }); return Response.json({ items: page === 1 ? [mine(sub, period), other] : [other], pagination: { total_records: 2, total_pages: 2, current_page: page, next_page: page === 1 ? 2 : null, prev_page: null } }); }),
    "another one whose subscription can't be read": (sub, period) => answers([mine(sub, period), mine(sub, period, { id: "tran_x", status: "paid", subscription: { id: sub.id } as never })]),
    "a next page that fails": (sub, period) => lists((request) => (request.url.endsWith("page_number=1") ? Response.json({ items: [mine(sub, period)], pagination: { total_records: 2, total_pages: 2, current_page: 1, next_page: 2, prev_page: null } }) : new Response("", { status: 503 }))),
    "a list that changes between pages": (sub, period) => lists((request) => { const page = Number(new URL(request.url).searchParams.get("page_number")); return Response.json({ items: page === 1 ? [mine(sub, period)] : history(1), pagination: { total_records: page + 1, total_pages: 2, current_page: page, next_page: page === 1 ? 2 : null, prev_page: null } }); }),
    "the payment without its refund": (sub, period) => answers([mine(sub, period, { status: "paid" })]),
    "no word of the payment": () => answers(history(1)),
    "another one of it with no period": (sub, period) => answers([mine(sub, period), mine(sub, period, { id: "tran_x", status: "paid", period_start: undefined })]),
    "another one of no subscription": (sub, period) => answers([mine(sub, period), mine(sub, period, { id: "tran_x", status: "paid", subscription: null })]),
    "another one still in process": (sub, period) => answers([mine(sub, period), mine(sub, period, { id: "tran_x", status: "pending" })]),
    "another one in a state nobody documents": (sub, period) => answers([mine(sub, period), mine(sub, period, { id: "tran_x", status: "settling" })]),
    "one without an id": (sub, period) => answers([mine(sub, period), mine(sub, period, { id: undefined as never, status: "paid" })]),
  };
  for (const [name, answer] of Object.entries(broken))
    test(`${name}: that proves nothing, so the plan stays, it isn't cancelled, and it is asked for again`, async () => {
      const { sub, period } = await paid(), before = await kept();
      answer(sub, period);
      await w.deliver(sub.refund(NOW, period));
      expect([await kept(), await refund(), cancels(), waiting(), await ask()]).toEqual([before, { at: iso(NOW), kind: "checking" }, [], 1, "already-subscribed"]);
      travel(NOW + HOUR);
      expect([await runCron(w.env), alerts(), (await state()).plan, cancels()]).toEqual([1, [expect.stringContaining("cron/finishCancellations ")], "plus", []]);
      w.creem.answer = undefined;
      w.told.get(sub.id)!.last_transaction_id = mine(sub, period).id;
      expect([await runCron(w.env), (await state()).plan, cancels().length, waiting()]).toEqual([0, "free", 1, 0]);
    });

  const nothing: Record<string, object> = {
    declined: { status: "declined" }, canceled: { status: "canceled" }, void: { status: "void" }, uncollectible: { status: "uncollectible" }, "given back too": { status: "refunded" },
    "of another subscription": { status: "paid", subscription: "sub_other" }, "a single purchase": { status: "paid", subscription: null, type: "payment" },
    "of a month before": { status: "paid", period_start: START - 31 * DAY, period_end: START },
  };
  for (const [name, over] of Object.entries(nothing))
    test(`another one in the list that is ${name} keeps nothing`, async () => {
      const { sub, period } = await paid();
      answers([mine(sub, period), mine(sub, period, { id: "tran_x", ...over })]);
      await w.deliver(sub.refund(NOW, period));
      expect([(await state()).plan, cancels().length]).toEqual(["free", 1]);
    });

  for (const status of ["paid", "partialRefund", "chargedBack", "chargeback"])
    test(`another one that is ${status} keeps the plan`, async () => {
      const { sub, period } = await paid(), before = await kept();
      answers([mine(sub, period), mine(sub, period, { id: "tran_x", status })]);
      await w.deliver(sub.refund(NOW, period));
      expect([await kept(), cancels(), waiting()]).toEqual([before, [], 0]);
    });

  test("another one known here, but without its period in the list: that proves nothing either", async () => {
    const { sub, period } = await paid("plus", "year"), month = paidFrom(START);
    await w.deliver(sub.paid(START + HOUR, month, TWICE));
    const before = await kept();
    answers([mine(sub, period), mine(sub, month, { id: "tran_twice", status: "paid", period_start: undefined })]);
    await w.deliver(sub.refund(NOW, period));
    expect([await kept(), (await refund())?.kind, cancels(), waiting()]).toEqual([before, "checking", [], 1]);
  });

  test("another one in the list that began before and lasts as long keeps the plan", async () => {
    const { sub, period } = await paid(), before = await kept();
    answers([mine(sub, period), mine(sub, period, { id: "tran_x", status: "paid", period_start: period.start - DAY })]);
    await w.deliver(sub.refund(NOW, period));
    expect([await kept(), await refund(), cancels(), waiting()]).toEqual([before, { at: iso(NOW), kind: "one" }, [], 0]);
  });

  test("an answer from before the other one was given back too changes nothing once that was settled", async () => {
    const { sub, period } = await paid(), other = sub.paid(START + HOUR, period, TWICE), twice = mine(sub, period, { id: "tran_twice", status: "paid" });
    w.tell(other);
    answers([mine(sub, period), twice]);
    // The first answer is being written down when the rest happens.
    const batch = w.env.DB.batch.bind(w.env.DB);
    let late = false;
    w.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
      if (!late && looks().length) {
        late = true;
        travel(NOW + HOUR);
        answers([mine(sub, period), { ...twice, status: "refunded" }]);
        expect(await runCron(w.env)).toBe(0);
        expect([(await state()).plan, cancels().length]).toEqual(["free", 1]);
      }
      return batch(statements);
    }) as typeof w.env.DB.batch;
    await w.deliver(sub.refund(NOW, period));
    expect([late, (await state()).plan, cancels().length, waiting(), w.rows("SELECT id FROM payment_charges WHERE refunded_at IS NULL")]).toEqual([true, "free", 1, 0, []]);
  });

  test("the other one given back while an answer that still had it paid is being written down: it is asked for again", async () => {
    const { sub, period } = await paid(), twice = mine(sub, period, { id: "tran_twice" }), batch = w.env.DB.batch.bind(w.env.DB);
    w.tell(sub.paid(START + HOUR, period, TWICE));
    let late = false;
    answers([mine(sub, period), { ...twice, status: "paid" }]);
    w.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
      if (!late && looks().length) {
        late = true;
        travel(NOW + 2000);
        // Creem can't say it yet: this only leaves it to be checked.
        lists(() => new Response("", { status: 500 }));
        await w.deliver(sub.refund(NOW + 2000, period, TWICE));
      }
      return batch(statements);
    }) as typeof w.env.DB.batch;
    await w.deliver(sub.refund(NOW, period));
    expect([late, (await state()).plan, (await refund())?.kind, cancels(), waiting()]).toEqual([true, "plus", "checking", [], 1]);
    answers([mine(sub, period), twice]);
    expect([await runCron(w.env), (await state()).plan, cancels().length]).toEqual([0, "free", 1]);
  });

  test("another one known only by a part given back, with no date: its period comes from the list, and an operator hears if it never comes", async () => {
    const { sub, period } = await paid(), before = await kept(), part = sub.refund(NOW, period, { ...TWICE, amount: 1 });
    w.tell(sub.paid(START + HOUR, period, TWICE));
    w.tell(part);
    await w.send({ ...part, object: { ...part.object, transaction: { ...part.object.transaction, period_start: undefined, period_end: undefined } } });
    await w.deliver(sub.refund(NOW + 1000, period));
    expect([await kept(), cancels(), waiting()]).toEqual([before, [], 0]);
    w.db.sqlite.exec("DELETE FROM alerts");
    travel(NOW + HOUR);
    await runCron(w.env);
    expect(alerts()).toEqual(["payments/event untold_payment"]);
  });

  test("it is asked for again each time the cancellation is tried: one that shows up then stops it, and the plan goes on", async () => {
    const { sub, period } = await paid(), before = await kept();
    w.creem.answer = (request) => (request.method === "POST" ? new Response("", { status: 500 }) : fakeCreem(request, w.creem.checkouts, { get: (id) => w.told.get(id), charges: w.listed, cancelled: () => {} }));
    await w.deliver(sub.refund(NOW, period));
    expect([(await state()).plan, waiting()]).toEqual(["free", 1]);
    w.tell(sub.paid(START + HOUR, period, TWICE));
    w.creem.answer = undefined;
    w.creem.calls.length = 0;
    expect([await runCron(w.env), cancels(), waiting(), (await state()).plan, (await refund())!.kind]).toEqual([0, [], 0, "plus", "one"]);
    expect(await kept()).toEqual({ ...before, usage: expect.anything(), row: expect.anything() } as never);
    expect((await usage()).resetsAt).toBe(before.usage.resetsAt);
  });

  test("while it waits, the period ends and is paid again: nothing is cancelled", async () => {
    const { sub, period } = await paid(), next = paidFrom(period.end);
    lists(() => new Response("", { status: 500 }));
    await w.deliver(sub.refund(NOW, period));
    travel(period.end + HOUR);
    await w.deliver(sub.paid(period.end, next));
    w.creem.answer = undefined;
    expect([await runCron(w.env), (await state()).endsAt, cancels(), waiting()]).toEqual([0, iso(next.end), [], 0]);
  });

  test("an account deleted meanwhile is cancelled without asking: nobody is left to keep a plan", async () => {
    const { sub, period } = await paid();
    lists(() => new Response("", { status: 500 }));
    await w.deliver(sub.refund(NOW, period));
    await deleteRows(w.env.DB, { id: A.userId, email: "a@example.test" });
    expect([await runCron(w.env), cancels().length, waiting()]).toEqual([0, 1, 0]);
  });

  test("outside the simulator the list isn't asked for: nobody has approved it, so nothing is taken away", async () => {
    w = await paymentsWorker({ CREEM_SIMULATOR: undefined });
    A = await w.signIn("a@example.test");
    const { sub, period } = await paid();
    await w.deliver(sub.refund(NOW, period));
    expect([(await state()).plan, (await refund())!.kind, looks(), cancels(), waiting(), await runCron(w.env)]).toEqual(["plus", "checking", [], [], 1, 1]);
  });
});
