// What a subscription at the payment provider means for an account's plan (ADR 0016). The only writer of `user_plans`.
//
// A plan lasts as long as what was paid for: only `subscription.paid` gives time, and nothing takes it away. Every other
// event says what the subscription is now, which decides the plan's name and whether another one can be bought. Both are
// written so that the order of arrival doesn't matter: periods only add up, and older news never replaces newer.
import { reportError } from "./alerts";
import { cancelSubscription, createCheckout, creemConfig, type Creem, type PaidPlan } from "./creem";
import { HttpError, badRequest } from "./http/context";
import { planAt, type Period, type PlanId, type PlanRow } from "./plans";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

export type PaymentEvent = { id: string; type: string; /** Unix milliseconds. */ createdAt: number; object: Json };
/** Reads a signed body. Anything Creem doesn't send is 400. */
export function readEvent(raw: string): PaymentEvent {
  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    throw badRequest("Body is not valid JSON.");
  }
  if (!isObject(event) || typeof event.id !== "string" || !event.id || typeof event.eventType !== "string" || !Number.isSafeInteger(event.created_at) || !isObject(event.object)) throw badRequest("Not a payment event.");
  if (event.object.mode === "prod") throw badRequest("Live payments are not accepted.");
  return { id: event.id, type: event.eventType, createdAt: event.created_at as number, object: event.object };
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);
/** Creem sends a related object whole or as its id. */
const idOf = (value: unknown) => text(isObject(value) ? value.id : value);
/** The reference of the checkout it came from, if the event carries it. */
const refOf = (object: Json) => text(isObject(object.metadata) ? object.metadata.linklog_ref : null);

/** The plan a product is sold as. Null for any other product, and for one that is not monthly: no other period is approved. */
function planOf({ products }: Creem, product: unknown): PaidPlan | null {
  if (isObject(product) && product.billing_period !== undefined && product.billing_period !== "every-month") return null;
  const id = idOf(product);
  return id === products.plus ? "plus" : id === products.pro ? "pro" : null;
}

function paidPeriod(object: Json): Period {
  const start = Date.parse(String(object.current_period_start_date)), end = Date.parse(String(object.current_period_end_date));
  if (!(start < end)) throw new HttpError(500, "The payment has no period.", "payment-unreadable");
  return { start, end };
}

/** What an event says about a subscription. `paid`: the period it paid for. `state` null: it says nothing new about it. */
type News = { subscriptionId: string; ref: string | null; plan: PaidPlan | null; state: { status: string; at: number } | null; paid: Period | null };
function newsOf(creem: Creem, { type, createdAt, object }: PaymentEvent): News | null {
  if (type === "refund.created" || type === "dispute.created") {
    const subscriptionId = idOf(object.subscription);
    return subscriptionId ? { subscriptionId, ref: null, plan: null, state: null, paid: null } : null;
  }
  if (type === "checkout.completed") {
    const subscriptionId = idOf(object.subscription);
    // It only ties the subscription to the account. Any other event knows more, so it is as old as can be.
    return subscriptionId ? { subscriptionId, ref: refOf(object) ?? text(object.request_id), plan: planOf(creem, object.product), state: { status: "active", at: 0 }, paid: null } : null;
  }
  if (!type.startsWith("subscription.")) return null;
  const subscriptionId = text(object.id), status = text(object.status);
  if (!subscriptionId || !status) throw badRequest("Not a subscription event.");
  // An event sent again by hand has a new date, so the subscription's own says how old the news is.
  const updatedAt = Date.parse(String(object.updated_at)), plan = planOf(creem, object.product);
  return { subscriptionId, ref: refOf(object), plan, state: { status, at: Number.isFinite(updatedAt) ? updatedAt : createdAt }, paid: type === "subscription.paid" && plan ? paidPeriod(object) : null };
}

const paymentAlert = (env: Env, cause: string) => reportError(env, { kind: "background", subject: "payments/paid", cause });

