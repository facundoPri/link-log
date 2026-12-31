// Creem, the payment provider: its configuration, the calls Linklog makes to it and the signature of its webhooks.
// What its documentation says, and what it leaves unsaid, is in docs/plans-and-quotas.md. What an event means for an
// account is in worker/payments.ts. Never log the key, the secret or an id of the provider's.
import { isLocalEnv, type AppEnv } from "./config";
import { HttpError } from "./http/context";
import type { PlanId } from "./plans";
import type { PayEvery } from "../src/types";

export type PaidPlan = Exclude<PlanId, "free">;
/** What one of Creem's products sells: a plan, charged every month or every year. `price`: in US cents, only the simulator's. */
export type Product = { id: string; plan: PaidPlan; every: PayEvery; price?: number };
export type Creem = {
  apiKey: string;
  webhookSecret: string;
  products: Product[];
  /** The simulator (qa/video) plays Creem, so what is only approved with it is on offer too. */
  simulated: boolean;
};

/** The test API, the only one this code can call. Live charging needs a change here, not only a key. */
const API = "https://test-api.creem.io/v1";
/** Where the same calls go with the simulator. A `.invalid` name never resolves: without the QA Worker, which answers for it, they fail. */
const SIMULATOR = "https://creem-simulator.invalid/v1";
const TIMEOUT_MS = 10_000;

/**
 * Null while payments are off: every payment route is then 404. They are on only in a local or test environment, with a
 * test key, the secret and the monthly product of each plan. A plan is also sold by the year with both yearly products;
 * with one alone, or one product for two things, the configuration is a mistake and nothing is on. The owner has
 * approved nothing else. The simulator also needs the price of each product: nobody is asked to agree to an amount the
 * page can't show.
 */
export function creemConfig(env: Env): Creem | null {
  if (!isLocalEnv(String(env.APP_ENV ?? "") as AppEnv)) return null;
  const apiKey = env.CREEM_API_KEY?.trim(), webhookSecret = env.CREEM_WEBHOOK_SECRET?.trim();
  const product = (plan: PaidPlan, every: PayEvery, id = "") => (id.trim() ? [{ plan, every, id: id.trim() }] : []);
  const products = [...product("plus", "month", env.CREEM_PRODUCT_PLUS), ...product("pro", "month", env.CREEM_PRODUCT_PRO), ...product("plus", "year", env.CREEM_PRODUCT_PLUS_YEARLY), ...product("pro", "year", env.CREEM_PRODUCT_PRO_YEARLY)];
  const monthly = products.filter((p) => p.every === "month").length, yearly = products.length - monthly;
  if (!apiKey?.startsWith("creem_test_") || !webhookSecret || monthly !== 2 || yearly === 1 || new Set(products.map((p) => p.id)).size < products.length) return null;
  if (env.CREEM_SIMULATOR !== "1") return { apiKey, webhookSecret, products, simulated: false };
  const prices = pricesIn(env.CREEM_SIMULATOR_PRICES), priced = products.map((p) => ({ ...p, price: prices[p.id] as number }));
  return priced.every(({ price }) => Number.isSafeInteger(price) && price > 0) ? { apiKey, webhookSecret, products: priced, simulated: true } : null;
}
function pricesIn(json = ""): Record<string, unknown> {
  try {
    return Object(JSON.parse(json));
  } catch {
    return {};
  }
}

