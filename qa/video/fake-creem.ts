// A fake of Creem's API for the Worker tests and the QA Worker (worker-entry.ts): the calls worker/creem.ts makes,
// answered as its documentation describes them (docs/plans-and-quotas.md lists the pages). `checkout_url` carries what
// the checkout asked for: a test reads it to build the events that buying would send (creem-events.ts), and the QA Worker
// opens a page of its own from it (creem-simulator.ts). What became of each checkout is kept by whoever runs it.
const IDS = {
  CREEM_PRODUCT_PLUS: "prod_qaFakePlus",
  CREEM_PRODUCT_PRO: "prod_qaFakePro",
  CREEM_PRODUCT_PLUS_YEARLY: "prod_qaFakePlusYearly",
  CREEM_PRODUCT_PRO_YEARLY: "prod_qaFakeProYearly",
};
/**
 * What the fake sells, as Creem keeps it. `price`: in US cents. These are the owner's amounts to test with (2026-12-26),
 * not final prices, and this is where to change them. Linklog gets them in `CREEM_SIMULATOR_PRICES`, below.
 */
export const FAKE_PRODUCTS: Record<string, { name: string; billing_period: "every-month" | "every-year"; price: number }> = {
  [IDS.CREEM_PRODUCT_PLUS]: { name: "Plus", billing_period: "every-month", price: 500 },
  [IDS.CREEM_PRODUCT_PRO]: { name: "Pro", billing_period: "every-month", price: 1000 },
  [IDS.CREEM_PRODUCT_PLUS_YEARLY]: { name: "Plus", billing_period: "every-year", price: 5000 },
  [IDS.CREEM_PRODUCT_PRO_YEARLY]: { name: "Pro", billing_period: "every-year", price: 10_000 },
};
/** The configuration of a Worker that has the fake for Creem. wrangler.qa.jsonc repeats it (tests/payments-prices.test.ts). */
export const FAKE_CREEM_ENV = {
  CREEM_API_KEY: "creem_test_qa-fake-key",
  CREEM_WEBHOOK_SECRET: "qa-fake-creem-webhook-secret",
  ...IDS,
  CREEM_SIMULATOR: "1",
  CREEM_SIMULATOR_PRICES: JSON.stringify(Object.fromEntries(Object.entries(FAKE_PRODUCTS).map(([id, { price }]) => [id, price]))),
};
/** Not a real host: nothing answers it. */
export const FAKE_CHECKOUT_ORIGIN = "https://checkout.creem.qa.example";

/** Where worker/creem.ts asks for what Creem has no documented call for. */
const SIMULATOR_HOST = "creem-simulator.invalid";
/** Creem's hosts, the live one included: a fake that ignored it would let a call to it out. And the simulator's own. */
export const isCreem = (hostname: string) => /(^|\.)creem\.io$/.test(hostname) || hostname === SIMULATOR_HOST;

/** A checkout as Creem returns it. `subscription`: once it is completed. */
export type FakeCheckout = Record<string, any> & { id: string; status: "pending" | "processing" | "completed" | "expired"; checkout_url: string };
type Awaitable<T> = T | Promise<T>;
export type FakeCheckouts = { get(id: string): Awaitable<FakeCheckout | undefined>; set(id: string, checkout: FakeCheckout): unknown };

/** What whoever runs the fake does about a subscription that Linklog changes. */
export type FakeSubscriptions = {
  cancelled(id: string, mode: "immediate" | "scheduled"): Awaitable<unknown>;
  /** Has it renew as `productId` when the period that ends at `periodEnd` does, and gives the date of that change. Null: it can't. */
  renewAs(id: string, productId: string, periodEnd: number): Awaitable<number | null>;
};

const refuse = (status: number, message: string) => Response.json({ trace_id: "qa", status, error: "Error", message: [message] }, { status });

export async function fakeCreem(request: Request, checkouts: FakeCheckouts, subscriptions?: FakeSubscriptions): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === SIMULATOR_HOST) {
    const id = /^\/v1\/subscriptions\/([^/]+)\/next-product$/.exec(url.pathname)?.[1];
    if (request.method !== "POST" || !id) return refuse(404, "Not found.");
    const { product_id, period_end } = (await request.json()) as { product_id: string; period_end: number };
    if (!Object.hasOwn(FAKE_PRODUCTS, product_id)) return refuse(404, "Product not found.");
    const at = subscriptions ? await subscriptions.renewAs(id, product_id, period_end) : Date.now();
    return at ? Response.json({ id, next_product: product_id, updated_at: new Date(at).toISOString() }) : refuse(409, "It is not in force, or its period is another.");
  }
  if (url.host !== "test-api.creem.io") return refuse(403, "The fake only plays the test API.");
  if (request.headers.get("x-api-key") !== FAKE_CREEM_ENV.CREEM_API_KEY) return refuse(401, "Invalid API key.");
  const body = (await request.json().catch(() => ({}))) as Record<string, any>;
  if (request.method === "POST" && url.pathname === "/v1/checkouts") {
    if (!Object.hasOwn(FAKE_PRODUCTS, body.product_id)) return refuse(404, "Product not found.");
    const id = `ch_${crypto.randomUUID().replaceAll("-", "")}`;
    const page = new URL(`${FAKE_CHECKOUT_ORIGIN}/${id}`);
    page.searchParams.set("asked", JSON.stringify(body));
    const checkout: FakeCheckout = { id, object: "checkout", mode: "test", status: "pending", product: body.product_id, request_id: body.request_id, metadata: body.metadata, success_url: body.success_url, checkout_url: page.href };
    await checkouts.set(id, checkout);
    return Response.json(checkout);
  }
  if (request.method === "GET" && url.pathname === "/v1/checkouts") {
    const checkout = await checkouts.get(url.searchParams.get("checkout_id") ?? "");
    return checkout ? Response.json(checkout) : refuse(404, "Checkout not found.");
  }
  const cancel = /^\/v1\/subscriptions\/([^/]+)\/cancel$/.exec(url.pathname);
  if (request.method === "POST" && cancel) {
    if (body.mode !== "immediate" && body.mode !== "scheduled") return refuse(400, "mode must be immediate or scheduled.");
    // Its documentation gives no default for what happens at the end, so asking without saying it is a mistake here.
    if (body.mode === "scheduled" && body.onExecute !== "cancel") return refuse(400, "The fake only cancels: send onExecute.");
    await subscriptions?.cancelled(cancel[1]!, body.mode);
    return Response.json({ id: cancel[1], object: "subscription", status: body.mode === "immediate" ? "canceled" : "scheduled_cancel" });
  }
  return refuse(404, "Not found.");
}
