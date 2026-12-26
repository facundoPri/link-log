// FAC-176: the amounts of the payment simulator (the owner's, 2026-12-26). They are for tests only and written once, in
// qa/video/fake-creem.ts: what Settings shows, what the simulator charges and what its events say all come from there, and
// no deployed Worker has any. What the page says with them is in tests/subscription-ui.test.tsx.
import { afterEach, expect, test } from "bun:test";
import { FAKE_CREEM_ENV, FAKE_PRODUCTS } from "../qa/video/fake-creem";
import { paymentsWorker, unseal } from "./support/payments";

afterEach(unseal);

const prices = async (overrides: Record<string, unknown> = {}) => {
  const w = await paymentsWorker(overrides), { cookie } = await w.signIn("a@example.test");
  const { payments } = (await (await w.call("/api/usage/summary", { cookie })).json()) as { payments: { plans: { id: string; price?: object }[] } };
  return Object.fromEntries(payments.plans.map((p) => [p.id, p.price]));
};

test("Plus is USD 5 a month or 50 a year and Pro 10 or 100, in cents, the same for the simulator and for the page", async () => {
  expect(Object.values(FAKE_PRODUCTS).map((p) => [p.name, p.billing_period, p.price])).toEqual([["Plus", "every-month", 500], ["Pro", "every-month", 1000], ["Plus", "every-year", 5000], ["Pro", "every-year", 10_000]]);
  expect(await prices()).toEqual({ plus: { month: 500, year: 5000 }, pro: { month: 1000, year: 10_000 } });
});

test("the QA instance is set up with those amounts, and with the rest of the fake's configuration", async () => {
  const { default: config } = (await import("../qa/video/wrangler.qa.jsonc")) as unknown as { default: { vars: Record<string, string> } };
  expect(Object.fromEntries(Object.entries(config.vars).filter(([key]) => key.startsWith("CREEM_")))).toEqual(FAKE_CREEM_ENV);
});

test("only the month is priced where only the month is sold", async () => {
  expect(await prices({ CREEM_PRODUCT_PLUS_YEARLY: undefined, CREEM_PRODUCT_PRO_YEARLY: undefined })).toEqual({ plus: { month: 500 }, pro: { month: 1000 } });
});

test("without the simulator there is no price, whatever the configuration says: they are not Creem's", async () => {
  for (const CREEM_SIMULATOR of [undefined, "0", "true"]) expect(await prices({ CREEM_SIMULATOR })).toEqual({ plus: undefined, pro: undefined });
});
