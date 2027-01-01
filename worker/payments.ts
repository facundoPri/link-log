// What a subscription at the payment provider means for an account's plan (ADR 0016). The only writer of `user_plans`.
//
// A plan lasts as long as what was paid for: only `subscription.paid` gives time, and only giving the whole payment back takes
// it away. When a renewal fails it lasts three more days (`PLAN_ROW`). Every other
// event says what the subscription is now, which decides the plan's name and whether another one can be bought. Events
// come in any order, so each only adds what it knows (a period paid or given back, the newest status, the newest plan) and the plan is
// worked out again from all of it.
import type { PaidPlanOffer, Payments, PayEvery } from "../src/types";
import { reportError } from "./alerts";
import { cancelSubscription, chargeOf, createCheckout, creemConfig, periodOf, REAL_MS, retrieveCharges, retrieveCheckout, retrieveSubscription, unavailable, type CheckoutStatus, type Creem, type PaidPlan, type Product } from "./creem";
import { HttpError, badRequest } from "./http/context";
import { EARLY_MS, GRACE_MS, PLAN_ROW, planAt, planEnd, PLANS, type Period, type PlanRow } from "./plans";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

export type PaymentEvent = { id: string; type: string; /** Unix milliseconds. */ createdAt: number; object: Json };
/** Reads a signed body. Anything Creem wouldn't send is 400. */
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

/** Whether it names a product that is not one of the plans. */
const isForeign = ({ products }: Creem, product: unknown) => {
  const id = idOf(product);
  return id !== null && !products.some((p) => p.id === id);
};

/** What a product sells. Null for any other product, and for one that Creem charges at another interval than it was set up with. */
function soldAs({ products }: Creem, product: unknown): Product | null {
  const id = idOf(product), sold = products.find((p) => p.id === id);
  if (!sold || (isObject(product) && product.billing_period !== undefined && product.billing_period !== `every-${sold.every}`)) return null;
  return sold;
}

/** The period a payment was for: the transaction's own, or else the subscription's, which may have moved on since. */
function paidPeriod({ last_transaction: paid, current_period_start_date, current_period_end_date }: Json): Period {
  const { start, end } = (isObject(paid) && periodOf(paid)) || { start: Date.parse(String(current_period_start_date)), end: Date.parse(String(current_period_end_date)) };
  if (!(start < end)) throw new HttpError(500, "The payment has no period.", "payment-unreadable");
  return { start, end };
}

/** How a payment that came without its id is kept: one for each period. Which one a refund gives back can't then be told. */
const unnamed = (subscriptionId: string, { start, end }: Period) => `unnamed:${subscriptionId}:${start}-${end}`;
const UNNAMED = "GLOB 'unnamed:*'";
/**
 * What a refund says it gave back: one payment, with its period if it says it, `whole` or a part of it. `unclear`: it isn't confirmed,
 * doesn't say of which payment, or contradicts itself.
 */
function refundOf({ status, transaction, created_at }: Json, subscriptionId: string, sentAt: number): { charge: string; period: Period | null; at: number; whole: boolean } | "unclear" {
  if (status !== "succeeded" || !isObject(transaction)) return "unclear";
  const { amount_paid: paid, refunded_amount: refunded } = transaction, charge = text(transaction.id), of = idOf(transaction.subscription);
  if (!charge || (of && of !== subscriptionId) || typeof paid !== "number" || typeof refunded !== "number" || !(paid > 0)) return "unclear";
  const whole = refunded >= paid;
  if (whole !== (transaction.status === "refunded")) return "unclear";
  if (!(refunded > 0)) return "unclear";
  // Its own date: that of an event sent again by hand is another.
  const own = typeof created_at === "number" ? created_at : Date.parse(String(created_at)), at = own > REAL_MS.from && own < REAL_MS.to ? own : sentAt;
  return { charge, at, whole, period: periodOf(transaction) };
}

/** In these the subscription's product is in force. In any other it may be an upgrade whose charge failed. */
const IN_GOOD_STANDING = ["active", "scheduled_cancel"];
/** In these it has another payment to make or to try again. */
const RENEWING = ["active", "past_due", "unpaid"];
/** In these the last charge failed. */
const FAILED = ["past_due", "unpaid"];
/** In these it has none. */
const ENDING = ["scheduled_cancel", "canceled"];

/**
 * The date of news without one, by `at`, the best that is known of it. It counts from 2020 instead of 1970, so it comes before that
 * of any news with a date, and two of them still tell which is newer.
 */
const undated = (at: number) => Math.max(1, at - REAL_MS.from);
/** SQL: a date kept, whichever way it was written down. */
const realDate = (at: string) => `iif(${at}<${REAL_MS.from},${at}+${REAL_MS.from},${at})`;

/** What an event says about a subscription. */
type News = {
  subscriptionId: string;
  /** The checkout that sold it, when that is what the event is about. */
  checkoutId: string | null;
  ref: string | null;
  /** It names a product that is not one of the plans: the store may sell others. */
  foreign: boolean;
  /** Money was taken. */
  paid: boolean;
  /** Its id (or `unnamed`), and the time it paid for. */
  charge?: { id: string; period: Period } | null;
  refund?: ReturnType<typeof refundOf>;
  /** Unix milliseconds: the subscription's own date in it, or else the event's. */
  told: number;
  /** Unix milliseconds: it is no older than this. Sent again, it can't say more without a date than the start of its period, and 0 if it names none. */
  since: number;
  /** `at`: how new it is (`undated`). `sold`: the plan it puts in force, and how often it is paid. `period`: the time it paid for. `failed`: when a charge did, and for what. `proof` and
   * `cancelled`: what a payment and a cancellation without a date still say of when they were. Null: it only has to be written down. */
  state: { status: string; at: number; sold: Product | null; period: Period | null; failed?: { at: number; for: Product } | null; proof?: (Period & { from: number }) | null; cancelled?: { told: number; from: number } | null } | null;
};
function newsOf(creem: Creem, { type, createdAt, object }: PaymentEvent): News | null {
  const sold = soldAs(creem, object.product), foreign = isForeign(creem, object.product);
  if (type === "refund.created" || type === "dispute.created" || type === "checkout.completed") {
    const subscriptionId = idOf(object.subscription), checkout = type === "checkout.completed";
    if (!subscriptionId) return null;
    const ref = refOf(object) ?? (checkout ? !foreign ? text(object.request_id) : null : isObject(object.subscription) ? refOf(object.subscription) : null);
    // A checkout only ties the subscription to the account. Any other event knows more, so it is as old as can be.
    return { subscriptionId, checkoutId: checkout ? text(object.id) : null, ref, foreign, paid: false, told: createdAt, since: createdAt, ...(type === "refund.created" && { refund: refundOf(object, subscriptionId, createdAt) }), state: checkout ? { status: "active", at: 0, sold, period: null } : null };
  }
  if (!type.startsWith("subscription.")) return null;
  const subscriptionId = text(object.id), status = text(object.status), paid = type === "subscription.paid";
  if (!subscriptionId || !status) throw badRequest("Not a subscription event.");
  // An event sent again by hand has a new date, so the subscription's own says how old the news is.
  // Without it nothing tells news from an old event sent again. It then never replaces news with a date. A payment is at least
  // about a period, and it is taken to be as old as that.
  const updatedAt = Date.parse(String(object.updated_at)), dated = updatedAt > REAL_MS.from && updatedAt < REAL_MS.to, told = dated ? updatedAt : createdAt;
  const failed = FAILED.includes(status), period = paid && sold ? paidPeriod(object) : null;
  const charge = period && { id: chargeOf(object) ?? unnamed(subscriptionId, period), period };
  const begins = Date.parse(String(object.current_period_start_date)) || 0, from = period ? Math.min(told, period.start) : told, at = dated ? told : undated(from);
  // Neither of these says how the subscription is now, so what is known of it stays: that a period ended unpaid, even if it
  // still calls it active, and a failure without a date.
  const silent = (type === "subscription.expired" && status === "active") || (failed && !dated);
  return {
    subscriptionId, checkoutId: null, ref: refOf(object), foreign, paid, charge, told, since: dated ? told : Math.min(told, begins),
    state: {
      status, at: silent ? -1 : at,
      sold: paid || IN_GOOD_STANDING.includes(status) ? sold : null,
      period,
      failed: failed && dated && sold ? { at, for: sold } : null,
      proof: !dated && period ? { from, ...period } : null,
      // The first one told of a period counts from the day it was sent. A second one can be the first sent again.
      cancelled: !dated && type === "subscription.scheduled_cancel" && begins ? { told, from: begins } : null,
    },
  };
}

