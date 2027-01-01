// FAC-176: what Settings > Usage says and offers for each state of a subscription, and that it says nothing on a server
// without payments. What it does with a click, the waiting and the dialog are in the verify-linklog journey subscription.ts.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { searchSettings, settingsOptions } from "../src/components/settings/options";
import { UsageSection } from "../src/components/settings/UsageSection";
import { usageSummaryKey } from "../src/entities";
import { backFromPaying, PAYING_MS } from "../src/lib/back-from-paying";
import { cancelText, changeText, isOwed, priceText, subscriptionView, waitingFor } from "../src/lib/subscription";
import type { PayEvery, Payments, Usage } from "../src/types";

const endsAt = "2027-01-24T12:00:00.000Z";
const until = new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(endsAt));
const plans: Payments["plans"] = [
  { id: "plus", name: "Plus", links: 1000, autotags: 3000, lenses: 4000, saved: 10_000, tags: 30, price: { month: 500, year: 5000 } },
  { id: "pro", name: "Pro", links: 2500, autotags: 6000, lenses: 8000, saved: 50_000, tags: 50, price: { month: 1000, year: 10_000 } },
];
/** As a server without the simulator offers them: it knows no price. */
const unpriced = plans.map(({ price: _, ...offer }) => offer);
/** An amount keeps its currency on the same line. */
const plain = (text: string) => text.replaceAll("\u00a0", " ");
const payments = (plan: Payments["plan"], status?: string, over: Partial<Payments> = {}): Payments =>
  ({ plan, endsAt: plan === "free" ? null : endsAt, subscription: status ? { plan: plan === "free" ? "plus" : plan, every: "month", status } : null, checkout: null, plans, every: ["month", "year"], ...over });

const page = (open: boolean, plan: "plus" | "pro" = "plus", every: PayEvery = "month") => ({ checkout: { plan, every, open } });
/** The same subscription, paid by the year. */
const yearly = (plan: Payments["plan"], status: string) => payments(plan, status, { subscription: { plan: plan === "free" ? "plus" : plan, every: "year", status } });

/** The same, where how often it is paid can change at `endsAt`: `chosen` is how it will be paid from then on. */
const changing = (now: PayEvery, chosen: PayEvery | null = null, status = "active", over: Partial<Payments> = {}) =>
  payments("plus", status, { subscription: { plan: "plus", every: now, status }, interval: { at: endsAt, chosen }, ...over });
/** Its time is over, with `chosen` still to be paid for. */
const over = (status: string, more: Partial<Payments> = {}, chosen: PayEvery | null = "year") => payments("free", status, { ...(chosen && { interval: { at: null, chosen } }), ...more });

const kept = "2027-01-27T12:00:00.000Z";
const dated = (at: string) => new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(at));
/** Its renewal failed. `over`: the time paid for has ended. */
const grace = (over: boolean, status = "past_due", plan: "plus" | "pro" = "plus", every: PayEvery = "month"): Payments =>
  payments(plan, status, { subscription: { plan, every, status }, endsAt: over ? kept : endsAt, grace: { from: endsAt, until: kept } });

describe("a refund that leaves the plan as it is", () => {
  const at = "2026-12-31T15:00:00.000Z", on = dated(at), SAME = "your plan, its limits and whether it renews";
  const says = {
    part: `Part of a payment for this period was refunded on ${on}. That doesn’t change ${SAME}.`,
    one: `One of your payments was refunded in full on ${on}. Another one still keeps your plan, so that doesn’t change ${SAME}.`,
    unmatched: `A payment was refunded in full on ${on}. We couldn’t match it to the one that pays for this period, so that doesn’t change ${SAME}.`,
    checking: `A payment for this period was refunded in full on ${on}. We’re checking with the payment provider whether another one still covers it. Until we know, nothing changes.`,
  };
  for (const kind of ["part", "one", "checking"] as const)
    test(`${kind}: it is told beside the plan, which says and offers the same as before`, () => {
      for (const [plan, status] of [["plus", "active"], ["pro", "scheduled_cancel"], ["plus", "past_due"]] as const)
        for (const every of ["month", "year"] as const) {
          const as = (more: object) => payments(plan, status, { subscription: { plan, every, status }, ...more }), before = subscriptionView(as({})), view = subscriptionView(as({ refund: { at, kind } }));
          expect(view).toEqual({ ...before, refund: says[kind] });
          expect([before.refund, view.choose]).toEqual([null, false]);
        }
    });

  test("the page shows it, and looks for news while it is being checked", () => {
    expect(plain(settingsUsage(payments("plus", "active", { refund: { at, kind: "part" } })))).toContain(says.part);
    expect([isOwed(payments("plus", "active", { refund: { at, kind: "checking" } })), isOwed(payments("plus", "active", { refund: { at, kind: "one" } }))]).toEqual([true, false]);
  });

  test("cancelling while it is checked doesn't promise the time it may take", () => {
    expect(cancelText(payments("plus", "active", { refund: { at, kind: "checking" } }))).toBe(`You won’t be charged again. If another payment still covers this period, you keep Plus until ${until}. If not, what it paid for ends as soon as that’s checked. Nothing you saved is deleted.`);
    expect(cancelText(payments("plus", "active", { refund: { at, kind: "one" } }))).toBe(cancelText(payments("plus", "active")));
  });
});

