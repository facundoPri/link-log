// Creem, the payment provider: its configuration, the two calls Linklog makes to it and the signature of its webhooks.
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

const post = ({ apiKey }: Creem, path: string, body: unknown) =>
  fetch(API + path, {
    method: "POST",
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify(body),
    // A redirect would take the key somewhere else.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

/** The page where the user pays. `ref` is all Creem learns about who they are: it asks for the rest itself. */
export async function createCheckout(creem: Creem, { plan, ref, successUrl }: { plan: PaidPlan; ref: string; successUrl: string }): Promise<string> {
  try {
    const res = await post(creem, "/checkouts", { product_id: creem.products[plan], request_id: ref, success_url: successUrl, metadata: { linklog_ref: ref } });
    if (!res.ok) throw new Error(`Creem answered ${res.status}`);
    const { checkout_url } = (await res.json()) as { checkout_url: string };
    if (new URL(checkout_url).protocol !== "https:") throw new Error("Creem answered without a page");
    return checkout_url;
  } catch (error) {
    console.error(JSON.stringify({ event: "payment_checkout_failed", error: error instanceof Error ? error.message.slice(0, 80) : "unknown" }));
    throw new HttpError(502, "The payment page didn't open. Try again.", "payments-unavailable");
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