const paymentAlert = (env: Env, subject: "paid" | "event" | "refund", cause: string) => reportError(env, { kind: "background", subject: `payments/${subject}`, cause });

/** `unmatched`: nothing says yet which account it is about, so Creem has to send it again. `stop`: applied, and Creem is now to be asked whether a refund left nothing paid (`finishCancellations`). */
export type Applied = "applied" | "unmatched" | "stop";
/** How long an event may go without an account before the operators hear of it: Creem's first two retries. */
const UNMATCHED_ALERT_MS = 10 * 60_000;

/** An event of a subscription no account has. */
async function applyWithoutAccount(env: Env, { type, createdAt }: PaymentEvent, { subscriptionId, ref, foreign, paid, told, state }: News, now: number): Promise<Applied> {
  const gone = await env.DB
    .prepare("SELECT 1 FROM payment_cancellations WHERE subscription_id=? UNION ALL SELECT 1 FROM payment_deleted_refs WHERE ref=?")
    .bind(subscriptionId, ref)
    .first();
  if (!gone) {
    if (foreign && !ref) return "applied";
    if (now - createdAt > UNMATCHED_ALERT_MS) await paymentAlert(env, "event", "unmatched");
    return "unmatched";
  }
  // Its account was deleted. That it was cancelled settles nothing here: that news can be older than a charge, and nothing
  // keeps the date of either. `finishCancellations` asks Creem how it is now.
  if (paid || type === "checkout.completed" || state?.status === "canceled")
    // One that charged after Creem was last asked about it is asked for again. A late event from before asks for nothing.
    await env.DB
      .prepare("INSERT INTO payment_cancellations(subscription_id,requested_at) VALUES(?,?) ON CONFLICT DO UPDATE SET cancelled_at=NULL,tried_at=NULL WHERE ? AND coalesce(tried_at,cancelled_at,0)<?")
      .bind(subscriptionId, now, paid ? 1 : 0, told)
      .run();
  if (paid) await paymentAlert(env, "paid", "deleted_account");
  return "applied";
}

/** Another period the account paid that has this one inside, or the other way round: it was charged twice for that time. */
const paidTwice = (db: D1Database, userId: string, subscriptionId: string, { start, end }: Period) =>
  db.prepare(
    `SELECT 1 FROM payment_periods p JOIN payment_subscriptions s ON s.id=p.subscription_id
     WHERE s.user_id=?1 AND (p.subscription_id,p.starts_at,p.ends_at)<>(?2,?3,?4) AND ((p.starts_at<=?3 AND p.ends_at>=?4) OR (p.starts_at>=?3 AND p.ends_at<=?4)) AND NOT p.returned LIMIT 1`,
  ).bind(userId, subscriptionId, start, end);

/**
 * SQL: whether an event (`excluded`) replaces what a subscription's row says, by the dates in `at` and, if they are the same, by `order`.
 * News without a date (`undated`) doesn't replace news with one, except for a payment (`?8`: the date it is taken to be of) of time that
 * starts after that news, or what `orIf` allows. In the other order, dated news from before that time doesn't replace the payment.
 */
const replaces = (at: string, order: (row: string) => string, { orIf = "0", floor = "0" } = {}) => `CASE
  WHEN (excluded.${at}<${REAL_MS.from})=(${at}<${REAL_MS.from}) THEN (excluded.${at},${order("excluded.")})>(${at},${order("")})
  WHEN ${at}<${REAL_MS.from} THEN excluded.${at}>=max(${floor},min(${realDate(at)},coalesce((SELECT max(starts_at) FROM payment_periods WHERE subscription_id=?1),0)))
  ELSE coalesce(?8>${at},0) OR ${orIf} END`;
const PLAN_NEWER = replaces("plan_at", (row) => `${row}plan,${row}every`);
const STATUS_NEWER = `${replaces("status_at", (row) => `${row}status='scheduled_cancel',${row}status`, {
  // Once an undated cancellation counts, it is as new as the day it was sent.
  floor: `iif(status='scheduled_cancel',${realDate("status_at")},0)`,
  // It went through after all: that charge was for the period it pays. The same is so if that is told last.
  orIf: `EXISTS(SELECT 1 FROM payment_failures f WHERE f.subscription_id=?1 AND f.at=status_at AND status IN ('past_due','unpaid') AND f.at<?9-${EARLY_MS} AND f.plan=excluded.plan AND f.every=excluded.every)
    OR ?10>status_at`,
})} AND NOT (status_at<${REAL_MS.from} AND coalesce(?13=plan AND ?14=every,0) AND excluded.status_at<coalesce((SELECT max(ends_at) FROM payment_periods WHERE subscription_id=?1),0)-${EARLY_MS})`;
/**
 * SQL: news without a date that can be old. A payment of a period already paid (`?15` to `?9`). A cancellation of a period (`?11`: its start)
 * that already had one, or before another paid that had started when it was sent (`?10`).
 */