describe("a payment given back whole", () => {
  const BACK = "Your last payment was refunded, so your account is on Free. Nothing you saved was deleted.";
  test("while the cancellation isn't confirmed: it may still renew, and nothing says that it's done or puts anything on sale", () => {
    for (const status of ["active", "past_due", "unpaid", "paused", "scheduled_cancel"]) {
      const view = subscriptionView(payments("free", status, { refunded: true }));
      expect([status, view]).toEqual([status, expect.objectContaining({ name: "Free", choose: false, cancel: true, confirming: false, settling: false, stopping: true, resume: null, periods: null })]);
      expect(view.text).toBe(`${BACK} Your subscription isn’t confirmed as cancelled yet, so it may still renew.`);
      // It waits for the news like after pressing Cancel, whoever asked.
      for (const cancelling of [false, true]) expect(waitingFor(cancelling, subscriptionView(payments("free", status, { refunded: true }), false, cancelling))).toBe("cancel");
    }
  });

  test("cancelled, it waits for its end to be confirmed, and then everything is on offer", () => {
    const waiting = subscriptionView(payments("free", "canceled", { refunded: true, settling: true })), over = subscriptionView(payments("free", "canceled", { refunded: true }));
    expect(waiting).toMatchObject({ choose: false, cancel: false, settling: true, stopping: false, text: `${BACK} You can choose a plan again once it’s confirmed that your last subscription is over.` });
    expect(waitingFor(false, waiting)).toBe("end");
    expect(over).toMatchObject({ choose: true, cancel: false, settling: false, text: `${BACK} Your subscription was cancelled. Choose a plan to do more each month.` });
    expect(waitingFor(false, over)).toBeNull();
  });

  test("a payment page open since then is what matters", () => {
    expect(subscriptionView(payments("free", "canceled", { refunded: true, ...page(true) })).text).toMatch(/^You started a payment/);
    expect(subscriptionView(payments("free", "canceled", { refunded: true, ...page(false) })).text).toMatch(/hasn’t been confirmed yet/);
  });
});

