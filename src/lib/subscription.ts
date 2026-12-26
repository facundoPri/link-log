import type { PaidPlanOffer, PayEvery, Payments } from "../types";

const day = new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** "Dec 31, 2027, 9:00 PM", in the user's own time zone. With its year: what is paid for can last one. */
const endOf = (at: string) => day.format(new Date(at));
const EACH: Record<PayEvery, string> = { month: "Monthly", year: "Yearly" };
/** "Plus, paid yearly". */
const paidAs = (name: string, every: PayEvery) => `${name}, paid ${every}ly`;

/**
 * What Settings says and offers about a subscription. `confirming`: a payment is on its way, but nothing has reported it.
 * `resume`: what the payment page the account has open is for. `periods`: the one paid for and the one after it, where how
 * often it is paid can change; `change` while it can be asked for.
 */
export type Periods = { now: PayEvery; next: PayEvery; until: string; at: string; change: boolean };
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
    // The payment on its way is the renewal's, so it is for what was chosen for it.
    const bought = live ? subscription && { ...subscription, every: renewal?.every ?? subscription.every } : checkout, awaited = plans.find((p) => p.id === bought?.plan);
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
  const periods = paid && renewal?.at ? { now: paid, next: renewal.every, until: endOf(renewal.at), at: renewal.at, change: status === "active" } : null;
  const then = periods && periods.next !== periods.now ? `, and from then on it’s paid ${periods.next}ly` : "";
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

/** What this tab asked for: to cancel, or how often to pay from the next period on. */
export type Asked = "cancel" | PayEvery;
/** What the page waits for a signed event to say. */
export type Waiting = "payment" | "cancel" | "change";
/** `asked`: by this tab. Null: nothing was asked for, or it already happened. */
export function waitingFor(asked: Asked | null, { cancel, confirming, periods }: SubscriptionView): Waiting | null {
  if (asked === "cancel" && cancel) return "cancel";
  if (asked && asked !== "cancel" && periods?.change && periods.next !== asked) return "change";
  return confirming ? "payment" : null;
}

/** What each period is, and until or from when. */
export const periodsText = ({ now, next, until }: Periods) => ({ current: `${EACH[now]}, until ${until}`, next: `${EACH[next]}, from ${until}` });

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
  const dropped = renewal && renewal.every !== subscription?.every ? ` It won’t change to ${renewal.every}ly either.` : "";
  return `You won’t be charged again.${dropped} You keep ${name} until ${endOf(endsAt)}, and then your account is on Free. Nothing you saved is deleted.`;
}