const OLD = `(EXISTS(SELECT 1 FROM payment_periods WHERE subscription_id=?1 AND starts_at=?15 AND ends_at=?9 AND NOT granted)
  OR EXISTS(SELECT 1 FROM payment_periods WHERE subscription_id=?1 AND starts_at>?11 AND starts_at<=?10)
  OR EXISTS(SELECT 1 FROM payment_events WHERE subscription_id=?1 AND type='subscription.scheduled_cancel' AND id<>?12 AND created_at>=?11))`;

/** SQL: whether everything paid for the period `p` was given back. With one payment of two left, or one that can't be told from it, it is still paid. */
const refunded = (p: string) => `(NOT ${p}.granted
  AND EXISTS(SELECT 1 FROM payment_charges c WHERE c.subscription_id=${p}.subscription_id AND c.starts_at=${p}.starts_at AND c.ends_at=${p}.ends_at AND c.refunded_at IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM payment_charges c WHERE c.subscription_id=${p}.subscription_id AND c.starts_at=${p}.starts_at AND c.ends_at=${p}.ends_at AND c.refunded_at IS NULL))`;
/**
 * SQL: whether nothing is left paid of the period `p`, by what is known here. Not when another payment reaches as far or further, the one
 * before an upgrade in the same month or the renewal: one given back then changes nothing of the plan in force.
 */
const LEFT_UNPAID = `(${refunded("p")}
  AND NOT EXISTS(SELECT 1 FROM payment_charges c WHERE c.subscription_id=p.subscription_id AND c.ends_at>=p.ends_at AND c.refunded_at IS NULL))`;
/** SQL: whether the subscription `s` has such a period that still gives time, because Creem wasn't asked yet if it took another payment. */
const TO_CHECK = `EXISTS(SELECT 1 FROM payment_periods p WHERE p.subscription_id=s.id AND NOT p.returned AND ${LEFT_UNPAID})`;
/** SQL: whether the subscription `s` was given back the last period known here, so that nothing is left of it and it has to stop. */
const GIVEN_BACK = `EXISTS(SELECT 1 FROM payment_periods p WHERE p.subscription_id=s.id AND p.returned
  AND NOT EXISTS(SELECT 1 FROM payment_periods o WHERE o.subscription_id=p.subscription_id AND NOT o.returned AND NOT o.granted AND o.ends_at>=p.ends_at))`;

/** Works the plan of `userId` out again from every period paid and not given back. */
const planFrom = (db: D1Database, userId: string) => [
  // The plan runs from the start of the last stretch paid without a gap to its end, and the subscription paid for longest
  // names it. The month of the limits goes on from a stretch before when the same subscription renewed it no later than the days
  // a plan lasts when that fails: paying late is no way to start it over. Nor does it ever go back: a payment told after a later one
  // would leave what was used since out of the month. A plan given by hand, with no end, stays.
  db.prepare(
    `WITH paid AS (
       SELECT s.plan,p.starts_at,p.ends_at,max(p.ends_at) OVER (ORDER BY p.starts_at,p.ends_at ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) paid_before,
         max(iif(p.granted,NULL,p.ends_at)) OVER (PARTITION BY s.id ORDER BY p.starts_at,p.ends_at ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) charged_before
       FROM payment_subscriptions s JOIN payment_periods p ON p.subscription_id=s.id WHERE s.user_id=?1 AND NOT p.returned
     )
     INSERT INTO user_plans(user_id,plan,started_at,ends_at,months_from)
     SELECT ?1,(SELECT plan FROM paid ORDER BY ends_at DESC,plan DESC LIMIT 1),(SELECT max(starts_at) FROM paid WHERE paid_before IS NULL OR starts_at>paid_before),(SELECT max(ends_at) FROM paid),
       (SELECT max(starts_at) FROM paid WHERE paid_before IS NULL OR starts_at>max(paid_before,coalesce(charged_before+${GRACE_MS},0)))
     WHERE EXISTS (SELECT 1 FROM paid)
     ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan,started_at=excluded.started_at,ends_at=excluded.ends_at,months_from=max(coalesce(user_plans.months_from,user_plans.started_at),excluded.months_from) WHERE user_plans.ends_at IS NOT NULL`,
  ).bind(userId),
  // All of it was given back. The row stays, so that the month of the limits never goes back.
  db.prepare(
    `UPDATE user_plans SET ends_at=started_at WHERE user_id=?1 AND ends_at IS NOT NULL
       AND (SELECT count(*)>0 AND min(p.returned) FROM payment_periods p JOIN payment_subscriptions s ON s.id=p.subscription_id WHERE s.user_id=?1)`,
  ).bind(userId),
];