describe("the days a plan lasts when its renewal fails", () => {
  test("before the time paid for ends: when that is, and until when the plan is kept if nothing is paid", () => {
    const { text, grace: actions, cancel, periods } = subscriptionView(grace(false));
    expect(text).toBe(`The last payment didn’t go through. The time you paid for ends on ${until}. If no payment is confirmed by then, you keep Plus until ${dated(kept)}.`);
    expect([actions, cancel, periods]).toEqual([null, true, null]);
  });

  for (const [plan, name] of [["plus", "Plus"], ["pro", "Pro"]] as const)
    for (const every of ["month", "year"] as const)
      test(`${name} by the ${every}, during them: what happened, until when and what comes then, with nothing on sale`, () => {
        const view = subscriptionView(grace(true, "past_due", plan, every));
        expect(view).toMatchObject({ name: `${name}, paid ${every}ly`, choose: false, cancel: true, confirming: false, settling: false, periods: null, resume: null, grace: expect.stringContaining(`which ends ${name} right away`) });
        expect(view.text).toBe(`The last payment didn’t go through, and the time you paid for ended on ${until}. You keep ${name} and its limits until ${dated(kept)}.`);
      });

  test("with time given by hand left, it speaks of that time and not of what was paid", () => {
    const { text } = subscriptionView({ ...grace(false), grace: { from: "2027-01-23T12:00:00.000Z", until: "2027-01-26T12:00:00.000Z" } });
    expect(text).toBe(`The last payment didn’t go through. You keep Plus until ${until}.`);
  });

  test("the page looks for news while a payment is owed, before those days, during them and after", () => {
    for (const state of [grace(false), grace(true), grace(true, "active"), payments("free", "past_due"), payments("plus", "unpaid")]) expect(isOwed(state)).toBe(true);
    for (const state of [payments("free"), payments("plus", "active"), payments("plus", "scheduled_cancel")]) expect(isOwed(state)).toBe(false);
  });

  test("called active again with no payment, it says only that none is confirmed, and promises no renewal", () => {
    const { text } = subscriptionView(grace(true, "active"));
    expect(text).toStartWith("The payment to renew isn’t confirmed, and the time you paid for ended on");
    expect(text).not.toMatch(/Renews|USD/);
    // The same before that time ends, also where how it is paid could change.
    const early = subscriptionView({ ...grace(false, "active"), interval: { at: endsAt, chosen: null } });
    expect(early.text).toBe(`The time you paid for ends on ${until}. If no payment is confirmed by then, you keep Plus until ${dated(kept)}.`);
    expect(early.periods!.failed).toBe(true);
  });

  test("cancelling ends it at once: the dialog says so, and so does the page while it waits", () => {
    expect(cancelText(grace(true))).toBe(`Plus ends as soon as this is confirmed, because the time you paid for ended on ${until}, and your account goes to Free. Nothing you saved is deleted. If a payment already went through, you keep the time it paid for.`);
    const view = subscriptionView(grace(true), false, true);
    expect(view.text).toBe("You asked to cancel. You keep Plus only until that’s confirmed. If a payment already went through, you keep the time it paid for.");
    expect([view.grace, waitingFor(true, view)]).toEqual([null, "cancel"]);
    // Before that, what was paid for is kept whole, and nothing after it.
    expect(cancelText(grace(false))).toContain(`You keep Plus until ${until}, and then your account is on Free`);
    expect(subscriptionView(grace(false), false, true).text).toBe(`You keep Plus until ${until}.`);
  });

  test("the page says what can be done, never that it was charged or cancelled", () => {
    const said = settingsUsage(grace(true));
    expect(said).toContain("If no payment is confirmed by then, your account goes to Free. Nothing you saved is deleted. You can’t pay it from here. The payment provider may try again: if it goes through, your plan goes on. To pay another way, cancel the subscription, which ends Plus right away, and choose a plan again once its end is confirmed.");
    expect(said).not.toMatch(/was cancel|been cancel|were charged|been charged|was charged|will be charged|USD/);
    expect(said).not.toContain("Choose Plus");
    expect(settingsUsage(grace(false))).not.toContain("You can’t pay it from here");
    expect(waitingFor(false, subscriptionView(grace(true)))).toBeNull();
  });
});