/** An event of a subscription no account has: its account was deleted, or nothing has said yet whose it is. */
async function applyWithoutAccount(env: Env, { type }: PaymentEvent, { subscriptionId, ref, plan }: News, now: number) {
  if (type === "subscription.canceled") {
    await env.DB.prepare("UPDATE payment_cancellations SET cancelled_at=? WHERE subscription_id=? AND cancelled_at IS NULL").bind(now, subscriptionId).run();
    return;
  }
  const paid = type === "subscription.paid";
  if (!plan || !(paid || type === "checkout.completed")) return;
  // Every reference comes from a checkout of ours, so one that is not there went with its account.
  if (ref || (await env.DB.prepare("SELECT 1 FROM payment_cancellations WHERE subscription_id=?").bind(subscriptionId).first())) {
    await env.DB.prepare("INSERT INTO payment_cancellations(subscription_id,requested_at) VALUES(?,?) ON CONFLICT DO NOTHING").bind(subscriptionId, now).run();
    if (paid) await paymentAlert(env, "deleted_account");
    return;
  }
  // `checkout.completed` says it, and may still be on its way: Creem sends this one again.
  if (paid) throw new HttpError(503, "Nothing says yet which account this payment is for.", "payment-unmatched");
}

/** Applies a verified event. Repeated ones and those about nothing Linklog keeps change nothing. */
export async function applyEvent(env: Env, creem: Creem, event: PaymentEvent, now = Date.now()): Promise<void> {
  const news = newsOf(creem, event);
  if (!news) return;
  const db = env.DB, { subscriptionId, ref, plan, state, paid } = news;
  // Once a subscription has an account it keeps it, whatever a later event carries.
  const owner = await db
    .prepare("SELECT coalesce((SELECT user_id FROM payment_subscriptions WHERE id=?),(SELECT user_id FROM payment_accounts WHERE ref=?)) user_id")
    .bind(subscriptionId, ref)
    .first<string | null>("user_id");
  if (!owner) return applyWithoutAccount(env, event, news, now);

  const statements = [
    // First, and it fails on an event already applied: the whole transaction is then undone.
    db.prepare("INSERT INTO payment_events(id,user_id,subscription_id,type,created_at) SELECT ?,user_id,?,?,? FROM payment_accounts WHERE user_id=?").bind(event.id, subscriptionId, event.type, event.createdAt, owner),
  ];
  if (state)
    statements.push(
      // A cancelled subscription never comes back. A plan changes only with a subscription in good standing: an upgrade whose charge failed is not in force.
      db.prepare(
        `INSERT INTO payment_subscriptions(id,user_id,plan,status,state_at,paid_until) SELECT ?,user_id,?,?,?,? FROM payment_accounts WHERE user_id=?
         ON CONFLICT(id) DO UPDATE SET
           plan=CASE WHEN excluded.state_at>=state_at AND status<>'canceled' AND excluded.status IN ('active','scheduled_cancel') THEN coalesce(excluded.plan,plan) ELSE coalesce(plan,excluded.plan) END,
           status=CASE WHEN excluded.state_at>=state_at AND status<>'canceled' THEN excluded.status ELSE status END,
           state_at=max(state_at,excluded.state_at),
           paid_until=max(coalesce(paid_until,excluded.paid_until),coalesce(excluded.paid_until,paid_until))`,
      ).bind(subscriptionId, plan, state.status, state.at, paid?.end ?? null, owner),
    );
  if (paid)
    statements.push(
      // A period that touches or overlaps the time already paid makes it longer; one after a gap starts over; one from before a gap is history.
      db.prepare(
        `INSERT INTO user_plans(user_id,plan,started_at,ends_at) SELECT user_id,?,?,? FROM payment_accounts WHERE user_id=?
         ON CONFLICT(user_id) DO UPDATE SET
           started_at=CASE WHEN ends_at IS NULL OR excluded.started_at>ends_at THEN excluded.started_at WHEN excluded.ends_at<started_at THEN started_at ELSE min(started_at,excluded.started_at) END,
           ends_at=max(coalesce(ends_at,excluded.ends_at),excluded.ends_at)`,
      ).bind(plan, paid.start, paid.end, owner),
    );
  if (state)
    statements.push(
      // The subscription paid for longest names the plan.
      db.prepare(
        `UPDATE user_plans SET plan=s.plan FROM (SELECT plan,paid_until FROM payment_subscriptions WHERE user_id=?1 AND paid_until IS NOT NULL ORDER BY paid_until DESC,plan='pro' DESC LIMIT 1) s
         WHERE user_id=?1 AND ends_at=s.paid_until`,
      ).bind(owner),
    );
  try {
    const [recorded] = await db.batch(statements);
    // The account was deleted since it was read.
    if (!recorded!.meta.changes) return applyWithoutAccount(env, event, news, now);
  } catch (error) {
    if (/UNIQUE constraint failed: payment_events\.id/.test(String(error))) return;
    throw error;
  }
  if (event.type === "subscription.paid" && !plan) await paymentAlert(env, "unknown_product");
}