/** Applies a verified event. Repeated ones and those about nothing Linklog keeps change nothing. */
export async function applyEvent(env: Env, creem: Creem, event: PaymentEvent, now = Date.now()): Promise<Applied> {
  const news = newsOf(creem, event);
  if (!news) return "applied";
  const db = env.DB, { subscriptionId, checkoutId, ref, state, charge } = news, refund = typeof news.refund === "object" ? news.refund : null;
  // Once a subscription has an account it keeps it, whatever a later event carries.
  const owner = await db
    .prepare("SELECT coalesce((SELECT user_id FROM payment_subscriptions WHERE id=?),(SELECT user_id FROM payment_accounts WHERE ref=?)) user_id")
    .bind(subscriptionId, ref)
    .first<string | null>("user_id");
  if (!owner) return applyWithoutAccount(env, event, news, now);

  const statements = [
    // First, and it fails on an event already applied: the whole transaction is then undone. A cancellation is kept with the date it is
    // of, and not the one it was sent again, to know which period already had one (`OLD`).
    db.prepare("INSERT INTO payment_events(id,user_id,subscription_id,type,created_at) SELECT ?,user_id,?,?,? FROM payment_accounts WHERE user_id=?").bind(event.id, subscriptionId, event.type, event.type === "subscription.scheduled_cancel" ? news.since : event.createdAt, owner),
  ];
  const keepCharge = (id: string, period: Period | null, back?: { at: number; whole: boolean }) =>
    // Whichever is told first. The payment knows its period best, and one given back stays so. Until its payment is told, it is one only named (`found_at`).
    statements.push(db.prepare(
      `INSERT INTO payment_charges(id,user_id,subscription_id,starts_at,ends_at,refunded_at,part_at,found_at) SELECT ?1,user_id,?2,?3,?4,?5,?6,iif(?8,NULL,?9) FROM payment_accounts WHERE user_id=?7
       ON CONFLICT(id) DO UPDATE SET (starts_at,ends_at)=(SELECT iif(better,excluded.starts_at,starts_at),iif(better,excluded.ends_at,ends_at) FROM (SELECT ?8 OR starts_at IS NULL better)),
         refunded_at=coalesce(refunded_at,excluded.refunded_at),part_at=max(coalesce(part_at,excluded.part_at),coalesce(excluded.part_at,part_at)),found_at=iif(?8,NULL,found_at)
         WHERE payment_charges.subscription_id=excluded.subscription_id`,
    ).bind(id, subscriptionId, period?.start ?? null, period?.end ?? null, back?.whole ? back.at : null, back && !back.whole ? back.at : null, owner, back ? 0 : 1, now));
  if (state) {
    const { status, at, sold, period, failed, proof, cancelled } = state;
    statements.push(
      // The newest wins. Between two of the same date, a fixed choice (that it ends, or else the greater word), so that order still doesn't matter.
      // A cancelled subscription never comes back. One that goes on after the user chose how to pay next doesn't end, so the
      // choice is void, whichever of its events arrives first.
      db.prepare(
        `INSERT INTO payment_subscriptions(id,user_id,plan,every,plan_at,status,status_at) SELECT ?1,user_id,?2,?3,?4,?5,?6 FROM payment_accounts WHERE user_id=?7
         ON CONFLICT(id) DO UPDATE SET
           (plan,every,plan_at)=(SELECT iif(newer,excluded.plan,plan),iif(newer,excluded.every,every),iif(newer,excluded.plan_at,plan_at) FROM (SELECT excluded.plan IS NOT NULL AND (plan IS NULL OR (${PLAN_NEWER} AND NOT ${OLD})) newer)),
           (status,status_at)=(SELECT iif(newer,excluded.status,status),iif(iif('canceled' IN (status,excluded.status),${realDate("excluded.status_at")}>${realDate("status_at")},newer),excluded.status_at,status_at)
             FROM (SELECT excluded.status='canceled' OR (status<>'canceled' AND ${STATUS_NEWER} AND NOT ${OLD}) newer)),
           (asked_every,asked_at)=(SELECT iif(void,NULL,asked_every),iif(void,NULL,asked_at) FROM (SELECT excluded.status='active' AND NOT ${OLD} AND coalesce(max(excluded.status_at,coalesce(?8,0))>asked_at,0) void))`,
      ).bind(subscriptionId, sold?.plan ?? null, sold?.every ?? "month", sold ? Math.max(at, 0) : 0, status, at, owner, proof?.from ?? null, proof?.end ?? null, cancelled?.told ?? null, cancelled?.from ?? null, event.id, failed?.for.plan ?? null, failed?.for.every ?? null, proof?.start ?? null),
    );
    if (period) statements.push(db.prepare("INSERT INTO payment_periods(subscription_id,starts_at,ends_at) SELECT id,?,? FROM payment_subscriptions WHERE id=? ON CONFLICT DO NOTHING").bind(period.start, period.end, subscriptionId), paidTwice(db, owner, subscriptionId, period),
      // Time given by hand that was then charged for too.
      db.prepare("UPDATE payment_periods SET granted=0 WHERE subscription_id=? AND starts_at=? AND ends_at=? AND granted").bind(subscriptionId, period.start, period.end));
    if (charge) keepCharge(charge.id, charge.period);
    if (failed) statements.push(db.prepare("INSERT INTO payment_failures(subscription_id,at,plan,every) SELECT id,?,?,? FROM payment_subscriptions WHERE id=? ON CONFLICT DO NOTHING").bind(failed.at, failed.for.plan, failed.for.every, subscriptionId));
  }
  if (refund) keepCharge(refund.charge, refund.period, refund);
  // A refund told before anything tied the subscription to its account can carry the reference of another.
  if (state) statements.push(db.prepare("UPDATE payment_charges SET user_id=?1 WHERE subscription_id=?2 AND user_id<>?1").bind(owner, subscriptionId));
  if (state || refund) {
    statements.push(
      // Only Creem's list of payments takes time away (`settleRefund`). Another payment told of since gives it again.
      db.prepare(`UPDATE payment_periods AS p SET returned=0 WHERE p.subscription_id=? AND p.returned AND NOT ${LEFT_UNPAID}`).bind(subscriptionId),
      ...planFrom(db, owner),
    );
  }
  if (checkoutId) statements.push(db.prepare("UPDATE payment_checkouts SET status='completed',status_at=CASE status WHEN 'completed' THEN status_at ELSE ? END,subscription_id=? WHERE checkout_id=? AND user_id=?").bind(now, subscriptionId, checkoutId, owner));
  // Once what it sold is known to be paid, the checkout is over.
  statements.push(db.prepare("DELETE FROM payment_checkouts WHERE user_id=? AND subscription_id IN (SELECT subscription_id FROM payment_periods)").bind(owner));
  // Nothing paid seems to be left: Creem is asked, and if so it stops now and not when that time would have ended. A cancellation already
  // scheduled can be taken back at Creem. An answer on its way is older than this, so it is asked for again. One that has something paid goes on, with whatever was left to do from before.
  if (state || refund) statements.push(db.prepare(`DELETE FROM payment_cancellations WHERE subscription_id=?1 AND EXISTS(SELECT 1 FROM payment_subscriptions s WHERE s.id=?1 AND NOT ${TO_CHECK} AND NOT ${GIVEN_BACK})`).bind(subscriptionId));
  const stopping = state || refund ? statements.push(
    db.prepare(`INSERT INTO payment_cancellations(subscription_id,requested_at) SELECT s.id,?2 FROM payment_subscriptions s WHERE s.id=?1 AND (${TO_CHECK} OR (s.status<>'canceled' AND ${GIVEN_BACK}))
      ON CONFLICT DO UPDATE SET cancelled_at=NULL,tried_at=NULL WHERE EXISTS(SELECT 1 FROM payment_subscriptions s WHERE s.id=?1 AND ${TO_CHECK})`).bind(subscriptionId, now),
  ) - 1 : null;
  if (refund) statements.push(db.prepare(`SELECT 1 FROM payment_charges c JOIN payment_periods p ON p.subscription_id=c.subscription_id AND p.starts_at=c.starts_at AND p.ends_at=c.ends_at
     WHERE c.id=?1 AND c.subscription_id=?2 AND NOT EXISTS(SELECT 1 FROM payment_charges u WHERE u.subscription_id=?2 AND u.starts_at=c.starts_at AND u.ends_at=c.ends_at AND u.id ${UNNAMED} AND c.refunded_at IS NOT NULL)`).bind(refund.charge, subscriptionId));
  try {
    const done = await db.batch(statements), [recorded, , periodKept, twice] = done;
    // The account was deleted since it was read.
    if (!recorded!.meta.changes) return applyWithoutAccount(env, event, news, now);
    // Money was taken and the account has no more time for it, or not as much as it paid for.
    if (news.paid && !(state?.period && periodKept!.meta.changes && !twice!.results.length)) await paymentAlert(env, "paid", state?.sold ? "no_new_time" : "unknown_product");
    if (news.refund === "unclear") await paymentAlert(env, "refund", "unclear");
    if (refund && !done.at(-1)!.results.length) await paymentAlert(env, "refund", "unknown_payment");
    if (stopping !== null && done[stopping]!.meta.changes) return "stop";
  } catch (error) {
    if (/UNIQUE constraint failed: payment_events\.id/.test(String(error))) return "applied";
    throw error;
  }
  return "applied";
}