describe("each state", () => {
  const states: [string, Payments, { name: string; says: RegExp; choose: boolean; cancel: boolean; confirming: boolean; resume?: "plus" | "pro" }][] = [
    ["Free", payments("free"), { name: "Free", says: /Choose a plan/, choose: true, cancel: false, confirming: false }],
    ["Free, cancelled before", payments("free", "canceled"), { name: "Free", says: /Choose a plan/, choose: true, cancel: false, confirming: false }],
    ["Free, with a payment on its way", payments("free", "active"), { name: "Free", says: /^The payment for Plus, paid monthly, hasn’t been confirmed yet/, choose: false, cancel: true, confirming: true }],
    ["Free, with a payment page open", payments("free", undefined, page(true, "pro")), { name: "Free", says: /^You started a payment for Pro, paid monthly, that isn’t confirmed\. Continue it, or check again.*choose again once that payment page expires/, choose: false, cancel: false, confirming: false, resume: "pro" }],
    ["Free, cancelled before, with a payment page open", payments("free", "canceled", page(true)), { name: "Free", says: /^You started a payment for Plus/, choose: false, cancel: false, confirming: false, resume: "plus" }],
    ["Free, with a payment being processed", payments("free", undefined, page(false)), { name: "Free", says: /hasn’t been confirmed yet/, choose: false, cancel: false, confirming: true }],
    ["Free, cancelled before its payment was reported", payments("free", "canceled", page(false)), { name: "Free", says: /hasn’t been confirmed yet/, choose: false, cancel: false, confirming: true }],
    ["Free, with a payment made and its subscription known", payments("free", "active", page(false)), { name: "Free", says: /hasn’t been confirmed yet/, choose: false, cancel: true, confirming: true }],
    ["Plus, whatever page was left", payments("plus", "active", page(true)), { name: "Plus, paid monthly", says: /^Renews on/, choose: false, cancel: true, confirming: false }],
    ["Free, after a failed payment", payments("free", "past_due"), { name: "Free", says: /payment didn’t go through.*Cancel.*choose a plan again/, choose: false, cancel: true, confirming: false }],
    ["Free, unpaid", payments("free", "unpaid"), { name: "Free", says: /payment didn’t go through/, choose: false, cancel: true, confirming: false }],
    ["Free, any other status", payments("free", "expired"), { name: "Free", says: /still open/, choose: false, cancel: true, confirming: false }],
    ["Plus", payments("plus", "active"), { name: "Plus, paid monthly", says: new RegExp(`^Renews on ${until}`), choose: false, cancel: true, confirming: false }],
    ["Pro", payments("pro", "active"), { name: "Pro, paid monthly", says: /^Renews on/, choose: false, cancel: true, confirming: false }],
    ["Plus, after a failed payment", payments("plus", "past_due"), { name: "Plus, paid monthly", says: new RegExp(`payment didn’t go through.*You keep Plus until ${until}`), choose: false, cancel: true, confirming: false }],
    ["Plus, to be cancelled", payments("plus", "scheduled_cancel"), { name: "Plus, paid monthly", says: new RegExp(`^Ends on ${until}.*won’t renew`), choose: false, cancel: false, confirming: false }],
    ["Plus, cancelled", payments("plus", "canceled"), { name: "Plus, paid monthly", says: new RegExp(`^Ends on ${until}.*won’t renew`), choose: false, cancel: false, confirming: false }],
    ["Plus, any other status", payments("plus", "paused"), { name: "Plus, paid monthly", says: new RegExp(`^You keep Plus until ${until}`), choose: false, cancel: true, confirming: false }],
    ["Pro by the year", yearly("pro", "active"), { name: "Pro, paid yearly", says: new RegExp(`^Renews on ${until}`), choose: false, cancel: true, confirming: false }],
    ["Plus by the year, to be cancelled", yearly("plus", "scheduled_cancel"), { name: "Plus, paid yearly", says: new RegExp(`^Ends on ${until}.*won’t renew`), choose: false, cancel: false, confirming: false }],
    ["Free, its year over and the next one not paid", yearly("free", "past_due"), { name: "Free", says: /payment didn’t go through/, choose: false, cancel: true, confirming: false }],
    ["Free, with a year being paid", payments("free", undefined, page(false, "pro", "year")), { name: "Free", says: /^The payment for Pro, paid yearly, hasn’t been confirmed yet/, choose: false, cancel: false, confirming: true }],
    ["Free, with a payment made and its plan not known", payments("free", undefined, { subscription: { plan: null, every: null, status: "active" } }), { name: "Free", says: /^The payment for your subscription hasn’t been confirmed yet/, choose: false, cancel: true, confirming: true }],
    ["Plus, moved to a month inside a year already paid", payments("plus", "active", { renewsAt: "2026-12-30T12:00:00.000Z" }), { name: "Plus, paid monthly", says: new RegExp(`^Renews on Dec 30, 2026.*\\. You keep Plus until ${until}`), choose: false, cancel: true, confirming: false }],
    ["Plus, with its next payment not known", payments("plus", "active", { renewsAt: null }), { name: "Plus, paid monthly", says: new RegExp(`^You keep Plus until ${until}`), choose: false, cancel: true, confirming: false }],
    ["Plus, with the plan of its subscription not known", payments("plus", undefined, { subscription: { plan: null, every: null, status: "active" } }), { name: "Plus", says: /^Renews on/, choose: false, cancel: true, confirming: false }],
    ["Plus given by hand", payments("plus", undefined, { endsAt: null }), { name: "Plus", says: /no end date/, choose: false, cancel: false, confirming: false }],
    ["Plus given by hand until a day", payments("plus"), { name: "Plus", says: new RegExp(`^You keep Plus until ${until}`), choose: false, cancel: false, confirming: false }],
    ["Plus given by hand, over a subscription", payments("plus", "active", { endsAt: null }), { name: "Plus", says: /no end date/, choose: false, cancel: true, confirming: false }],
  ];
  for (const [name, state, { says, resume = null, ...rest }] of states)
    test(name, () => {
      const { text, resume: offer, periods, chosen, settling, stopping, refund, grace: _, ...view } = subscriptionView({ ...state, plans: unpriced });
      expect([view, offer?.offer.id ?? null, periods, chosen, settling, stopping, refund]).toEqual([rest, resume, null, null, false, false, null]);
      expect(text).toMatch(says);
      expect(text).not.toContain("USD");
    });
});

test("the page waits for the payment the server knows of, or for the cancellation this tab asked for", () => {
  const waits = (cancelling: boolean, state: Payments) => waitingFor(cancelling, subscriptionView(state));
  expect(waits(true, payments("plus", "active"))).toBe("cancel");
  for (const status of ["scheduled_cancel", "canceled"]) expect(waits(true, payments("plus", status))).toBeNull();
  expect(waits(true, payments("free", "canceled"))).toBeNull();
  // Whichever tab paid, but not over a cancellation asked for here.
  for (const state of [payments("free", "active"), payments("free", undefined, page(false))]) expect(waits(false, state)).toBe("payment");
  expect(waits(true, payments("free", "active"))).toBe("cancel");
  // A page nobody paid is nothing to wait for.
  for (const state of [payments("free"), payments("free", undefined, page(true)), payments("plus", "active"), payments("free", "past_due")]) expect(waits(false, state)).toBeNull();
});

