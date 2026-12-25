import type { PaidPlanOffer, Payments } from "../types";
import { dayAndTimeOf } from "./link-limit";

/** What Settings says and offers about a subscription. `confirming`: it exists, but no payment has been reported yet. */
export type SubscriptionView = { name: string; text: string; choose: boolean; cancel: boolean; confirming: boolean };

const ACTIVE = ["active", "trialing"], FAILED = ["past_due", "unpaid"], ENDING = ["scheduled_cancel", "canceled"];

/**
 * An account can be on Free and still have a subscription: its payment is not confirmed yet, or failed. Another can't be
 * bought then (the server refuses it), so it says why and offers to cancel the one there is.
 */
export function subscriptionView({ plan, endsAt, subscription, plans }: Payments): SubscriptionView {
  const status = subscription?.status ?? "canceled", live = status !== "canceled";
  if (plan === "free") {
    const confirming = ACTIVE.includes(status);
    const text = !live
      ? "Choose a plan to do more each month."
      : confirming
        ? "Your subscription started, and its payment hasn’t been confirmed yet. Your plan starts as soon as it is."
        : FAILED.includes(status)
          ? "The last payment didn’t go through. Cancel the subscription to choose a plan again."
          : "Your plan ended, but its subscription is still open. Cancel it to choose a plan again.";
    return { name: "Free", text, choose: !live, cancel: live, confirming };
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
  return { name, text, choose: false, cancel: live && status !== "scheduled_cancel", confirming: false };
}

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
