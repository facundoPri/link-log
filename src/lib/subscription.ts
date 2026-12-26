import type { PaidPlanOffer, PayEvery, Payments } from "../types";

const day = new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** "Dec 31, 2027, 9:00 PM", in the user's own time zone. With its year: what is paid for can last one. */
const endOf = (at: string) => day.format(new Date(at));
/** How often it is paid, as a name and inside a sentence. */
export const INTERVAL = { month: { name: "Monthly", as: "monthly" }, year: { name: "Yearly", as: "yearly" } } satisfies Record<PayEvery, { name: string; as: string }>;
/** "Plus, paid yearly". */
const paidAs = (name: string, every: PayEvery) => `${name}, paid ${INTERVAL[every].as}`;

/**
 * The period paid for and the one after it: how often each is paid, and when one gives way to the other. `asked`: what the
 * next one was asked to be, while nothing confirms it. `failed`: the last payment did, so there may be no next one.
 */
export type Periods = { now: PayEvery; next: PayEvery; asked?: PayEvery; until: string; at: string; failed: boolean };
/**
 * What Settings says and offers about a subscription. `confirming`: a payment is on its way, but nothing has reported it.
 * `resume`: what the payment page the account has open is for. `periods`: only where how often it is paid can change.
 */
export type SubscriptionView = { name: string; text: string; choose: boolean; cancel: boolean; confirming: boolean; resume: { offer: PaidPlanOffer; every: PayEvery } | null; periods: Periods | null };

const ACTIVE = ["active", "trialing"], FAILED = ["past_due", "unpaid"], ENDING = ["scheduled_cancel", "canceled"];

/**
 * An account can be on Free and still have a subscription: its payment is not confirmed yet, or failed. Another can't be
 * bought then (the server refuses it), so it says why and offers to cancel the one there is. A payment page left open
 * is the same: a second one could be paid too, so it offers the first. `paying`: the browser just came back from paying
 * there. The provider's word may be behind, so for a while there is nothing to pay.
 */
export function subscriptionView({ plan, endsAt, renewsAt, renewal, subscription, checkout, plans }: Payments, paying = false): SubscriptionView {
  const status = subscription?.status ?? "canceled", live = status !== "canceled";
  if (plan === "free") {
    const offer = !live && !paying && checkout?.open && plans.find((p) => p.id === checkout.plan);
    const resume = offer ? { offer, every: checkout!.every } : null;
    const confirming = live ? ACTIVE.includes(status) : !!checkout && !resume;
    // The payment on its way is the renewal's, so it is for what was chosen for it, if that is known.
    const bought = live ? subscription && { ...subscription, every: renewal ? (renewal.asked ? null : renewal.every) : subscription.every } : checkout, awaited = plans.find((p) => p.id === bought?.plan);
    const text = resume
      ? `You started a payment for ${paidAs(resume.offer.name, resume.every)}, that isn’t confirmed. Continue it, or check again if you already paid. You can choose again once that payment page expires.`
      : confirming
        ? `The payment for ${awaited && bought?.every ? `${paidAs(awaited.name, bought.every)},` : "your subscription"} hasn’t been confirmed yet. You get your plan as soon as it is.`
        : !live
          ? "Choose a plan to do more each month."
          : FAILED.includes(status)
            ? "The last payment didn’t go through. Cancel the subscription to choose a plan again."
            : "Your plan ended, but its subscription is still open. Cancel it to choose a plan again.";
    return { name: "Free", text, choose: !live && !checkout, cancel: live, confirming, resume, periods: null };
  }
  const name = plans.find((p) => p.id === plan)?.name ?? plan;
  // How it is paid is the subscription's: a plan given by hand has none.
  const paid = endsAt && subscription?.plan === plan && subscription.every;
  const periods = subscription?.plan === plan && subscription.every && renewal?.at ? { now: subscription.every, next: renewal.every, asked: renewal.asked, until: endOf(renewal.at), at: renewal.at, failed: FAILED.includes(status) } : null;
  const then = periods && !periods.asked && periods.next !== periods.now ? `, and from then on it’s paid ${INTERVAL[periods.next].as}` : "";
  const until = endsAt && endOf(endsAt), keep = `You keep ${name} until ${until}.`;
  const text = !until
    ? `You have ${name} with no end date.`
    : !subscription
      ? keep
      : ACTIVE.includes(status)
        ? renewsAt === undefined ? `Renews on ${until}${then}.` : renewsAt ? `Renews on ${endOf(renewsAt)}${then}. ${keep}` : keep
        : ENDING.includes(status)
          ? `Ends on ${until}. It won’t renew. You can choose a plan again then.`
          : FAILED.includes(status)
            ? `The last payment didn’t go through. ${keep}`
            : keep;
  return { name: paid ? paidAs(name, paid) : name, text, choose: false, cancel: live && status !== "scheduled_cancel", confirming: false, resume: null, periods };
}

/** What the page waits for a signed event to say. */
export type Waiting = "payment" | "cancel" | "change";
/** `cancelling`: this tab asked to cancel. Null: nothing was asked for, or it already happened. */
export const waitingFor = (cancelling: boolean, { cancel, confirming, periods }: SubscriptionView): Waiting | null => (cancelling && cancel ? "cancel" : confirming ? "payment" : periods?.asked ? "change" : null);

/** What each period is, and until or from when. */
export const periodsText = ({ now, next, asked, until, failed }: Periods) => ({
  current: `${INTERVAL[now].name}, until ${until}.`,
  next: `${INTERVAL[next].name}, ${failed ? "if the payment goes through" : `from ${until}`}.${asked ? ` You asked for ${INTERVAL[asked].as}, and it isn’t confirmed yet.` : ""}`,
});

/** What moving to `every` from the next period on does, said before it is done. */
export const changeText = (every: PayEvery, { until }: Periods) =>
  `You pay nothing now, and nothing changes until ${until}, when what you paid for ends. From then on you pay ${every === "year" ? "once a year" : "every month"} until you cancel. Your limits stay the same and still start over every month. You can undo this until then.`;

const num = (n: number) => n.toLocaleString("en");
export const offerText = ({ links, autotags, lenses, saved, tags }: PaidPlanOffer) =>
  `${num(links)} new links, ${num(autotags)} auto-tags and ${num(lenses)} lens evaluations a month. Keeps up to ${num(saved)} links and ${tags} tags.`;

/** What cancelling does, said before it is done. */
export function cancelText({ plan, endsAt, plans, subscription, renewal }: Payments) {
  if (plan === "free") return "It stops now and you won’t be charged again. If a payment already went through, you keep the time it paid for.";
  const name = plans.find((p) => p.id === plan)?.name ?? plan;
  if (!endsAt) return `You won’t be charged again. You keep ${name}.`;
  const next = renewal && (renewal.asked ?? renewal.every);
  const dropped = next && next !== subscription?.every ? ` It won’t change to ${INTERVAL[next].as} either.` : "";
  return `You won’t be charged again.${dropped} You keep ${name} until ${endOf(endsAt)}, and then your account is on Free. Nothing you saved is deleted.`;
}