type OpenCheckout = { plan: PaidPlan; every: PayEvery; status: Exclude<CheckoutStatus, "expired">; /** Only while it can be paid. */ url: string | null };
/**
 * Asks Creem what became of the checkout the account has open, and writes it down. Null when there is none: it expired,
 * or what it sold is known. That a checkout was paid ties its subscription to the account, but only the signed event
 * gives the plan. When Creem doesn't answer it throws: neither time nor silence proves that nothing was charged.
 */
export async function checkCheckout(env: Env, creem: Creem, userId: string, now = Date.now()): Promise<OpenCheckout | null> {
  const open = await env.DB
    .prepare("SELECT c.checkout_id id,a.ref FROM payment_checkouts c JOIN payment_accounts a ON a.user_id=c.user_id WHERE c.user_id=?")
    .bind(userId)
    .first<{ id: string; ref: string }>();
  if (!open) return null;
  const { status, object } = await retrieveCheckout(creem, open.id);
  // An event may have completed it meanwhile, and nothing undoes that.
  if (status === "expired") await env.DB.prepare("DELETE FROM payment_checkouts WHERE checkout_id=? AND status<>'completed'").bind(open.id).run();
  else await env.DB.prepare("UPDATE payment_checkouts SET status=?1,status_at=?2 WHERE checkout_id=?3 AND status NOT IN ('completed',?1)").bind(status, now, open.id).run();
  // The same thing `checkout.completed` says, read instead of waited for. That event changes nothing when it comes.
  if (status === "completed") await applyEvent(env, creem, { id: `checked:${open.id}`, type: "checkout.completed", createdAt: now, object: { ...object, metadata: { linklog_ref: open.ref } } }, now);
  const left = await env.DB.prepare("SELECT plan,every,status,url FROM payment_checkouts WHERE checkout_id=?").bind(open.id).first<OpenCheckout>();
  return left && { ...left, url: left.status === "pending" ? left.url : null };
}

/** From the cron: money was taken and nothing says for what. Its events have to be sent again from Creem, or the row removed by hand. The same for a payment that only a refund of a part of it, or Creem's list, named. */
export async function watchCheckouts(env: Env, now = Date.now()) {
  if (!creemConfig(env)) return;
  const stuck = await env.DB.prepare("SELECT 1 FROM payment_checkouts WHERE status='completed' AND status_at<? LIMIT 1").bind(now - UNMATCHED_ALERT_MS).first();
  if (stuck) await paymentAlert(env, "event", "unconfirmed");
  const untold = await env.DB.prepare("SELECT 1 FROM payment_charges WHERE found_at<? AND refunded_at IS NULL LIMIT 1").bind(now - UNMATCHED_ALERT_MS).first();
  if (untold) await paymentAlert(env, "event", "untold_payment");
}

/** One cancelled with paid time left counts too: a new one would charge for those days again. */
const SUBSCRIBED = "SELECT 1 FROM payment_subscriptions WHERE user_id=?1 AND status<>'canceled' UNION ALL SELECT 1 FROM user_plans WHERE user_id=?1 AND (ends_at IS NULL OR ends_at>?2)";
const lastEnd = (of: string) => `(SELECT ends_at FROM payment_periods WHERE subscription_id=s.id AND NOT ${of} ORDER BY starts_at DESC,ends_at DESC LIMIT 1)`;
/** When the last period paid of the subscription `s` ends. */
const LAST_END = lastEnd("returned");
/** The same, of the periods Creem charged for, given back or not: time given by hand isn't one it knows. */
const CHARGED_END = lastEnd("granted");
/** Creem said that the subscription `s` was over, with the last period it charged for that is known here as its last. */
const CONFIRMED = `s.confirmed_end IS coalesce(${CHARGED_END},0)`;
/**
 * The account's cancelled subscriptions that Creem hasn't confirmed as over. One cancelled just as it renewed may have been
 * charged for a period whose event is still on its way, so until it does nothing else is sold.
 */
const UNCONFIRMED = `SELECT s.id,${CHARGED_END} ends FROM payment_subscriptions s WHERE s.user_id=?1 AND s.status='canceled' AND NOT ${CONFIRMED}`;
/** Whether the last payment Creem names isn't known here: a second one of the period that `ends`, say. One only named here, with money left in it, still is. One of that period kept without its id could be it, and one from before they were kept is. */
const isNews = async ({ DB }: Env, id: string, charge: string | null, ends: number | null) =>
  !!charge && !!(await DB.prepare(`SELECT max(ends_at IS ?3) AND NOT max((id=?1 AND (found_at IS NULL OR refunded_at IS NOT NULL)) OR (id ${UNNAMED} AND ends_at IS ?3)) news FROM payment_charges WHERE subscription_id=?2`).bind(charge, id, ends).first<number>("news"));
/**
 * Asks Creem about them, and writes down each one it says is cancelled, with the last period and payment known here as its last. That holds
 * for good: a cancelled one never comes back, and another payment of it would change that end. True: none is left. When Creem
 * doesn't answer it throws.
 */
async function confirmEnds(env: Env, creem: Creem, userId: string) {
  const { results } = await env.DB.prepare(UNCONFIRMED).bind(userId).all<{ id: string; ends: number | null }>();
  const over = await Promise.all(results.map(async ({ id, ends }) => {
    const { status, periodEnd, charge } = await retrieveSubscription(creem, id);
    if (status !== "canceled" || (ends !== null && periodEnd !== ends)) return false;
    if (await isNews(env, id, charge, ends)) return false;
    await env.DB.prepare("UPDATE payment_subscriptions SET confirmed_end=? WHERE id=?").bind(ends ?? 0, id).run();
    return true;
  }));
  return over.every(Boolean);
}

/** What the page has Creem asked: what became of the payment page left open, and whether the last subscription is really over. */
export async function checkPayments(env: Env, creem: Creem, userId: string, now = Date.now()) {
  await checkCheckout(env, creem, userId, now);
  if (!(await env.DB.prepare(`${SUBSCRIBED} LIMIT 1`).bind(userId, now).first())) await confirmEnds(env, creem, userId);
}

/**
 * The page to pay for what `product` sells. An account has one at a time, because each could be paid: whoever asks again, from any tab,
 * gets the same one until Creem says that it expired. None opens until Creem says that the last subscription charged for no
 * more time than is known here. Nothing is given until Creem says it was paid.
 */
