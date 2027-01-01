// Creem's side of a subscription for the QA Worker (worker-entry.ts), so that a person or a journey can buy a plan,
// have the card declined, wait for a late confirmation, let the payment page expire, renew, give a payment back, cancel (or fail to) and take a cancellation back. Nothing here is Creem's: no page looks like
// theirs and no money moves. It only reaches an account the way Creem does, with signed events (creem-events.ts), and it
// is never deployed (tests/bundle.test.ts).
//   GET  /api/__qa/creem/ch_…   the payment page a checkout opens
//   GET  /api/__qa/creem        the pages open, what was sold, and what can happen to each next
// A page is paid once: Creem's documentation gives a checkout one order, and a status that ends in completed or expired.
import { askedOf, creemSubscription, customerOf, returnUrl, SIMULATOR_PATH, type CreemEvent } from "./creem-events";
import { addMonths } from "../../worker/plans";
import { FAKE_CHECKOUT_ORIGIN, FAKE_PRODUCTS, type FakeCharge, type FakeCheckout, type FakeCheckouts, type FakeSubscriptions } from "./fake-creem";

export { SIMULATOR_PATH };

const MINUTE = 60_000;
type Period = { start: number; end: number };
/** `id`: only where the same period has another, which takes the one of its period. */
type Charge = { price: number; at: number; period: Period; back?: number; id?: string };
/** `product`: what it is charged as. `at`: the date of its last event. `charges`: every payment taken, in cents, for which period, and how much of it was given back. */
type Sold = { checkout: string; period: { start: number; end: number }; status: string; product: string; at: number; charges: Charge[] };
/** `holding`: events wait in `held` until they are sent one by one. `failing`: no cancellation Linklog asks for goes through. */
type State = { checkouts: Record<string, FakeCheckout>; sold: Record<string, Sold>; holding: boolean; held: CreemEvent[]; failing?: boolean; /** Nor does the list of payments. */ hiding?: boolean };

/** The address of the payment page, on this instance, of a checkout the fake API opened. */
export const simulatedCheckout = (checkoutUrl: string, origin: string) => checkoutUrl.replace(FAKE_CHECKOUT_ORIGIN, origin + SIMULATOR_PATH);
const soldAs = (productId: string) => {
  const { name, billing_period, price } = FAKE_PRODUCTS[productId]!, yearly = billing_period === "every-year";
  return { name, every: yearly ? "year" : "month", months: yearly ? 12 : 1, price };
};
/** What a year of the same plan saves against 12 months. */
const saving = (productId: string) => {
  const { name, price } = soldAs(productId), months = 12 * Object.values(FAKE_PRODUCTS).find((p) => p.name === name && p.billing_period === "every-month")!.price;
  return ` 12 monthly payments would be ${usd(months)}: a year saves ${usd(months - price)}.`;
};
const usd = (cents: number) => `USD ${cents / 100}`;
/** One that was cancelled is never charged again. */
const renews = ({ status }: Sold) => status === "active" || status === "past_due";
const planName = (productId: string) => `${soldAs(productId).name} every ${soldAs(productId).every}`;

