// FAC-176: what Settings > Usage says and offers for each state of a subscription, and that it says nothing on a server
// without payments. What it does with a click, the waiting and the dialog are in the verify-linklog journey subscription.ts.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { searchSettings, settingsOptions } from "../src/components/settings/options";
import { UsageSection } from "../src/components/settings/UsageSection";
import { usageSummaryKey } from "../src/entities";
import { backFromPaying, PAYING_MS } from "../src/lib/back-from-paying";
import { cancelText, changeText, priceText, subscriptionView, waitingFor } from "../src/lib/subscription";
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

/** The same, where how often it is paid can change: `next` from the end of what was paid on. */
const renewing = (now: PayEvery, next: PayEvery, status = "active", asked?: PayEvery) =>
  payments("plus", status, { subscription: { plan: "plus", every: now, status }, renewal: { every: next, at: endsAt, ...(asked && { asked }) } });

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
    ["Free, its end not confirmed", payments("free", "scheduled_cancel"), { name: "Free", says: /still open.*Cancel.*choose a plan again/, choose: false, cancel: true, confirming: false }],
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
      const { text, resume: offer, periods, ...view } = subscriptionView({ ...state, plans: unpriced });
      expect([view, offer?.offer.id ?? null, periods]).toEqual([rest, resume, null]);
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
  test("with nothing chosen it says that both periods are the same, what each costs, and offers the other", () => {
    for (const [now, other] of [["month", "year"], ["year", "month"]] as const) {
      const text = usage(renewing(now, now)), [is, not] = now === "month" ? ["Monthly for USD 5", "yearly"] : ["Yearly for USD 50", "monthly"];
      for (const part of [`Renews on ${until} for ${is.split("for ")[1]}.`, `Current period ${is}, until ${until}`, `Next period ${is}, from ${until}`, `Switch to ${not}`]) expect(text).toContain(part);
      expect(text).not.toMatch(/Keep (monthly|yearly)|from then on/);
      expect(subscriptionView(renewing(now, now)).periods).toEqual({ now, next: now, asked: undefined, until, at: endsAt, failed: false, price: { month: 500, year: 5000 } });
      expect(changeText(other, subscriptionView(renewing(now, now)).periods!)).toStartWith(`Nothing is charged now, and you keep the ${now} you already paid for.`);
    }
  });
  test("once chosen, what it is now, what comes next, from when and for how much, and how to undo it", () => {
    for (const [now, next, due] of [["month", "year", "USD 50"], ["year", "month", "USD 5"]] as const) {
      const text = usage(renewing(now, next));
      for (const part of [`Plus, paid ${now}ly`, `Renews on ${until} for ${due}, and from then on it’s paid ${next}ly.`, `${now === "month" ? "Monthly for USD 5" : "Yearly for USD 50"}, until ${until}`, `${next === "month" ? "Monthly" : "Yearly"} for ${due}, from ${until}`, `Keep ${now}ly`]) expect(text).toContain(part);
      expect(text).not.toMatch(/Switch to|Choose/);
      expect(cancelText(renewing(now, next))).toContain(`You won’t be charged again. It won’t change to ${next}ly either. You keep Plus until ${until}`);
      expect(cancelText(renewing(now, now))).not.toContain("either");
    }
  });
  test("before it is confirmed: how much, on which date, that nothing is charged now and what stays", () => {
    const pro = (now: PayEvery) => subscriptionView(payments("pro", "active", { subscription: { plan: "pro", every: now, status: "active" }, renewal: { every: now, at: endsAt } })).periods!;
    const rest = "Your limits stay the same and still start over every month. You can undo this until that date.";
    expect(plain(changeText("year", subscriptionView(renewing("month", "month")).periods!)).split("\n\n")).toEqual([
      "Nothing is charged now, and you keep the month you already paid for.",
      `On ${until}, when it ends, you pay USD 50 for a year, and again every year until you cancel. 12 monthly payments would be USD 60: you save USD 10 (2 months).`,
      rest,
    ]);
    expect(plain(changeText("month", subscriptionView(renewing("year", "year")).periods!)).split("\n\n")).toEqual([
      "Nothing is charged now, and you keep the year you already paid for.",
      `On ${until}, when it ends, you pay USD 5 for a month, and again every month until you cancel. 12 monthly payments are USD 60, which is USD 10 more than a year.`,
      rest,
    ]);
    expect(plain(changeText("year", pro("month")))).toContain(`On ${until}, when it ends, you pay USD 100 for a year, and again every year until you cancel. 12 monthly payments would be USD 120: you save USD 20 (2 months).`);
    expect(plain(changeText("month", pro("year")))).toContain("you pay USD 10 for a month, and again every month until you cancel. 12 monthly payments are USD 120, which is USD 20 more than a year.");
  });
  test("after a failed payment the dialog doesn't promise the charge either", () => {
    expect(plain(changeText("year", subscriptionView(renewing("month", "month", "past_due")).periods!))).toContain(`Your last payment didn’t go through. If it does, from ${until} you pay USD 50 for a year, and again every year until you cancel.`);
  });
  test("a cancellation asked for in this tab and not confirmed: no renewal, amount or change is promised meanwhile", () => {
    for (const state of [renewing("month", "month"), renewing("month", "year"), renewing("year", "month", "active", "year"), renewing("year", "year", "past_due"), payments("pro", "active", { renewsAt: "2026-12-30T12:00:00.000Z" })]) {
      const { text, periods, cancel } = subscriptionView(state, false, true);
      expect(text).toMatch(new RegExp(`You keep (Plus|Pro) until ${until}\\.$`));
      expect(text).not.toMatch(/USD|Renews|from then on/);
      expect([periods, cancel]).toEqual([null, true]);
    }
    // Confirmed, it says what it always says.
    expect(subscriptionView(payments("plus", "scheduled_cancel"), false, true)).toEqual(subscriptionView(payments("plus", "scheduled_cancel")));
  });
  test("the same on Free, whose payment may have been made or not", () => {
    for (const state of [payments("free", "active"), payments("free", "past_due"), payments("free", "active", { renewal: { every: "year", at: null } }), payments("free", "active", page(false))]) {
      const { text, cancel, confirming, choose } = subscriptionView(state, false, true);
      expect(text).toBe("You asked to cancel. If a payment already went through, you keep the time it paid for.");
      expect([cancel, choose, confirming]).toEqual([true, false, subscriptionView(state).confirming]);
    }
    expect(subscriptionView(payments("free", "canceled"), false, true)).toEqual(subscriptionView(payments("free", "canceled")));
  });
  test("a change whose price isn't known is not offered: nobody agrees to an amount they can't see", () => {
    for (const state of [{ ...renewing("month", "month"), plans: unpriced }, { ...renewing("month", "month"), plans: unpriced.map((p) => ({ ...p, price: { month: 500 } })) }]) {
      expect(subscriptionView(state).periods).toBeNull();
      expect(usage(state)).not.toMatch(/Next period|Switch to/);
    }
  });
  test("a cancelled one, one under another plan given by hand and a server that can't change it show no next period", () => {
    for (const state of [payments("plus", "scheduled_cancel"), payments("plus", "active"), payments("pro", "active", { endsAt: null, subscription: { plan: "plus", every: "month", status: "active" }, renewal: { every: "month", at: endsAt } }), payments("plus", "active", { renewal: { every: "year", at: null } })]) {
      expect(subscriptionView(state).periods).toBeNull();
      expect(usage(state)).not.toMatch(/Current period|Next period|Switch to|Keep monthly/);
    }
  });
  test("a change that will be charged shows also under a plan given by hand with no end", () => {
    const text = usage({ ...renewing("month", "year"), endsAt: null });
    for (const part of ["You have Plus with no end date", `Yearly for USD 50, from ${until}`, "Keep monthly"]) expect(text).toContain(part);
  });
  test("after a failed payment the next period is not certain, and the change can still be withdrawn", () => {
    const text = usage(renewing("month", "year", "past_due"));
    expect(text).toContain("Next period Yearly for USD 50, if the payment goes through.");
    expect(text).toContain("Keep monthly");
  });
  test("asked for and not confirmed, in any tab: it says so, and it can be taken back", () => {
    const text = usage(renewing("month", "month", "active", "year"));
    for (const part of [`Renews on ${until}.`, `Monthly for USD 5, from ${until}. You asked for yearly, for USD 50, and it isn’t confirmed yet.`, "Switching…", "Keep monthly", "Waiting for the change to be confirmed"]) expect(text).toContain(part);
    const withdrawing = usage(renewing("month", "year", "active", "month"));
    for (const part of [`Yearly for USD 50, from ${until}. You asked for monthly, for USD 5, and it isn’t confirmed yet.`, "Keep monthly", "Switch to yearly"]) expect(withdrawing).toContain(part);
    expect(withdrawing).not.toContain("from then on");
    expect(cancelText(renewing("month", "month", "active", "year"))).toContain("It won’t change to yearly either.");
  });
  test("over, with the renewal not confirmed, it waits for the payment that was chosen", () => {
    expect(subscriptionView(payments("free", "active", { renewal: { every: "year", at: null } })).text).toStartWith("The payment of USD\u00a050 for Plus, paid yearly, hasn’t been confirmed yet");
  });
  test("over, with what was asked for not confirmed either, it doesn't say how the payment is", () => {
    expect(subscriptionView(payments("free", "active", { renewal: { every: "month", asked: "year", at: null } })).text).toStartWith("The payment for your subscription hasn’t been confirmed yet");
  });
  test("the page waits while the server says that a change isn't confirmed, but not over a cancellation", () => {
    expect(waitingFor(false, subscriptionView(renewing("month", "month", "active", "year")))).toBe("change");
    expect(waitingFor(true, subscriptionView(renewing("month", "month", "active", "year")))).toBe("cancel");
    for (const state of [renewing("month", "year"), renewing("month", "month"), payments("plus", "scheduled_cancel")]) expect(waitingFor(false, subscriptionView(state))).toBeNull();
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
    // Two answers are possible until it is confirmed, so the day has no amount.
    expect(subscriptionView(renewing("month", "month", "active", "year")).text).toBe(`Renews on ${until}.`);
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