describe("moving to the other interval when the period paid ends", () => {
  const usage = (state: Payments) => settingsUsage(state);
  const PRICE = { month: ["Monthly", "USD 5", "a month"], year: ["Yearly", "USD 50", "a year"] } as const;
  const BOTH = [["month", "year"], ["year", "month"]] as const;
  test("with nothing chosen it says that both periods are the same, what each costs, and offers the other", () => {
    for (const [now, other] of BOTH) {
      const text = usage(changing(now)), [name, due] = PRICE[now];
      for (const part of [`Renews on ${until} for ${due}.`, `Current period ${name} for ${due}, until ${until}`, `Next period ${name} for ${due}, from ${until}`, `Switch to ${other}ly`, "Cancel subscription"]) expect(text).toContain(part);
      expect(text).not.toMatch(/instead|by hand|Free then/);
    }
  });
  test("before it is asked for: the date, what stays, that it is paid by hand, how much, and Free without it", () => {
    const told = (now: PayEvery, chosen: PayEvery, state = changing(now)) => plain(changeText(chosen, subscriptionView(state).periods!)).split("\n\n");
    const rest = [
      `If you don’t pay, your account goes to Free on that date. Nothing you saved is deleted, and you can still pay later. Your monthly limits start over when you pay.`,
      "Until that date you can change what you’ll pay for, but not take back that your plan ends then.",
    ];
    expect(told("month", "year")).toEqual([
      `Nothing is charged now. You keep Plus until ${until}, and it won’t renew monthly then.`,
      "From that date, as soon as the end is confirmed, you pay by hand: come back here and pay USD 50 for a year. It then renews every year until you cancel. 12 monthly payments would be USD 60: you save USD 10 (2 months).",
      ...rest,
    ]);
    expect(told("year", "month")).toEqual([
      `Nothing is charged now. You keep Plus until ${until}, and it won’t renew yearly then.`,
      "From that date, as soon as the end is confirmed, you pay by hand: come back here and pay USD 5 for a month. It then renews every month until you cancel. 12 monthly payments are USD 60, which is USD 10 more than a year.",
      ...rest,
    ]);
    const pro = payments("pro", "active", { subscription: { plan: "pro", every: "month", status: "active" }, interval: { at: endsAt, chosen: null } });
    expect(told("month", "year", pro).join()).toContain("You keep Pro until");
    expect(told("month", "year", pro).join()).toContain("pay USD 100 for a year. It then renews every year until you cancel. 12 monthly payments would be USD 120: you save USD 20 (2 months).");
  });
  test("asked for and not confirmed, in any tab: it may still renew, and it can be asked for again or cancelled", () => {
    for (const [now, chosen] of BOTH) {
      const text = usage(changing(now, chosen)), [, due] = PRICE[now], [, next] = PRICE[chosen];
      for (const part of [`You keep Plus until ${until}. You asked to pay ${chosen}ly from then on, and it isn’t confirmed yet: it may still renew ${now}ly for ${due}.`, `You asked for ${chosen}ly, for ${next}, paid by hand. It isn’t confirmed yet.`, "Switching…", "Cancel subscription", "Waiting for the change to be confirmed"]) expect(text).toContain(part);
      expect(text).not.toMatch(/Renews on|Ends on|won’t renew|instead/);
      expect(cancelText(changing(now, chosen))).toContain(`You won’t be charged again. It won’t change to ${chosen}ly either. You keep Plus until ${until}`);
    }
    expect(usage(changing("month", "year", "past_due"))).toContain(`The last payment didn’t go through. You keep Plus until ${until}. You asked to pay yearly from then on, and it isn’t confirmed yet`);
    expect(cancelText(changing("month"))).not.toContain("either");
  });
  test("confirmed: until when, that nothing is charged by itself, what to pay from then on, and Free without it", () => {
    for (const status of ["scheduled_cancel", "canceled"]) for (const [now, chosen] of BOTH) {
      const text = usage(changing(now, chosen, status)), [name, due, one] = PRICE[chosen];
      for (const part of [`Plus, paid ${now}ly`, `Ends on ${until}. It won’t renew.`, `${PRICE[now][0]} for ${PRICE[now][1]}, until ${until}`, `${name} for ${due}, once you pay for it: nothing is charged by itself. From ${until}, as soon as that end is confirmed, you can come back here and pay for ${one}. If you don’t, your account goes to Free then. Nothing you saved is deleted.`, `Choose ${now}ly instead`]) expect(text).toContain(part);
      expect(text).not.toMatch(/Switch to|Renews|Cancel subscription|Choose Plus|Continue to payment|choose a plan again once that end is confirmed/);
    }
  });
  test("the first interval chosen again is also paid by hand", () => {
    const text = usage(changing("month", "month", "scheduled_cancel"));
    for (const part of ["Monthly for USD 5, once you pay for it", "Choose yearly instead"]) expect(text).toContain(part);
  });
  test("over, and Creem hasn't said that it is cancelled, or that it charged nothing more: it waits, and nothing is on sale", () => {
    for (const state of [over("scheduled_cancel"), over("canceled", { settling: true })]) {
      const text = usage(state), view = subscriptionView(state);
      for (const part of ["Free", "Your plan ended. You can pay for Plus, paid yearly, once it’s confirmed that your last subscription is over.", "Waiting for the end of your last subscription to be confirmed"]) expect(text).toContain(part);
      expect(text).not.toMatch(/Choose|Cancel subscription|Continue to payment|USD|send feedback/);
      expect([view.choose, view.cancel, view.settling, waitingFor(false, view)]).toEqual([false, false, true, "end"]);
    }
    // The same for someone who only cancelled: it isn't offered again.
    for (const state of [over("scheduled_cancel", {}, null), over("canceled", { settling: true }, null)]) {
      const view = subscriptionView(state);
      expect([view.text, view.choose, view.cancel, view.settling, waitingFor(false, view), waitingFor(true, view)]).toEqual(["Your plan ended. You can choose one again once it’s confirmed that your last subscription is over.", false, false, true, "end", "end"]);
      expect(usage(state)).not.toMatch(/Choose|Cancel|Continue to payment|USD/);
    }
    // One that wasn't cancelled can be.
    for (const status of ["past_due", "unpaid", "paused", "expired"]) expect(subscriptionView(over(status, {}, null)).cancel).toBe(true);
  });
  test("over and confirmed: the plans are on offer, with what was chosen already set, and nothing charged until they pay", () => {
    for (const chosen of ["year", "month"] as const) {
      const state = over("canceled", {}, chosen), text = usage(state), view = subscriptionView(state);
      for (const part of [`Your plan ended and nothing was charged. Pay for Plus below to go on, ${chosen}ly as you chose, or choose something else.`, `Plus ${PRICE[chosen][1]} ${PRICE[chosen][2]}`, "Choose Plus", "Choose Pro"]) expect(text).toContain(part);
      expect([view.choose, view.chosen, waitingFor(false, view)]).toEqual([true, chosen, null]);
    }
    expect(usage(over("canceled", {}, null))).toContain("Choose a plan to do more each month.");
  });
  test("its payment page left open is the only thing on offer, as with any", () => {
    const text = usage(over("canceled", page(true, "plus", "year")));
    expect(text).toContain("You started a payment of USD 50 for Plus, paid yearly");
    expect(text).not.toMatch(/Choose/);
  });
  test("over with the change never confirmed: it may have renewed, and it can be cancelled", () => {
    const { text, cancel, choose, confirming } = subscriptionView(over("active"));
    expect([plain(text), cancel, choose, confirming]).toEqual(["Your time ended before the change to yearly was confirmed, so it may have renewed monthly for USD 5. You get your plan as soon as that payment is confirmed.", true, false, true]);
    expect(subscriptionView(over("past_due")).text).toStartWith("The last payment didn’t go through");
  });
  test("a cancellation asked for in this tab and not confirmed: no renewal, amount or change is promised meanwhile", () => {
    for (const state of [changing("month"), changing("month", "year"), changing("year", null, "past_due"), payments("pro", "active", { renewsAt: "2026-12-30T12:00:00.000Z" })]) {
      const { text, periods, cancel } = subscriptionView(state, false, true);
      expect(text).toMatch(new RegExp(`You keep (Plus|Pro) until ${until}\\.$`));
      expect(text).not.toMatch(/USD|Renews|from then on/);
      expect([periods, cancel]).toEqual([null, true]);
    }
    // Confirmed, it says what it always says.
    expect(subscriptionView(payments("plus", "scheduled_cancel"), false, true)).toEqual(subscriptionView(payments("plus", "scheduled_cancel")));
  });
  test("the same on Free, whose payment may have been made or not", () => {
    for (const state of [payments("free", "active"), payments("free", "past_due"), over("active"), payments("free", "active", page(false))]) {
      const { text, cancel, confirming, choose } = subscriptionView(state, false, true);
      expect(text).toBe("You asked to cancel. If a payment already went through, you keep the time it paid for.");
      expect([cancel, choose, confirming]).toEqual([true, false, subscriptionView(state).confirming]);
    }
    expect(subscriptionView(payments("free", "canceled"), false, true)).toEqual(subscriptionView(payments("free", "canceled")));
  });
  test("a change whose price isn't known is not offered: nobody agrees to an amount they can't see", () => {
    for (const state of [{ ...changing("month"), plans: unpriced }, { ...changing("month"), plans: unpriced.map((p) => ({ ...p, price: { month: 500 } })) }]) {
      expect(subscriptionView(state).periods).toBeNull();
      expect(usage(state)).not.toMatch(/Next period|Switch to/);
    }
  });
  test("a cancelled one, one the plan doesn't end with and a server that can't change it show no next period", () => {
    const plus = { plan: "plus", every: "month", status: "active" } as const, interval = { at: endsAt, chosen: null };
    for (const state of [payments("plus", "scheduled_cancel"), payments("plus", "active"), payments("pro", "active", { endsAt: null, subscription: plus, interval }), changing("month", null, "active", { endsAt: null }), changing("month", null, "active", { endsAt: "2027-03-01T00:00:00.000Z", renewsAt: endsAt })]) {
      expect(subscriptionView(state).periods).toBeNull();
      expect(usage(state)).not.toMatch(/Current period|Next period|Switch to|instead/);
    }
  });
  test("after a failed payment the next period is not certain", () => {
    expect(usage(changing("month", null, "past_due"))).toContain("Next period Monthly for USD 5, if the payment goes through.");
  });
  test("the page waits while a change isn't confirmed, but not over a cancellation", () => {
    expect(waitingFor(false, subscriptionView(changing("month", "year")))).toBe("change");
    expect(waitingFor(true, subscriptionView(changing("month", "year")))).toBe("cancel");
    for (const state of [changing("month"), changing("month", "year", "scheduled_cancel"), payments("plus", "scheduled_cancel")]) expect(waitingFor(false, subscriptionView(state))).toBeNull();
  });
});

