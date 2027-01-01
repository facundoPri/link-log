// A Worker with payments on, behind a transport that answers only as the fake Creem and refuses every other host.
import { expect } from "bun:test";
import { askedOf, creemSignature, customerOf, type creemSubscription, type CreemEvent } from "../../qa/video/creem-events";
import { FAKE_CREEM_ENV, fakeCreem, isCreem, type FakeCharge, type FakeCheckout } from "../../qa/video/fake-creem";
import { testSession } from "./auth.test-instance";
import { TestD1 } from "./d1";
import { client, makeEnv } from "./env";
import { guardedFetch } from "./no-provider-network";

/** Every file that calls `paymentsWorker` runs this after each test. A hook here would only reach the first of them. */
export const unseal = () => void (globalThis.fetch = guardedFetch);

/** Every order of `items`. */
export const orders = <T,>(items: T[]): T[][] => (items.length < 2 ? [items] : items.flatMap((x, i) => orders(items.toSpliced(i, 1)).map((rest) => [x, ...rest])));

export type CreemCall = { method: string; url: string; body: any };
/** How each call was made, beside `calls`: a redirect must not take the key elsewhere, and none may hang. */
export type CreemInit = { redirect?: string; limited: boolean };
export async function paymentsWorker(overrides: Record<string, unknown> = {}) {
  const calls: CreemCall[] = [], inits: CreemInit[] = [];
  const checkouts = new Map<string, FakeCheckout>();
  /** The subscriptions as their events tell them, in any order: the newest status, and the last period and payment. */
  const told = new Map<string, { id: string; status: string; current_period_end_date: string; customer: string; last_transaction_id?: string; at: string; paidFrom: number }>();
  /** Every payment Creem has. */
  const charges = new Map<string, FakeCharge>();
  const listed = (customer: string) => [...charges.values()].filter((c) => c.customer === customer).reverse();
  /** Creem knows what an event says before Linklog does. */
  const tell = ({ eventType, object }: CreemEvent) => {
    const charge = eventType === "subscription.paid" ? object.last_transaction : eventType === "refund.created" ? object.transaction : null;
    // One given back stays so, whatever is told after it.
    if (charge?.id && !(charges.get(charge.id)?.status === "refunded")) charges.set(charge.id, { ...charge, customer: customerOf(charge.subscription) });
    if (!eventType.startsWith("subscription.")) return;
    const known = told.get(object.id) ?? { id: object.id, status: "active", current_period_end_date: object.current_period_end_date, customer: customerOf(object.id), at: "", paidFrom: 0 }, from = Date.parse(object.current_period_start_date);
    if (known.status !== "canceled" && (object.status === "canceled" || object.updated_at >= known.at)) Object.assign(known, { status: object.status, at: object.updated_at });
    if (eventType === "subscription.paid" && from >= known.paidFrom) Object.assign(known, { paidFrom: from, current_period_end_date: object.current_period_end_date, last_transaction_id: object.last_transaction?.id });
    told.set(object.id, known);
  };
  /** `answer`: what Creem says instead. Where it gives nothing, it answers as always. */
  const creem = { calls, inits, checkouts, answer: undefined as ((request: Request) => Response | undefined | Promise<Response | undefined>) | undefined };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init), { hostname } = new URL(request.url);
    if (!isCreem(hostname)) throw new Error(`Sealed: a payments test tried to reach ${hostname}`);
    calls.push({ method: request.method, url: request.url, body: request.method === "GET" ? null : await request.clone().json() });
    inits.push({ redirect: init?.redirect, limited: init?.signal instanceof AbortSignal });
    return (await creem.answer?.(request)) ?? fakeCreem(request, checkouts, { get: (id) => told.get(id), charges: listed, cancelled: (id, mode) => void (mode === "immediate" && told.has(id) && (told.get(id)!.status = "canceled")) });
  }) as typeof fetch;
  const db = await TestD1.migrated();
  const { env } = makeEnv(db, { ...FAKE_CREEM_ENV, PLAN_LIMITS: "1", ...overrides });
  const call = client(env);
  const signIn = (email: string) => testSession(env, email);
  const send = async (event: CreemEvent | string, signature?: string, background?: Promise<unknown>[]) => {
    const rawBody = typeof event === "string" ? event : JSON.stringify(event);
    return call("/api/payments/events", { rawBody, background, origin: null, headers: { "creem-signature": signature ?? (await creemSignature(rawBody)) } });
  };
  /** Delivers events that must be accepted. */
  const deliver = async (...events: CreemEvent[]) => {
    for (const event of events) {
      tell(event);
      expect([event.eventType, (await send(event)).status]).toEqual([event.eventType, 200]);
    }
  };
  const checkout = async (who: { cookie: string }, plan = "plus", every?: "month" | "year") => {
    const res = await call("/api/payments/checkout", { cookie: who.cookie, body: { plan, ...(every && { every }) } });
    if (!res.ok) throw new Error(`checkout ${res.status} ${await res.text()}`);
    return ((await res.json()) as { url: string }).url;
  };
  /** What Creem says from now on of the checkout behind `url`. */
  const becomes = (url: string, status: FakeCheckout["status"], more = {}) => {
    const { checkoutId } = askedOf(url);
    checkouts.set(checkoutId, { ...checkouts.get(checkoutId)!, status, ...more });
  };
  /** The checkout behind `url` was paid: Creem knows it, and has sent nothing yet. */
  const paidAt = (url: string, sub: ReturnType<typeof creemSubscription>) => becomes(url, "completed", { subscription: sub.completed(Date.now()).object.subscription });
  const state = async (who: { cookie: string }) => (await (await call("/api/payments/subscription", { cookie: who.cookie })).json()) as { plan: string; endsAt: string | null; grace?: { from: string; until: string }; subscription: { plan: string; every: string | null; status: string } | null; checkout: { plan: string; every: string; open: boolean } | null; interval?: { at: string | null; chosen: string | null }; settling?: true; refund?: { at: string; kind: "part" | "one" | "unmatched" | "checking" } };
  const rows = (sql: string, ...params: (string | number)[]) => db.sqlite.query(sql).all(...params) as Record<string, unknown>[];
  const planRow = (userId: string) => (rows("SELECT plan,started_at,ends_at FROM user_plans WHERE user_id=?", userId)[0] ?? null) as { plan: string; started_at: number; ends_at: number | null } | null;
  return { db, env, call, signIn, send, tell, told, charges, listed, deliver, checkout, becomes, paidAt, state, rows, planRow, creem };
}
