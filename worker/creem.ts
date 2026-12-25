// Creem, the payment provider: its configuration, the calls Linklog makes to it and the signature of its webhooks.
// What its documentation says, and what it leaves unsaid, is in docs/plans-and-quotas.md. What an event means for an
// account is in worker/payments.ts. Never log the key, the secret or an id of the provider's.
import { isLocalEnv, type AppEnv } from "./config";
import { HttpError } from "./http/context";
import type { PlanId } from "./plans";

export type PaidPlan = Exclude<PlanId, "free">;
export type Creem = { apiKey: string; webhookSecret: string; /** The monthly product each plan is sold as. */ products: Record<PaidPlan, string> };

/** The test API, the only one this code can call. Live charging needs a change here, not only a key. */
const API = "https://test-api.creem.io/v1";
const TIMEOUT_MS = 10_000;

/**
 * Null while payments are off: every payment route is then 404. They are on only in a local or test environment, with
 * all four values and a test key. The owner has approved nothing else.
 */
export function creemConfig(env: Env): Creem | null {
  if (!isLocalEnv(String(env.APP_ENV ?? "") as AppEnv)) return null;
  const [apiKey, webhookSecret, plus, pro] = [env.CREEM_API_KEY, env.CREEM_WEBHOOK_SECRET, env.CREEM_PRODUCT_PLUS, env.CREEM_PRODUCT_PRO].map((v) => v?.trim());
  if (!apiKey?.startsWith("creem_test_") || !webhookSecret || !plus || !pro || plus === pro) return null;
  return { apiKey, webhookSecret, products: { plus, pro } };
}

const call = ({ apiKey }: Creem, path: string, init: RequestInit) =>
  fetch(API + path, {
    ...init,
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    // A redirect would take the key somewhere else.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
const post = (creem: Creem, path: string, body: unknown) => call(creem, path, { method: "POST", body: JSON.stringify(body) });

/** Every failure to open or look up a checkout says the same: nothing is known, so nothing changes. */
function unavailable(event: string, message: string, error: unknown) {
  console.error(JSON.stringify({ event, error: error instanceof Error ? error.message.slice(0, 80) : "unknown" }));
  return new HttpError(502, message, "payments-unavailable");
}

/** The page where the user pays. `ref` is all Creem learns about who they are: it asks for the rest itself. */
export async function createCheckout(creem: Creem, { plan, ref, successUrl }: { plan: PaidPlan; ref: string; successUrl: string }): Promise<{ id: string; url: string }> {
  try {
    const res = await post(creem, "/checkouts", { product_id: creem.products[plan], request_id: ref, success_url: successUrl, metadata: { linklog_ref: ref } });
    if (!res.ok) throw new Error(`Creem answered ${res.status}`);
    const { id, checkout_url } = (await res.json()) as { id: string; checkout_url: string };
    if (!id || typeof id !== "string") throw new Error("Creem answered without a checkout");
    return { id, url: pageOf(checkout_url) };
  } catch (error) {
    throw unavailable("payment_checkout_failed", "The payment page didn't open. Try again.", error);
  }
}
function pageOf(url: unknown) {
  if (new URL(String(url)).protocol !== "https:") throw new Error("Creem answered without a page");
  return String(url);
}

/** `pending`: its page can still be paid. `expired`: it never was and can't be any more. */
export type CheckoutStatus = "pending" | "processing" | "completed" | "expired";
const STATUSES: unknown[] = ["pending", "processing", "completed", "expired"] satisfies CheckoutStatus[];
/** What Creem says now of a checkout, whole in `object`. Any answer that isn't clearly about it is a failure, never a "not paid". */
export async function retrieveCheckout(creem: Creem, id: string): Promise<{ status: CheckoutStatus; url: string | null; object: Record<string, unknown> }> {
  try {
    const res = await call(creem, `/checkouts?checkout_id=${encodeURIComponent(id)}`, { method: "GET" });
    if (!res.ok) throw new Error(`Creem answered ${res.status}`);
    const object = (await res.json()) as Record<string, unknown>, status = object.status as CheckoutStatus;
    if (object.id !== id || !STATUSES.includes(status)) throw new Error("Creem answered about something else");
    return { status, url: status === "pending" ? pageOf(object.checkout_url) : null, object };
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

/** Whether `signature` is the hex HMAC-SHA256 of the exact bytes received. crypto.subtle.verify compares in constant time. */
export async function creemSigned({ webhookSecret }: Creem, signature: string, body: Uint8Array) {
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(signature.match(/../g)!, (b) => parseInt(b, 16)), body as BufferSource);
}