/** Opens a checkout for `plan` and returns its page. Nothing is given until Creem says it was paid. */
export async function startCheckout(env: Env, creem: Creem, userId: string, plan: PaidPlan, successUrl: string) {
  const taken = await env.DB
    .prepare("SELECT 1 FROM payment_subscriptions WHERE user_id=?1 AND status<>'canceled' UNION ALL SELECT 1 FROM user_plans WHERE user_id=?1 AND ends_at IS NULL LIMIT 1")
    .bind(userId)
    .first();
  if (taken) throw new HttpError(409, "You already have a plan. Cancel it before you buy another one.", "already-subscribed");
  const ref = await env.DB
    .prepare("INSERT INTO payment_accounts(user_id,ref) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET ref=ref RETURNING ref")
    .bind(userId, crypto.randomUUID())
    .first<string>("ref");
  return createCheckout(creem, { plan, ref: ref!, successUrl });
}

export type SubscriptionState = { plan: PlanId; /** ISO. Null on Free, or with no known end. */ endsAt: string | null; subscription: { plan: string | null; status: string } | null };
/** The plan in force, and the subscription it comes from or that is on its way: the live one, else the last paid for. */
export async function subscriptionState(db: D1Database, userId: string, now = Date.now()): Promise<SubscriptionState> {
  const [row, subscription] = await Promise.all([
    db.prepare("SELECT plan,started_at,ends_at FROM user_plans WHERE user_id=?").bind(userId).first<PlanRow>(),
    db.prepare("SELECT plan,status FROM payment_subscriptions WHERE user_id=? ORDER BY status<>'canceled' DESC,paid_until DESC LIMIT 1").bind(userId).first<{ plan: string | null; status: string }>(),
  ]);
  const { id } = planAt(row, now);
  return { plan: id, endsAt: id !== "free" && row?.ends_at ? new Date(row.ends_at).toISOString() : null, subscription };
}

/** For the transaction that deletes a user, before their rows go: notes the subscriptions to cancel at Creem. */
export const queueCancellations = (db: D1Database, userId: string, now: number) =>
  db.prepare("INSERT INTO payment_cancellations(subscription_id,requested_at) SELECT id,? FROM payment_subscriptions WHERE user_id=? AND status<>'canceled' ON CONFLICT DO NOTHING").bind(now, userId);

/** How long a cancelled one is remembered, so that a late event doesn't ask for it again. Creem retries for a day. */
const REMEMBER_MS = 7 * 86_400_000;
/**
 * Cancels at Creem the subscriptions of deleted accounts, right after the deletion and from the cron until it works.
 * One that fails doesn't stop the rest; the failure is thrown at the end, so it becomes an alert.
 */
export async function finishCancellations(env: Env, now = Date.now()) {
  await env.DB.prepare("DELETE FROM payment_cancellations WHERE cancelled_at<?").bind(now - REMEMBER_MS).run();
  const { results } = await env.DB.prepare("SELECT subscription_id id FROM payment_cancellations WHERE cancelled_at IS NULL ORDER BY requested_at LIMIT 20").all<{ id: string }>();
  if (!results.length) return;
  const creem = creemConfig(env);
  if (!creem) throw new Error("Subscriptions of deleted accounts are still charging and payments are off.");
  let failure: unknown;
  for (const { id } of results) {
    try {
      await cancelSubscription(creem, id);
      await env.DB.prepare("UPDATE payment_cancellations SET cancelled_at=? WHERE subscription_id=?").bind(now, id).run();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}