export async function startCheckout(env: Env, creem: Creem, userId: string, product: Product, successUrl: string, now = Date.now()) {
  // It goes round again only when another request got ahead.
  for (let tries = 0; tries < 3; tries++) {
    if (await env.DB.prepare(`${SUBSCRIBED} LIMIT 1`).bind(userId, now).first()) throw new HttpError(409, "You already have a subscription. You can choose a plan again when it ends.", "already-subscribed");
    const open = await checkCheckout(env, creem, userId, now);
    if (open && !open.url) throw new HttpError(409, `Your payment for ${PLANS[open.plan].name} is on its way. Don't pay again: you get your plan as soon as it's confirmed.`, "payment-pending");
    if (open && (open.plan !== product.plan || open.every !== product.every)) throw new HttpError(409, `You already have a payment page open for ${PLANS[open.plan].name}, paid ${open.every}ly. Continue with it, or wait until it expires to choose again.`, "checkout-open");
    if (open) return open.url!;
    if (!(await confirmEnds(env, creem, userId))) throw new HttpError(409, "It isn't confirmed yet that your last subscription is over. You can pay once it is, so that you aren't charged twice.", "not-over");
    const ref = await env.DB
      .prepare("INSERT INTO payment_accounts(user_id,ref) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET ref=ref RETURNING ref")
      .bind(userId, crypto.randomUUID())
      .first<string>("ref");
    const { id, url } = await createCheckout(creem, { product, ref: ref!, successUrl });
    // The page is given out only once it is the account's: one that nobody was given can't be paid.
    const { meta } = await env.DB
      .prepare(`INSERT INTO payment_checkouts(user_id,checkout_id,url,plan,every,status,status_at) SELECT ?1,?3,?4,?5,?6,'pending',?2 WHERE NOT EXISTS (${SUBSCRIBED}) AND NOT EXISTS (${UNCONFIRMED}) ON CONFLICT DO NOTHING`)
      .bind(userId, now, id, url, product.plan, product.every)
      .run();
    if (meta.changes) return url;
  }
  throw new HttpError(502, "The payment page didn't open. Try again.", "payments-unavailable");
}

const unknownSubscription = () => new HttpError(502, "This subscription can't be cancelled here: the payment provider doesn't know it.", "subscription-unknown");
/**
 * Asks Creem to cancel what the account is subscribed to: at the end of the month or year paid, or now when there is none (time
 * given by hand is none of Creem's, and stays). Only
 * Creem's event then changes what Linklog shows, so asking again before it arrives asks Creem again. It also drops what was
 * chosen to pay for next, unless that was chosen since.
 */
export async function requestCancellation(env: Env, creem: Creem, userId: string, now = Date.now()) {
  const { results: live } = await env.DB
    .prepare("SELECT id,status,asked_at,EXISTS(SELECT 1 FROM payment_periods WHERE subscription_id=s.id AND ends_at>?2 AND NOT granted AND NOT returned) paid FROM payment_subscriptions s WHERE user_id=?1 AND status<>'canceled'")
    .bind(userId, now)
    .all<{ id: string; status: string; asked_at: number | null; paid: number }>();
  if (!live.length) throw new HttpError(409, "There is no subscription to cancel.", "no-subscription");
  const pending = live.filter((s) => !(s.paid && s.status === "scheduled_cancel"));
  const asked = await Promise.allSettled(pending.map(async (s) => {
    // Asking again won't help, and no event will come about it.
    if (!(await cancelSubscription(creem, s.id, s.paid ? "period-end" : "now"))) throw unknownSubscription();
  }));
  const failures = asked.filter((r) => r.status === "rejected");
  // One that asking again can solve goes before one that it can't: it may still charge.
  const failed = failures.find((r) => !(r.reason instanceof HttpError)) ?? failures[0];
  if (!failed) return void (await env.DB.batch(live.map((s) => env.DB.prepare("UPDATE payment_subscriptions SET asked_every=NULL,asked_at=NULL WHERE id=? AND asked_at IS ?").bind(s.id, s.asked_at))));
  console.error(JSON.stringify({ event: "payment_cancel_failed", error: failed.reason instanceof Error ? failed.reason.message.slice(0, 80) : "unknown" }));
  throw failed.reason instanceof HttpError ? failed.reason : new HttpError(502, "The subscription wasn't cancelled. Try again.", "payments-unavailable");
}

/** The subscription the page speaks of. Of several, one that may still charge (saying that nothing renews would hide it), else the newest. */
const CURRENT = `SELECT id,plan,every,asked_every,asked_at,status,status_at,${LAST_END} paid_until,${GIVEN_BACK} given_back
  FROM payment_subscriptions s WHERE user_id=? ORDER BY CASE status WHEN 'canceled' THEN 2 WHEN 'scheduled_cancel' THEN 1 ELSE 0 END,${realDate("status_at")} DESC LIMIT 1`;
type Current = { id: string; plan: string | null; every: PayEvery; asked_every: PayEvery | null; asked_at: number | null; status: string; status_at: number; paid_until: number | null; given_back: number };

/**
 * How the user chose to pay once the period paid ends, and when that is. Undefined where that can't be chosen, or nothing can
 * change any more. A choice stands while the subscription is ending, or while there is no news since it was made. If the
 * cancellation is taken back at Creem, or never got there, it renews as it was and the choice is void (`applyEvent`).
 */
function intervalOf({ simulated, products }: Creem, sub: Current, now: number): Payments["interval"] {
  if (!simulated || products.filter((p) => p.plan === sub.plan).length < 2) return undefined;
  const chosen = ENDING.includes(sub.status) || (sub.asked_at && sub.asked_at > sub.status_at) ? sub.asked_every : null;
  const at = sub.paid_until && sub.paid_until > now ? new Date(sub.paid_until).toISOString() : null;
  return chosen || (at && RENEWING.includes(sub.status)) ? { at, chosen } : undefined;
}

/**
 * Writes down that the user will pay by the `every` month or year once the period paid ends, and asks Creem not to renew. That is
 * all it is asked: its `upgrade` would charge at once (docs/plans-and-quotas.md). `at` is the end the user was shown: a page from
 * before a renewal would otherwise change the next one. The choice is written first, so that if the answer is lost every
 * tab says that it isn't confirmed. Only the signed event confirms it, and nothing is charged or given until they pay.
 */