test("just back from paying there is nothing to pay, even if the provider is behind", () => {
  const { resume, confirming, choose, text } = subscriptionView(payments("free", undefined, page(true)), true);
  expect([resume, confirming, choose]).toEqual([null, true, false]);
  expect(text).toMatch(/hasn’t been confirmed yet/);
  // With no page open there is nothing to wait for, whatever the address says.
  expect(subscriptionView(payments("free"), true)).toEqual(subscriptionView(payments("free")));
});

test("coming back from paying is read from the address once, and lasts a minute whatever the tab does", () => {
  const kept = new Map<string, string>(), state = { from: "/x" };
  const tab = (search: string) => {
    const location = { pathname: "/settings/usage", search };
    return {
      location,
      history: { state, replaceState: (_: unknown, __: string, url?: string | URL | null) => void (location.search = new URL(String(url), "http://x").search) },
      sessionStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) },
    };
  };
  expect(backFromPaying(tab(""), 1000)).toBe(0);
  const back = tab("?checkout_id=ch_1&order_id=ord_1&signature=x"), until = 1000 + PAYING_MS;
  expect([backFromPaying(back, 1000), back.location.search]).toEqual([until, ""]);
  // Asked again, reloaded or opened again: the same minute, not another.
  expect([backFromPaying(back, 2000), backFromPaying(tab(""), until - 1), backFromPaying(tab(""), until)]).toEqual([until, until, 0]);
  // A clock set back doesn't make it longer.
  expect(backFromPaying(tab(""), -10 * PAYING_MS)).toBe(0);
  const blocked = { ...tab("?checkout_id=ch_1"), sessionStorage: { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); }, removeItem: () => {} } };
  expect(backFromPaying(blocked, 1000)).toBe(until);
});