const call = ({ apiKey, simulated }: Creem, path: string, init: RequestInit) =>
  fetch((simulated ? SIMULATOR : API) + path, {
    ...init,
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    // A redirect would take the key somewhere else.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
const post = (creem: Creem, path: string, body: unknown) => call(creem, path, { method: "POST", body: JSON.stringify(body) });

/** Every failure of these calls says the same: nothing is known, so nothing changes. */
export function unavailable(event: string, message: string, error: unknown) {
  console.error(JSON.stringify({ event, error: error instanceof Error ? error.message.slice(0, 80) : "unknown" }));
  return new HttpError(502, message, "payments-unavailable");
}

/** The page where the user pays. `ref` is all Creem learns about who they are: it asks for the rest itself. */
export async function createCheckout(creem: Creem, { product, ref, successUrl }: { product: Product; ref: string; successUrl: string }): Promise<{ id: string; url: string }> {
  try {
    const res = await post(creem, "/checkouts", { product_id: product.id, request_id: ref, success_url: successUrl, metadata: { linklog_ref: ref } });
    if (!res.ok) throw new Error(`Creem answered ${res.status}`);
    const { id, checkout_url } = (await res.json()) as { id: string; checkout_url: string };
    if (!id || typeof id !== "string") throw new Error("Creem answered without a checkout");
    if (new URL(checkout_url).protocol !== "https:") throw new Error("Creem answered without a page");
    return { id, url: checkout_url };
  } catch (error) {
    throw unavailable("payment_checkout_failed", "The payment page didn't open. Try again.", error);
  }
}

/** `pending`: its page can still be paid. `expired`: it never was and can't be any more. */
export type CheckoutStatus = "pending" | "processing" | "completed" | "expired";
const STATUSES: unknown[] = ["pending", "processing", "completed", "expired"] satisfies CheckoutStatus[];
/** What Creem says now of a checkout, whole in `object`. Any answer that isn't clearly about it is a failure, never a "not paid". */
export async function retrieveCheckout(creem: Creem, id: string): Promise<{ status: CheckoutStatus; object: Record<string, unknown> }> {
  try {
    const res = await call(creem, `/checkouts?checkout_id=${encodeURIComponent(id)}`, { method: "GET" });
    if (!res.ok) throw new Error(`Creem answered ${res.status}`);
    const object = (await res.json()) as Record<string, unknown>, status = object.status as CheckoutStatus;
    if (object.id !== id || !STATUSES.includes(status)) throw new Error("Creem answered about something else");
    return { status, object };
  } catch (error) {
    throw unavailable("payment_check_failed", "The payment couldn't be checked. Try again.", error);
  }
}

/**
 * Stops the charges, now or once the period paid ends, and says whether Creem knew the subscription: one it doesn't know
 * has no charges to stop, and no event will come about it. Creem can also pause at the end instead, and doesn't say
 * which it does unasked.
 */
export async function cancelSubscription(creem: Creem, id: string, when: "now" | "period-end" = "now") {
  const res = await post(creem, `/subscriptions/${encodeURIComponent(id)}/cancel`, when === "now" ? { mode: "immediate" } : { mode: "scheduled", onExecute: "cancel" });
  if (!res.ok && res.status !== 404) throw new Error(`Creem answered ${res.status} to a cancellation.`);
  return res.status !== 404;
}

/** A payment inside a subscription, by its id. */
export const chargeOf = ({ last_transaction: paid, last_transaction_id }: Record<string, unknown>) => {
  const id = paid && typeof paid === "object" ? (paid as { id?: unknown }).id : paid;
  return [id, last_transaction_id].find((one): one is string => typeof one === "string" && one !== "") ?? null;
};
/**
 * What Creem says now of a subscription: its status, when its last period ends (Unix ms) and its last payment, if it names it. It never
 * gives or takes a plan: it is only asked whether one could have charged for more than is known here. Any answer that isn't clearly about it is a failure.
 */
export async function retrieveSubscription(creem: Creem, id: string): Promise<{ status: string; periodEnd: number; charge: string | null }> {
  try {
    const res = await call(creem, `/subscriptions?subscription_id=${encodeURIComponent(id)}`, { method: "GET" });
    if (!res.ok) throw new Error(`Creem answered ${res.status}`);
    const object = (await res.json()) as Record<string, unknown>, periodEnd = Date.parse(String(object.current_period_end_date));
    if (object.id !== id || typeof object.status !== "string" || !Number.isFinite(periodEnd)) throw new Error("Creem answered about something else");
    return { status: object.status, periodEnd, charge: chargeOf(object) };
  } catch (error) {
    throw unavailable("payment_end_check_failed", "It couldn't be checked that your last subscription is over. Try again.", error);
  }
}

/** Whether `signature` is the hex HMAC-SHA256 of the exact bytes received. crypto.subtle.verify compares in constant time. */
export async function creemSigned({ webhookSecret }: Creem, signature: string, body: Uint8Array) {
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(signature.match(/../g)!, (b) => parseInt(b, 16)), body as BufferSource);
}
