// Creem's webhook events, with the fields of its documented samples (https://docs.creem.io/code/webhooks) that say
// something about a subscription, and signed the way Creem signs them: the hex HMAC-SHA256 of the raw body. For the
// Worker tests and the verify-linklog journeys. Every id, date and amount is made up.
import { FAKE_CHECKOUT_ORIGIN, FAKE_CREEM_ENV, FAKE_PRODUCTS } from "./fake-creem";

const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 22)}`;
const iso = (ms: number) => new Date(ms).toISOString();

export type Status = "active" | "canceled" | "unpaid" | "paused" | "trialing" | "scheduled_cancel" | "past_due";
export type CreemEvent = { id: string; eventType: string; created_at: number; object: Record<string, any> };
type Period = { start: number; end: number };

/** What a product costs, in cents. One that is no plan has no price of its own. */
const priceOf = (productId: string) => FAKE_PRODUCTS[productId]?.price ?? 100;

/** Where the QA Worker serves the payment page (creem-simulator.ts) that stands in for `FAKE_CHECKOUT_ORIGIN`. */
export const SIMULATOR_PATH = "/api/__qa/creem";

/** What the checkout page behind `checkoutUrl` (fake-creem.ts) was asked for. */
export function askedOf(checkoutUrl: string) {
  const url = new URL(checkoutUrl);
  if (url.origin !== FAKE_CHECKOUT_ORIGIN && !url.pathname.startsWith(`${SIMULATOR_PATH}/`)) throw new Error(`Not a fake checkout: ${url.origin}`);
  return { checkoutId: url.pathname.split("/").at(-1)!, ...(JSON.parse(url.searchParams.get("asked")!) as { product_id: string; request_id: string; success_url: string; metadata: Record<string, string> }) };
}

/** Where Creem sends the browser back after paying: the success URL with the ids its quickstart documents. */
export function returnUrl(checkoutUrl: string) {
  const { success_url, checkoutId, product_id } = askedOf(checkoutUrl);
  const back = new URL(success_url);
  for (const [k, v] of Object.entries({ checkout_id: checkoutId, order_id: id("ord"), customer_id: id("cust"), product_id })) back.searchParams.set(k, v);
  return back.href;
}

/** Whoever pays for it, the same in every event and answer about it. */
export const customerOf = (subscriptionId: string) => `cust_${subscriptionId.slice(4)}`;

/**
 * One subscription as Creem would report it. `metadata: false` leaves the checkout's metadata out of the subscription's own events:
 * Creem's samples show it there, but no page says it is copied.
 */
export function creemSubscription(checkoutUrl: string, { metadata = true, subscriptionId = id("sub") } = {}) {
  const asked = askedOf(checkoutUrl), customer = { id: customerOf(subscriptionId), object: "customer", email: "buyer@example.test", country: "AR" };
  const product = (productId: string, over = {}) => ({ id: productId, object: "product", name: "Validation", price: priceOf(productId), currency: "USD", billing_type: "recurring", billing_period: FAKE_PRODUCTS[productId]?.billing_period ?? "every-month", ...over });
  const price = priceOf(asked.product_id);
  const event = (eventType: string, at: number, object: Record<string, any>): CreemEvent => ({ id: id("evt"), eventType, created_at: at, object: { ...object, mode: "test" } });
  type Over = { productId?: string; product?: object; updatedAt?: number; /** The payment, where one of the same period is another. */ transaction?: string };
  /** A payment as every event about it names it: the same one each time it is told. */
  const transaction = (period: Period, { productId = asked.product_id, transaction: named }: Over = {}) => ({
    id: named ?? `tran_${subscriptionId.slice(4)}${period.start}`, object: "transaction", amount: priceOf(productId), amount_paid: priceOf(productId), currency: "USD", type: "invoice", subscription: subscriptionId, customer: null, period_start: period.start, period_end: period.end,
  });
  const subscription = (status: Status, at: number, period: Period, { productId = asked.product_id, product: over, updatedAt = at }: Over = {}) => ({
    id: subscriptionId, object: "subscription", product: product(productId, over), customer, collection_method: "charge_automatically", status,
    current_period_start_date: iso(period.start), current_period_end_date: iso(period.end), canceled_at: status === "canceled" ? iso(at) : null,
    created_at: iso(period.start), updated_at: iso(updatedAt), ...(metadata ? { metadata: asked.metadata } : {}),
  });
  return {
    id: subscriptionId,
    completed: (at: number) => event("checkout.completed", at, { id: asked.checkoutId, object: "checkout", request_id: asked.request_id, status: "completed", product: product(asked.product_id), customer, subscription: { id: subscriptionId, object: "subscription", status: "active" }, metadata: asked.metadata }),
    /** A payment collected, the first or a renewal, for `period`. */
    paid: (at: number, period: Period, over: Over = {}) => event("subscription.paid", at, {
      ...subscription("active", at, period, over),
      last_transaction: { ...transaction(period, over), status: "paid", created_at: at },
    }),
    /** The end of a period that was not to renew, told as `subscription.expired`: hours later, and already `canceled`. */
    ended: (at: number, period: Period, over: Over = {}) => event("subscription.expired", at, subscription("canceled", at, period, over)),
    /** Any other event about the subscription: `subscription.<name>`. */
    is: (name: "active" | "update" | "canceled" | "scheduled_cancel" | "past_due" | "unpaid" | "expired" | "paused" | "trialing", at: number, period: Period, over: Over = {}) =>
      event(`subscription.${name}`, at, subscription(name === "update" || name === "expired" ? "active" : name, at, period, over)),
    /** The payment for `period` given back: all of it, or `amount` cents. */
    refund: (at: number, period: Period, { amount, ...over }: Over & { amount?: number } = {}) => event("refund.created", at, { id: id("ref"), object: "refund", status: "succeeded", refund_amount: amount ?? priceOf(over.productId ?? asked.product_id), refund_currency: "USD", reason: "requested_by_customer", transaction: { ...transaction(period, over), refunded_amount: amount ?? priceOf(over.productId ?? asked.product_id), status: amount === undefined ? "refunded" : "partialRefund" }, subscription: { id: subscriptionId, object: "subscription", status: "canceled", ...(metadata ? { metadata: asked.metadata } : {}) }, customer, created_at: at }),
    /** Of the first payment: what was bought at the checkout. */
    dispute: (at: number) => event("dispute.created", at, { id: id("disp"), object: "dispute", amount: price, currency: "USD", subscription: { id: subscriptionId, object: "subscription", status: "active", ...(metadata ? { metadata: asked.metadata } : {}) }, customer }),
  };
}

export async function creemSignature(body: string, secret = FAKE_CREEM_ENV.CREEM_WEBHOOK_SECRET) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A signed event, as Creem would POST it to `origin`. */
export async function signedEvent(origin: string, event: unknown, secret?: string) {
  const body = JSON.stringify(event);
  return new Request(`${origin}/api/payments/events`, { method: "POST", headers: { "content-type": "application/json", "creem-signature": await creemSignature(body, secret) }, body });
}
/** POSTs a signed event to a running instance. */
export const postCreemEvent = async (origin: string, event: unknown, secret?: string) => fetch(await signedEvent(origin, event, secret));