test("cancelling says what is kept before it is done", () => {
  expect(cancelText(payments("pro", "active"))).toBe(`You won’t be charged again. You keep Pro until ${until}, and then your account is on Free. Nothing you saved is deleted.`);
  expect(cancelText(payments("free", "active"))).toContain("If a payment already went through, you keep the time it paid for.");
  // The provider can fail to stop it, as it may already have.
  expect(cancelText(payments("free", "active", { refunded: true }))).toBe("This asks the payment provider to stop it now. It’s cancelled only once that’s confirmed here. If a payment already went through, you keep the time it paid for.");
  expect(cancelText(payments("plus", "active", { endsAt: null }))).toBe("You won’t be charged again. You keep Plus.");
});

function settingsUsage(payments?: Payments) {
  const client = new QueryClient();
  client.setQueryData<Usage>(usageSummaryKey, {
    quotas: { links: { used: 3, max: 500, windowSeconds: 3600, resetsAt: "2026-12-24T16:00:00.000Z" } },
    month: { start: "2026-12-01T00:00:00.000Z", links: 7, web: 7, apiKeys: [], slack: [], features: [] },
    ...(payments && { payments }),
  });
  return renderToStaticMarkup(<QueryClientProvider client={client}><UsageSection /></QueryClientProvider>).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

describe("Settings > Usage", () => {
  const usage = settingsUsage;
  test("on Free it offers both plans, with what each gives and costs, and says that the prices are for tests", () => {
    const text = usage(payments("free"));
    for (const part of ["Subscription", "Plus USD 5 a month 1,000 new links, 3,000 auto-tags and 4,000 lens evaluations a month", "Pro USD 10 a month 2,500 new links", "Keeps up to 50,000 links and 50 tags", "Choose Plus", "Choose Pro", "Test prices: no money moves."]) expect(text).toContain(part);
    expect(text).not.toMatch(/\$|EUR|Creem|Cancel subscription|You see the price/);
  });
  test("where the price isn't known it promises none", () => {
    const text = usage(payments("free", undefined, { plans: unpriced }));
    for (const part of ["Choose Plus", "Paid every month until you cancel. You see the price before you pay."]) expect(text).toContain(part);
    expect(text).not.toMatch(/USD|Test prices|you save/);
  });
  test("what a year costs, against 12 monthly payments", () => {
    const [plus, pro] = plans.map((offer) => priceText(offer, "year")!);
    expect([plain(plus!.total), plain(plus!.saving!)]).toEqual(["USD 50 a year", "12 monthly payments would be USD 60: you save USD 10 (2 months)."]);
    expect([plain(pro!.total), plain(pro!.saving!)]).toEqual(["USD 100 a year", "12 monthly payments would be USD 120: you save USD 20 (2 months)."]);
    expect(priceText(plans[0]!, "month")).toEqual({ total: "USD\u00a05 a month", saving: null });
    // It says only what the amounts give: other amounts, another saving or none.
    const saving = (month: number, year: number) => priceText({ ...plans[0]!, price: { month, year } }, "year")!.saving;
    expect([plain(saving(599, 6000)!), saving(500, 6000), saving(500, 7000)]).toEqual(["12 monthly payments would be USD 71.88: you save USD 11.88.", null, null]);
    expect([priceText(unpriced[0]!, "year"), priceText({ ...plans[0]!, price: { year: 5000 } }, "year")!.saving]).toEqual([null, null]);
  });
  test("it is paid by the month unless a year is chosen, and says that the limits don't change", () => {
    const text = usage(payments("free"));
    for (const part of ["How often you pay", "The limits are the same, and start over every month.", "Monthly", "Yearly", "Paid every month until you cancel"]) expect(text).toContain(part);
    const monthly = usage(payments("free", undefined, { every: ["month"] }));
    expect(monthly).toContain("Paid every month until you cancel");
    expect(monthly).not.toMatch(/How often|yearly/i);
  });
  test("a page left open for a year is continued as a year", () => {
    const state = payments("free", undefined, page(true, "pro", "year"));
    expect(subscriptionView(state).resume).toMatchObject({ offer: { id: "pro" }, every: "year" });
    expect(usage(state)).toContain("You started a payment of USD 100 for Pro, paid yearly, that isn’t confirmed");
  });
  test("with a payment page open it offers that one, and no way to open another", () => {
    const text = usage(payments("free", undefined, page(true)));
    for (const part of ["You started a payment of USD 5 for Plus", "Continue to payment", "Check again"]) expect(text).toContain(part);
    expect(text).not.toMatch(/Choose (Plus|Pro)|didn’t pay/);
    // On its way, there is nothing to pay at all.
    const waiting = usage(payments("free", undefined, page(false)));
    expect(waiting).toContain("Waiting for the payment to be confirmed");
    expect(waiting).not.toMatch(/Choose|Continue to payment/);
  });
  test("with a plan it says until when, and offers to cancel instead", () => {
    const text = usage(payments("plus", "active"));
    for (const part of ["Plus", `Renews on ${until} for USD 5.`, "Cancel subscription"]) expect(text).toContain(part);
    expect(text).not.toContain("Choose");
  });
  test("one that won't renew names no amount, and neither does one whose next payment isn't known", () => {
    for (const state of [payments("plus", "scheduled_cancel"), yearly("plus", "canceled"), payments("plus", "active", { renewsAt: null }), payments("plus"), payments("plus", undefined, { endsAt: null })]) expect(usage(state)).not.toContain("USD");
  });
  test("without payments on the server there is nothing about them, here or in the search", () => {
    expect(usage()).not.toMatch(/subscri|plan|choose|cancel|renew/i);
    const options = (on: boolean) => settingsOptions({ feedback: false, slack: null, keys: [], google: false, payments: on });
    for (const query of ["subscription", "upgrade", "billing"]) {
      expect(searchSettings(options(false), query)).toEqual([]);
      expect(searchSettings(options(true), query).map((o) => o.title)).toEqual(["Subscription"]);
    }
  });
});