export async function requestInterval(env: Env, creem: Creem, userId: string, every: PayEvery, at: string, now = Date.now()) {
  const sub = await env.DB.prepare(CURRENT).bind(userId).first<Current>(), ending = !!sub && ENDING.includes(sub.status);
  const refused = () => new HttpError(409, "Your subscription changed since this page showed it. Check what it says now.", "interval-refused");
  if (!sub || intervalOf(creem, sub, now)?.at !== at || !creem.products.some((p) => p.plan === sub.plan && p.every === every) || !(ending || (RENEWING.includes(sub.status) && every !== sub.every)))
    throw refused();
  if (ending) {
    // It already won't renew, unless that or the choice was dropped meanwhile. The date stays the first one's: news since then
    // that it goes on still voids the choice.
    const { meta } = await env.DB.prepare("UPDATE payment_subscriptions SET asked_every=? WHERE id=? AND asked_every IS NOT NULL AND status IN ('scheduled_cancel','canceled')").bind(every, sub.id).run();
    if (!meta.changes) throw refused();
    return;
  }
  const askedAt = Math.max(now, sub.status_at + 1);
  await env.DB.prepare("UPDATE payment_subscriptions SET asked_every=?,asked_at=? WHERE id=?").bind(every, askedAt, sub.id).run();
  let known: boolean;
  try {
    known = await cancelSubscription(creem, sub.id, "period-end");
  } catch (error) {
    throw unavailable("payment_interval_failed", "The change wasn't confirmed. Try again.", error);
  }
  // Creem has it from now on: only later news that the subscription goes on is about this. Until here, news that it was active may be from before.
  if (known) return void (await env.DB.prepare("UPDATE payment_subscriptions SET asked_every=coalesce(asked_every,?1),asked_at=max(?2,?3) WHERE id=?4 AND (asked_at IS NULL OR asked_at=?3)").bind(every, Date.now(), askedAt, sub.id).run());
  // Nothing was asked for after all. A request made after this one stays.
  await env.DB.prepare("UPDATE payment_subscriptions SET asked_every=?,asked_at=? WHERE id=? AND asked_every=? AND asked_at=?").bind(sub.asked_every, sub.asked_at, sub.id, every, askedAt).run();
  throw unknownSubscription();
}

export type SubscriptionState = Pick<Payments, "plan" | "endsAt" | "grace" | "renewsAt" | "interval" | "settling" | "refunded" | "refund" | "subscription" | "checkout">;
/** SQL: whether what is left paid, as far as the payment `c` given back reaches, is only one that came without its id: it can be `c` itself. */
const UNMATCHED = `(SELECT count(*)>0 AND min(u.id ${UNNAMED}) FROM payment_charges u WHERE u.subscription_id=c.subscription_id AND u.ends_at>=c.ends_at AND u.refunded_at IS NULL)`;
/**
 * The last refund that leaves the plan as it is, of a payment for time still running: a part of one, or the whole of one while another keeps
 * the plan (`unmatched`: what keeps it can be that same payment), or until Creem says whether one does (`checking`). Not one that took its time
 * away, nor that of a plan that ended, and was then bought again.
 */
const REFUND = `SELECT at,kind FROM (SELECT c.starts_at,c.ends_at,coalesce(c.refunded_at,c.part_at) at,CASE WHEN c.refunded_at IS NULL THEN 'part'
    WHEN EXISTS(SELECT 1 FROM payment_periods p WHERE p.subscription_id=c.subscription_id AND p.starts_at=c.starts_at AND p.ends_at=c.ends_at AND NOT p.returned AND ${LEFT_UNPAID}) THEN 'checking'
    WHEN ${UNMATCHED} THEN 'unmatched' ELSE 'one' END kind
    FROM payment_charges c WHERE c.user_id=?1 AND NOT EXISTS(SELECT 1 FROM payment_periods p WHERE p.subscription_id=c.subscription_id AND p.starts_at=c.starts_at AND p.ends_at=c.ends_at AND p.returned)) r
  WHERE starts_at<=?2 AND ends_at>?2 AND EXISTS(SELECT 1 FROM payment_periods o JOIN payment_subscriptions s ON s.id=o.subscription_id WHERE s.user_id=?1 AND NOT o.returned AND NOT o.granted AND o.starts_at<=max(r.at,r.starts_at) AND o.ends_at>?2)
  ORDER BY kind='checking' DESC,at DESC LIMIT 1`;
/** The plan in force, and the subscription it comes from or that is on its way. The checkout is as last heard of: this asks Creem nothing. */
export async function subscriptionState(db: D1Database, creem: Creem, userId: string, now = Date.now()): Promise<SubscriptionState> {
  const [row, sub, checkout, unconfirmed, refund] = await Promise.all([
    db.prepare(PLAN_ROW).bind(userId).first<PlanRow>(),
    db.prepare(CURRENT).bind(userId).first<Current>(),
    db.prepare("SELECT plan,every,status FROM payment_checkouts WHERE user_id=?").bind(userId).first<{ plan: PaidPlan; every: PayEvery; status: string }>(),
    db.prepare(`${UNCONFIRMED} LIMIT 1`).bind(userId).first(),
    db.prepare(REFUND).bind(userId, now).first<{ at: number; kind: NonNullable<Payments["refund"]>["kind"] }>(),
  ]);
  const { id } = planAt(row, now);
  const paidEnd = id !== "free" && row?.ends_at ? row.ends_at : null, last = paidEnd && planEnd(row!)!;
  const grace = paidEnd && last && last > paidEnd ? { from: new Date(last - GRACE_MS).toISOString(), until: new Date(last).toISOString() } : null;
  const ends = paidEnd && (paidEnd > now ? paidEnd : last);
  // Creem's own dates aren't kept: the next payment is due when the last period paid ends, and once that is past nobody knows.
  const renews = ends && ends === paidEnd && sub && ["active", "trialing"].includes(sub.status) && sub.paid_until !== ends ? { renewsAt: sub.paid_until && sub.paid_until > now ? new Date(sub.paid_until).toISOString() : null } : {};
  const interval = sub ? intervalOf(creem, sub, now) : undefined;
  const settling = id === "free" && sub?.status === "canceled" && !!unconfirmed;
  return { plan: id, endsAt: ends ? new Date(ends).toISOString() : null, ...(grace && { grace }), ...renews, ...(interval && { interval }), ...(settling && { settling: true as const }), ...(id === "free" && sub?.given_back && { refunded: true as const }), ...(id !== "free" && refund && { refund: { at: new Date(refund.at).toISOString(), kind: refund.kind } }), subscription: sub && { plan: sub.plan, every: sub.plan ? sub.every : null, status: sub.status }, checkout: checkout && { plan: checkout.plan, every: checkout.every, open: checkout.status === "pending" } };
}

const offers = ({ simulated, products }: Creem): PaidPlanOffer[] =>
  (["plus", "pro"] as const).map((id) => {
    const { name, monthly, savedLinks, tags } = PLANS[id];
    return { id, name, ...monthly, saved: savedLinks, tags, ...(simulated && { price: Object.fromEntries(products.filter((p) => p.plan === id).map((p) => [p.every, p.price])) }) };
  });
/** What Settings > Usage shows about payments. Undefined while they are off, and then it shows nothing. */
export async function paymentsOf(env: Env, userId: string): Promise<Payments | undefined> {
  const creem = creemConfig(env);
  return creem ? { ...(await subscriptionState(env.DB, creem, userId)), plans: offers(creem), every: [...new Set(creem.products.map((p) => p.every))] } : undefined;
}

/**
 * For the transaction that deletes a user, before their rows go: notes the subscriptions to cancel at Creem, the ones
 * it confirmed as over (for their late events), and the reference a checkout still open would be paid with. That an event
 * called one cancelled isn't enough: it can be older than a charge. What Creem confirmed is about the charges known by then,
 * so the last one's date is its `tried_at`, and a newer charge opens it again. One sent again by hand has a new date, but
 * never one after the newest news of the subscription.
 */