const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>body{font:16px/1.5 system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem}form,li{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0}[role=alert]{color:#b00020}</style>
<h1>${title}</h1>${body}</html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
const button = (action: string, label: string) => `<button name="action" value="${action}">${label}</button>`;
const goTo = (location: string) => new Response(null, { status: 303, headers: { location } });

export function creemSimulator({ read, write, deliver }: { read: () => Promise<string | null>; write: (text: string) => Promise<unknown>; /** Posts a signed event to Linklog and answers its status. */ deliver: (event: CreemEvent) => Promise<number> }) {
  let last: Promise<unknown> = Promise.resolve();
  /** One change at a time: two cancellations at once would lose one. */
  function change<T>(work: (state: State) => Promise<T>): Promise<T> {
    const run = last.then(async () => {
      const state = JSON.parse((await read()) ?? '{"checkouts":{},"sold":{},"holding":false,"held":[]}') as State;
      const result = await work(state);
      await write(JSON.stringify(state));
      return result;
    });
    last = run.catch(() => {});
    return run;
  }
  const send = async (state: State, ...events: CreemEvent[]) => {
    if (state.holding) return void state.held.push(...events);
    for (const event of events) {
      const status = await deliver(event);
      if (status !== 200) throw new Error(`Linklog answered ${status} to a simulated ${event.eventType}`);
    }
  };
  /** The payments of a subscription as Creem lists them, the newest first. */
  const chargesOf = (id: string, sold: Sold): FakeCharge[] =>
    sold.charges.map(({ at, period, back = 0, price, id: named }) => {
      const paid = eventsOf(id, sold).paid(at, period, { productId: sold.product, transaction: named }).object.last_transaction;
      return { ...paid, customer: customerOf(id), amount: price, amount_paid: price, refunded_amount: back || null, status: back >= price ? "refunded" : back ? "partialRefund" : "paid" };
    }).reverse();
  const eventsOf = (id: string, { checkout }: Sold) => creemSubscription(checkout, { subscriptionId: id });
  /** What it is now, as an event, each dated after the last: two of the same date would have no newest. */
  const report = (state: State, id: string, sold: Sold, event: "paid" | "update" | "past_due" | "canceled" | "scheduled_cancel" | "ended") => {
    sold.at = Math.max(Date.now(), sold.at + 1);
    const events = eventsOf(id, sold), over = { productId: sold.product, transaction: sold.charges.at(-1)!.id };
    return send(state, event === "paid" || event === "ended" ? events[event](sold.at, sold.period, over) : events.is(event, sold.at, sold.period, over));
  };

  const checkouts: FakeCheckouts = {
    get: (id) => change(async (state) => state.checkouts[id]),
    set: (id, checkout) => change(async (state) => void (state.checkouts[id] = checkout)),
  };

  async function checkoutPage(request: Request, url: URL) {
    const checkout = url.origin + url.pathname + url.search;
    if (!url.searchParams.has("asked")) return page("Not a simulated checkout", "", 404);
    const { checkoutId, product_id, success_url } = askedOf(checkout), id = checkoutId.replace("ch_", "sub_");
    const { name, every, months, price } = soldAs(product_id);
    const form = request.method === "POST" ? await request.formData() : null, action = form?.get("action");
    if (action === "pay" || action === "later" || action === "processing" || action === "slow") {
      await change(async (state) => {
        const known = state.checkouts[checkoutId];
        if (known?.status !== "pending" || state.sold[id]) return;
        // A short one is about to end, not shorter: it started its month or year ago.
        const now = Date.now(), period = form!.get("time") === "short" ? { start: addMonths(now + MINUTE, -months), end: now + MINUTE } : { start: now, end: addMonths(now, months) };
        const sold: Sold = { checkout, period, status: "active", product: product_id, at: now, charges: [{ price, at: now, period }] };
        state.sold[id] = sold;
        if (action !== "pay") state.holding = true;
        const events = eventsOf(id, sold);
        // Whoever asks is told at once, however late the events are, unless Creem is slow to know it itself.
        known.status = action === "processing" ? "processing" : action === "slow" ? "pending" : "completed";
        if (known.status === "completed") known.subscription = events.completed(now).object.subscription;
        await send(state, events.completed(now), events.paid(now, sold.period));
      });
    }
    const paid = await change(async (state) => !!state.sold[id]);
    const { status } = (await checkouts.get(checkoutId)) ?? { status: "expired" };
    if (status === "expired") return page("This payment page expired", `<p>Nothing was charged.</p><p><a href="${new URL(success_url).pathname}">Back to Linklog</a></p>`, 410);
    if (paid || status !== "pending") return goTo(returnUrl(checkout));
    return page(
      "Simulated payment",
      `<p>Linklog ${name}, every ${every}. This page stands in for the payment provider in local tests. No money moves.</p>
<p>Total today: <strong>${usd(price)}</strong>, for a ${every}. Then ${usd(price)} every ${every} until you cancel.${every === "year" ? saving(product_id) : ""}</p>
${action === "decline" ? '<p role="alert">The card was declined. Nothing was charged.</p>' : ""}
<form method="post"><label>The paid ${every} ends in <select name="time"><option value="full">A ${every}</option><option value="short">1 minute</option></select></label>
${button("pay", "Pay")}${button("later", "Pay, and confirm later")}${button("processing", "Pay, and leave it processing")}${button("slow", "Pay, and still say it wasn't")}${button("decline", "Decline the card")}</form>
<p><a href="${new URL(success_url).pathname}">Leave without paying</a></p>`,
    );
  }

  async function controlPage(request: Request) {
    if (request.method === "POST") {
      const form = await request.formData(), action = form.get("action"), id = String(form.get("id") ?? "");
      await change(async (state) => {
        if (action === "hold") return void (state.holding = true);
        if (action === "break" || action === "mend") return void (state.failing = action === "break");
        if (action === "hide" || action === "show") return void (state.hiding = action === "hide");
        // The last one first, as when the ones before it are still being tried again.
        if (action === "next" || action === "last") {
          const event = action === "next" ? state.held.shift() : state.held.pop();
          state.holding = state.held.length > 0;
          const done = event?.eventType === "checkout.completed" && state.checkouts[event.object.id];
          if (done) Object.assign(done, { status: "completed", subscription: event.object.subscription });
          if (event) await send({ ...state, holding: false }, event);
          return;
        }
        const open = state.checkouts[id];
        if (action === "expire" && open?.status === "pending" && !state.sold[id.replace("ch_", "sub_")]) return void (open.status = "expired");
        const sold = state.sold[id];
        if (!sold) return;
        // The last payment not given back yet, whole or some cents of it. Creem doesn't say that a refund cancels anything, so here it doesn't.
        if (action === "refund" || action === "refund-part") {
          const charge = sold.charges.findLast((c) => (c.back ?? 0) < c.price);
          if (!charge) return;
          charge.back = action === "refund" ? charge.price : Math.min((charge.back ?? 0) + (Number(form.get("cents")) || 1), charge.price);
          return send(state, eventsOf(id, sold).refund(Date.now(), charge.period, { productId: sold.product, transaction: charge.id, ...(charge.back < charge.price && { amount: charge.back }) }));
        }
        // By mistake, as no provider should: another payment for the time already paid.
        if (action === "twice" && renews(sold)) {
          sold.charges.push({ price: soldAs(sold.product).price, at: Date.now(), period: sold.period, id: `tran_${id.slice(4)}x${sold.charges.length}` });
          return report(state, id, sold, "paid");
        }
        if (action === "end") {
          // Its period ran out, which Creem tells apart from being cancelled on the spot.
          const ended = sold.status === "scheduled_cancel" && sold.period.end <= Date.now();
          sold.status = "canceled";
          await report(state, id, sold, ended ? "ended" : "canceled");
        } else if (action === "resume" && sold.status === "scheduled_cancel" && sold.period.end > Date.now()) {
          sold.status = "active";
          await report(state, id, sold, "update");
        } else if (!renews(sold)) {
          return;
        } else if (action === "renew") {
          // No provider charges for a period while the one before it is running.
          if (sold.period.end > Date.now()) return;
          sold.period = { start: sold.period.end, end: addMonths(sold.period.end, soldAs(sold.product).months) };
          sold.status = "active";
          sold.charges.push({ price: soldAs(sold.product).price, at: Date.now(), period: sold.period });
          await report(state, id, sold, "paid");
        } else if (action === "fail") {
          sold.status = "past_due";
          await report(state, id, sold, "past_due");
        }
      });
      return goTo(SIMULATOR_PATH);
    }
    const { checkouts, sold, holding, held, failing, hiding } = await change(async (state) => state);
    const pages = Object.values(checkouts).filter((c) => c.status === "pending" && !sold[c.id.replace("ch_", "sub_")]).map(({ id, product }) =>
      `<li>${planName(product)}, payment page open <form method="post"><input type="hidden" name="id" value="${id}">${button("expire", "Expire it")}</form></li>`);
    const rows = Object.entries(sold).map(([id, one]) =>
      `<li>${planName(one.product)}, ${one.status}, paid until ${new Date(one.period.end).toISOString()}
<br>Charged: ${one.charges.map(({ price, at, back }) => `${usd(price)} on ${new Date(at).toISOString()}${back ? ` (${usd(back)} given back)` : ""}`).join(", ")}.${renews(one) ? ` Next charge: ${usd(soldAs(one.product).price)} on ${new Date(one.period.end).toISOString()}.` : ""}
<form method="post"><input type="hidden" name="id" value="${id}">${renews(one) ? (one.period.end > Date.now() ? "" : button("renew", "Renew")) + button("fail", "Fail the payment") : ""}${one.status === "scheduled_cancel" && one.period.end > Date.now() ? button("resume", "Take the cancellation back") : ""}${renews(one) ? button("twice", "Charge it twice") : ""}${button("refund", "Refund the last payment")}<label>Cents <input name="cents" type="number" min="1" value="1" size="6"></label>${button("refund-part", "Refund a part of it")}${button("end", "End it")}</form></li>`);
    return page(
      "Simulated subscriptions",
      `<ul>${[...pages, ...rows].join("") || "<li>None yet</li>"}</ul>
<p>${held.length === 1 ? "1 event waiting" : `${held.length} events waiting`}</p>
<form method="post">${button("next", "Send the next event")}${held.length > 1 ? button("last", "Send the last event first") : ""}${holding ? "" : button("hold", "Hold the next events")}${failing ? button("mend", "Let cancellations work again") : button("break", "Make cancellations fail")}${hiding ? button("show", "Let the list of payments work again") : button("hide", "Make the list of payments fail")}</form><p><a href="/settings/usage">Settings &gt; Usage</a></p>`,
    );
  }

  return {
    /** For the fake API, so that it answers what happened on these pages. */
    checkouts,
    /** Null for an address that is not its own. */
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.pathname === SIMULATOR_PATH) return controlPage(request);
      return url.pathname.startsWith(`${SIMULATOR_PATH}/`) ? checkoutPage(request, url) : null;
    },
    /** Linklog cancelled a subscription. One this didn't sell (a journey made its events by hand) says nothing. */
    cancelled: (id, mode) =>
      change(async (state) => {
        if (state.failing) return false;
        const sold = state.sold[id];
        if (!sold) return;
        if (sold.status !== "canceled") sold.status = mode === "immediate" ? "canceled" : "scheduled_cancel";
        await report(state, id, sold, sold.status as "canceled" | "scheduled_cancel");
      }),
    /** What Creem would answer about it. Its events may still be waiting to be sent. */
    get: (id) =>
      change(async (state) => {
        const sold = state.sold[id];
        return sold && { id, status: sold.status, product: sold.product, customer: customerOf(id), last_transaction_id: chargesOf(id, sold)[0]!.id, current_period_start_date: new Date(sold.period.start).toISOString(), current_period_end_date: new Date(sold.period.end).toISOString() };
      }),
    charges: (customer) =>
      change(async (state) => !state.hiding && Object.entries(state.sold).filter(([id]) => customerOf(id) === customer).flatMap(([id, sold]) => chargesOf(id, sold))),
  } satisfies FakeSubscriptions & Record<string, unknown>;
}
