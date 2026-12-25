import type { PaidPlanOffer, Payments } from "../types";
import { dayAndTimeOf } from "./link-limit";

/**
 * What Settings says and offers about a subscription. `confirming`: a payment is on its way, but nothing has reported it.
 * `resume`: the plan of the payment page the account has open.
 */
export type SubscriptionView = { name: string; text: string; choose: boolean; cancel: boolean; confirming: boolean; resume: PaidPlanOffer | null };

const ACTIVE = ["active", "trialing"], FAILED = ["past_due", "unpaid"], ENDING = ["scheduled_cancel", "canceled"];

/**
 * An account can be on Free and still have a subscription: its payment is not confirmed yet, or failed. Another can't be
 * bought then (the server refuses it), so it says why and offers to cancel the one there is. A payment page left open
 * is the same: a second one could be paid too, so it offers the first. `paying`: the browser just came back from paying
 * there. The provider's word may be behind, so for a while there is nothing to pay.
 */
export function subscriptionView({ plan, endsAt, subscription, checkout, plans }: Payments, paying = false): SubscriptionView {
  const status = subscription?.status ?? "canceled", live = status !== "canceled";
  if (plan === "free") {
    const resume = (!live && !paying && checkout?.open && plans.find((p) => p.id === checkout.plan)) || null;
    const confirming = live ? ACTIVE.includes(status) : !!checkout && !resume;
    const text = resume
      ? `You started a payment for ${resume.name} that isn’t confirmed. Continue it, or check again if you already paid. You can choose another plan once that payment page expires.`
      : confirming
        ? "The payment for your subscription hasn’t been confirmed yet. You get your plan as soon as it is."
        : !live
          ? "Choose a plan to do more each month."
          : FAILED.includes(status)
            ? "The last payment didn’t go through. Cancel the subscription to choose a plan again."
            : "Your plan ended, but its subscription is still open. Cancel it to choose a plan again.";
    return { name: "Free", text, choose: !live && !checkout, cancel: live, confirming, resume };
  }
  const name = plans.find((p) => p.id === plan)?.name ?? plan;
  const until = endsAt && dayAndTimeOf(endsAt), keep = `You keep ${name} until ${until}.`;
  const text = !until
    ? `You have ${name} with no end date.`
    : !subscription
      ? keep
      : ACTIVE.includes(status)
        ? `Renews on ${until}.`
        : ENDING.includes(status)
          ? `Ends on ${until}. It won’t renew. You can choose a plan again then.`
          : FAILED.includes(status)
            ? `The last payment didn’t go through. ${keep}`
            : keep;
  return { name, text, choose: false, cancel: live && status !== "scheduled_cancel", confirming: false, resume: null };
}

/** What the page waits for a signed event to say. */
export type Waiting = "payment" | "cancel";
/** `cancelling`: this tab asked to cancel. Null: nothing was asked for, or it already happened. */
export const waitingFor = (cancelling: boolean, { cancel, confirming }: SubscriptionView): Waiting | null => (cancelling && cancel ? "cancel" : confirming ? "payment" : null);

const num = (n: number) => n.toLocaleString("en");
export const offerText = ({ links, autotags, lenses, saved, tags }: PaidPlanOffer) =>
  `${num(links)} new links, ${num(autotags)} auto-tags and ${num(lenses)} lens evaluations a month. Keeps up to ${num(saved)} links and ${tags} tags.`;

/** What cancelling does, said before it is done. */
export function cancelText({ plan, endsAt, plans }: Payments) {
  if (plan === "free") return "It stops now and you won’t be charged again. If a payment already went through, you keep the month it paid for.";
  const name = plans.find((p) => p.id === plan)?.name ?? plan;
  if (!endsAt) return `You won’t be charged again. You keep ${name}.`;
  return `You won’t be charged again. You keep ${name} until ${dayAndTimeOf(endsAt)}, and then your account is on Free. Nothing you saved is deleted.`;
}