export const forgetPayments = (db: D1Database, userId: string, now: number) => [
  db.prepare(
    `INSERT INTO payment_cancellations(subscription_id,requested_at,tried_at,cancelled_at)
     SELECT id,?1,iif(confirmed,charged_at,NULL),iif(confirmed,?1,NULL) FROM (SELECT s.id,
       min(iif(s.status_at<${REAL_MS.from},?1,s.status_at),coalesce((SELECT max(created_at) FROM payment_events WHERE user_id=?2 AND subscription_id=s.id AND type='subscription.paid'),0)) charged_at,
       s.status='canceled' AND ${CONFIRMED} confirmed FROM payment_subscriptions s WHERE s.user_id=?2) WHERE true
     ON CONFLICT DO UPDATE SET requested_at=excluded.requested_at,tried_at=excluded.tried_at,cancelled_at=excluded.cancelled_at`,
  ).bind(now, userId),
  db.prepare("INSERT INTO payment_deleted_refs(ref) SELECT ref FROM payment_accounts WHERE user_id=? ON CONFLICT DO NOTHING").bind(userId),
];

/** How long a cancelled one is remembered, so that its late events are known. A refund or a dispute can take months. */
const REMEMBER_MS = 180 * 86_400_000;
/**
 * A payment was given back whole, and nothing known here is left paid. Creem is asked for every payment of the subscription. One that
 * nobody told of yet is written down, and then nothing changes: a list never gives time, but a payment in it keeps what there was.
 * Without one, that time stops counting. True: the subscription has to stop. An answer that isn't whole and clear throws, and
 * proves nothing.
 */
async function settleRefund({ DB }: Env, creem: Creem, id: string, now: number) {
  const { status, charge, customer, periodEnd } = await retrieveSubscription(creem, id);
  const charges = await retrieveCharges(creem, id, customer);
  // While Creem was being asked its event came, or another refund did: this answer can be older than that.
  const asked = "EXISTS(SELECT 1 FROM payment_cancellations WHERE subscription_id=?1 AND tried_at=?2 AND cancelled_at IS NULL)";
  if (!(await DB.prepare(`SELECT 1 WHERE ${asked}`).bind(id, now).first())) return { stop: false, over: false };
  const { results: known } = await DB.prepare("SELECT id,user_id,starts_at,refunded_at FROM payment_charges WHERE subscription_id=?").bind(id).all<{ id: string; user_id: string; starts_at: number | null; refunded_at: number | null }>();
  const unclear = (why: string) => new Error(`Creem's list of payments ${why}.`);
  if (charge && !charges.has(charge)) throw unclear("lacks the last one");
  if (known.some((c) => c.refunded_at !== null && !charges.get(c.id)?.refunded)) throw unclear("lacks a refund");
  // Not while the last charge failed: Creem can move on to a period that nobody paid.
  if (![...FAILED, "canceled"].includes(status) && periodEnd > Math.max(...[...charges.values()].map((c) => c.period?.end ?? 0)) + EARLY_MS) throw unclear("lacks the period in course");
  const untold = [...charges.values()].filter((c) => c.money && !known.some((k) => k.id === c.id && k.starts_at !== null));
  if ([...charges.values()].some((c) => c.money && !c.period)) throw unclear("has one without its period");
  const owner = await DB.prepare("SELECT user_id FROM payment_subscriptions WHERE id=?").bind(id).first<string>("user_id");
  const done = owner ? await DB.batch([
    ...untold.map((c) => DB.prepare(
      `INSERT INTO payment_charges(id,user_id,subscription_id,starts_at,ends_at,found_at) SELECT ?3,user_id,id,?4,?5,?2 FROM payment_subscriptions WHERE id=?1 AND ${asked}
       ON CONFLICT(id) DO UPDATE SET starts_at=excluded.starts_at,ends_at=excluded.ends_at WHERE starts_at IS NULL AND subscription_id=excluded.subscription_id`,
    ).bind(id, now, c.id, c.period!.start, c.period!.end)),
    DB.prepare(`UPDATE payment_periods AS p SET returned=${LEFT_UNPAID} WHERE p.subscription_id=?1 AND ${asked}`).bind(id, now),
    ...planFrom(DB, owner),
    DB.prepare(`DELETE FROM payment_cancellations WHERE subscription_id=?1 AND tried_at=?2 AND EXISTS(SELECT 1 FROM payment_subscriptions s WHERE s.id=?1 AND NOT ${GIVEN_BACK})`).bind(id, now),
    DB.prepare(`SELECT 1 WHERE ${asked}`).bind(id, now),
  ]) : [];
  return { stop: !!done.at(-1)?.results.length, over: status === "canceled" };
}

/**
 * Cancels at Creem the subscriptions of deleted accounts, and settles those with a payment given back whole (`settleRefund`), right after
 * that and from the cron until it works. The ones never tried go first, then the ones tried longest ago, up to `limit`. One that Creem
 * refuses to cancel is done only if Creem says that it is cancelled now. One that fails doesn't stop the rest; the failure is thrown at
 * the end, so it becomes an alert.
 */
export async function finishCancellations(env: Env, now = Date.now(), limit = 20) {
  await env.DB.prepare("DELETE FROM payment_cancellations WHERE cancelled_at<?").bind(now - REMEMBER_MS).run();
  const { results } = await env.DB
    .prepare(`SELECT c.subscription_id id,s.id IS NOT NULL live FROM payment_cancellations c LEFT JOIN payment_subscriptions s ON s.id=c.subscription_id
      WHERE c.cancelled_at IS NULL ORDER BY c.tried_at,c.requested_at DESC LIMIT ?`)
    .bind(limit)
    .all<{ id: string; live: number }>();
  if (!results.length) return;
  const creem = creemConfig(env);
  if (!creem) throw new Error("Subscriptions to cancel are still charging and payments are off.");
  let failure: unknown;
  for (const { id, live } of results) {
    await env.DB.prepare("UPDATE payment_cancellations SET tried_at=? WHERE subscription_id=?").bind(now, id).run();
    try {
      // Asked again on every try: another payment can show up in between.
      const settled = live ? await settleRefund(env, creem, id, now) : null;
      if (settled && !settled.stop) continue;
      if (!settled?.over) await cancelSubscription(creem, id).then((found) => {
        if (live && !found) throw new Error("Creem doesn't know a subscription to cancel.");
      }).catch(async (refused) => {
        const known = await retrieveSubscription(creem, id).catch(() => null);
        if (known?.status !== "canceled") throw refused;
      });
      // Unless a charge was told of meanwhile, or another run is on it: the answer can be older than that.
      await env.DB.prepare("UPDATE payment_cancellations SET cancelled_at=?1 WHERE subscription_id=?2 AND tried_at=?1").bind(now, id).run();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}
