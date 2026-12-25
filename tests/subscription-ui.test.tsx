// FAC-176: what Settings > Usage says and offers for each state of a subscription, and that it says nothing on a server
// without payments. What it does with a click, the waiting and the dialog are in the verify-linklog journey subscription.ts.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { searchSettings, settingsOptions } from "../src/components/settings/options";
import { UsageSection } from "../src/components/settings/UsageSection";
import { usageSummaryKey } from "../src/entities";
import { cancelText, subscriptionView, waitingFor } from "../src/lib/subscription";
import type { Payments, Usage } from "../src/types";

const endsAt = "2027-01-24T12:00:00.000Z";
const until = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(endsAt));
const plans: Payments["plans"] = [
  { id: "plus", name: "Plus", links: 1000, autotags: 3000, lenses: 4000, saved: 10_000, tags: 30 },
  { id: "pro", name: "Pro", links: 2500, autotags: 6000, lenses: 8000, saved: 50_000, tags: 50 },
];
const payments = (plan: Payments["plan"], status?: string, over: Partial<Payments> = {}): Payments =>
  ({ plan, endsAt: plan === "free" ? null : endsAt, subscription: status ? { plan: "plus", status } : null, plans, ...over });

describe("each state", () => {
  const states: [string, Payments, { name: string; says: RegExp; choose: boolean; cancel: boolean; confirming: boolean }][] = [
    ["Free", payments("free"), { name: "Free", says: /Choose a plan/, choose: true, cancel: false, confirming: false }],
    ["Free, cancelled before", payments("free", "canceled"), { name: "Free", says: /Choose a plan/, choose: true, cancel: false, confirming: false }],
    ["Free, with a payment on its way", payments("free", "active"), { name: "Free", says: /^The payment for your subscription hasn’t been confirmed yet/, choose: false, cancel: true, confirming: true }],
    ["Free, after a failed payment", payments("free", "past_due"), { name: "Free", says: /payment didn’t go through.*Cancel.*choose a plan again/, choose: false, cancel: true, confirming: false }],
    ["Free, unpaid", payments("free", "unpaid"), { name: "Free", says: /payment didn’t go through/, choose: false, cancel: true, confirming: false }],
    ["Free, its end not confirmed", payments("free", "scheduled_cancel"), { name: "Free", says: /still open.*Cancel.*choose a plan again/, choose: false, cancel: true, confirming: false }],
    ["Free, any other status", payments("free", "expired"), { name: "Free", says: /still open/, choose: false, cancel: true, confirming: false }],
    ["Plus", payments("plus", "active"), { name: "Plus", says: new RegExp(`^Renews on ${until}`), choose: false, cancel: true, confirming: false }],
    ["Pro", payments("pro", "active"), { name: "Pro", says: /^Renews on/, choose: false, cancel: true, confirming: false }],
    ["Plus, after a failed payment", payments("plus", "past_due"), { name: "Plus", says: new RegExp(`payment didn’t go through.*You keep Plus until ${until}`), choose: false, cancel: true, confirming: false }],
    ["Plus, to be cancelled", payments("plus", "scheduled_cancel"), { name: "Plus", says: new RegExp(`^Ends on ${until}.*won’t renew`), choose: false, cancel: false, confirming: false }],
    ["Plus, cancelled", payments("plus", "canceled"), { name: "Plus", says: new RegExp(`^Ends on ${until}.*won’t renew`), choose: false, cancel: false, confirming: false }],
    ["Plus, any other status", payments("plus", "paused"), { name: "Plus", says: new RegExp(`^You keep Plus until ${until}`), choose: false, cancel: true, confirming: false }],
    ["Plus given by hand", payments("plus", undefined, { endsAt: null }), { name: "Plus", says: /no end date/, choose: false, cancel: false, confirming: false }],
    ["Plus given by hand until a day", payments("plus"), { name: "Plus", says: new RegExp(`^You keep Plus until ${until}`), choose: false, cancel: false, confirming: false }],
    ["Plus given by hand, over a subscription", payments("plus", "active", { endsAt: null }), { name: "Plus", says: /no end date/, choose: false, cancel: true, confirming: false }],
  ];
  for (const [name, state, { says, ...rest }] of states)
    test(name, () => {
      const { text, ...view } = subscriptionView(state);
      expect(view).toEqual(rest);
      expect(text).toMatch(says);
    });
});

test("the page waits for what this tab asked for, until the server says it happened", () => {
  const waits = (asked: "payment" | "cancel" | null, state: Payments) => waitingFor(asked, subscriptionView(state));
  expect(waits("payment", payments("free"))).toBe("payment");
  expect(waits("payment", payments("plus", "active"))).toBeNull();
  expect(waits("cancel", payments("plus", "active"))).toBe("cancel");
  for (const status of ["scheduled_cancel", "canceled"]) expect(waits("cancel", payments("plus", status))).toBeNull();
  expect(waits("cancel", payments("free", "canceled"))).toBeNull();
  // A payment not confirmed yet is waited for even if another tab started it, but not over a cancellation asked for here.
  for (const asked of [null, "payment"] as const) expect(waits(asked, payments("free", "active"))).toBe("payment");
  expect(waits("cancel", payments("free", "active"))).toBe("cancel");
  for (const state of [payments("free"), payments("plus", "active"), payments("free", "past_due")]) expect(waits(null, state)).toBeNull();
});

test("cancelling says what is kept before it is done", () => {
  expect(cancelText(payments("pro", "active"))).toBe(`You won’t be charged again. You keep Pro until ${until}, and then your account is on Free. Nothing you saved is deleted.`);
  expect(cancelText(payments("free", "active"))).toContain("If a payment already went through, you keep the month it paid for.");
  expect(cancelText(payments("plus", "active", { endsAt: null }))).toBe("You won’t be charged again. You keep Plus.");
});

describe("Settings > Usage", () => {
  const usage = (payments?: Payments) => {
    const client = new QueryClient();
    client.setQueryData<Usage>(usageSummaryKey, {
      quotas: { links: { used: 3, max: 500, windowSeconds: 3600, resetsAt: "2026-12-24T16:00:00.000Z" } },
      month: { start: "2026-12-01T00:00:00.000Z", links: 7, web: 7, apiKeys: [], slack: [], features: [] },
      ...(payments && { payments }),
    });
    return renderToStaticMarkup(<QueryClientProvider client={client}><UsageSection /></QueryClientProvider>).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  };
  test("on Free it offers both plans with what each gives, and no price", () => {
    const text = usage(payments("free"));
    for (const part of ["Subscription", "Choose Plus", "Choose Pro", "1,000 new links, 3,000 auto-tags and 4,000 lens evaluations a month", "Keeps up to 50,000 links and 50 tags"]) expect(text).toContain(part);
    expect(text).not.toMatch(/\$|USD|EUR|Creem|Cancel subscription/);
  });
  test("with a plan it says until when, and offers to cancel instead", () => {
    const text = usage(payments("plus", "active"));
    for (const part of ["Plus", `Renews on ${until}`, "Cancel subscription"]) expect(text).toContain(part);
    expect(text).not.toContain("Choose");
  });
  test("without payments on the server there is nothing about them, here or in the search", () => {
    expect(usage()).not.toMatch(/subscri|plan|choose|cancel|renew/i);
    const options = (on: boolean) => settingsOptions({ admin: false, feedback: false, slack: null, keys: [], google: false, payments: on });
    for (const query of ["subscription", "upgrade", "billing"]) {
      expect(searchSettings(options(false), query)).toEqual([]);
      expect(searchSettings(options(true), query).map((o) => o.title)).toEqual(["Subscription"]);
    }
  });
});
