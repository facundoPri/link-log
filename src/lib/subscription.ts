import type { PaidPlanOffer, PayEvery, Payments } from "../types";

const day = new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** "Dec 31, 2027, 9:00 PM", in the user's own time zone. With its year: what is paid for can last one. */
const endOf = (at: string) => day.format(new Date(at));
/** How often it is paid, as a name and inside a sentence. */
export const INTERVAL = { month: { name: "Monthly", as: "monthly" }, year: { name: "Yearly", as: "yearly" } } satisfies Record<PayEvery, { name: string; as: string }>;
const usd = new Intl.NumberFormat("en", { style: "currency", currency: "USD", currencyDisplay: "code", trailingZeroDisplay: "stripIfInteger" });
/** With its currency in letters: "$" is the peso's sign too. */
const money = (cents: number) => usd.format(cents / 100);
/** "Plus, paid yearly". */
const paidAs = (name: string, every: PayEvery) => `${name}, paid ${INTERVAL[every].as}`;

/**
 * The period paid for and the one after it, for the plan `name`. `chosen`: how the user will pay from then on, by hand.
 * `confirmed`: it won't renew by itself. Until then it may. `failed`: the last payment did, so there may be no next one.
 * `price`: of each interval. Without both there are no periods to show, because a change is only offered with what it costs.
 */
export type Periods = { name: string; now: PayEvery; chosen: PayEvery | null; confirmed: boolean; until: string; at: string; failed: boolean; price: Record<PayEvery, number> };
/**
 * What Settings says and offers about a subscription. `confirming`: a payment is on its way, but nothing has reported it.
 * `resume`: what the payment page the account has open is for. `periods`: only where how often it is paid can change.
 * `settling`: the last subscription's time is over, but not yet confirmed as its end, so nothing is on sale. `chosen`: how the
 * user chose to pay for what is on sale now. `stopping`: its payment was given back, and the cancellation Linklog asked for isn't confirmed. `grace`: what comes next and what can be done while the plan lasts because its renewal failed. `refund`: one that leaves the plan as it is.
 */
export type SubscriptionView = { name: string; text: string; choose: boolean; cancel: boolean; confirming: boolean; resume: { offer: PaidPlanOffer; every: PayEvery } | null; periods: Periods | null; settling: boolean; stopping: boolean; chosen: PayEvery | null; grace: string | null; refund: string | null };

const ACTIVE = ["active", "trialing"], FAILED = ["past_due", "unpaid"], ENDING = ["scheduled_cancel", "canceled"];

/** Whether a renewal is still to be paid, or a refund to be checked. That can change with no more news than its payment, or the provider's answer. */
export const isOwed = ({ grace, refund, subscription }: Payments) => !!grace || refund?.kind === "checking" || FAILED.includes(subscription?.status ?? "");

/** Whether what was paid for is over and the plan goes on because its renewal failed. */
const inGrace = ({ endsAt, grace }: Pick<Payments, "endsAt" | "grace">) => !!grace && endsAt === grace.until;

/**
 * An account can be on Free and still have a subscription: its payment is not confirmed yet, or failed. Another can't be
 * bought then (the server refuses it), so it says why and offers to cancel the one there is. A payment page left open
 * is the same: a second one could be paid too, so it offers the first. `paying`: the browser just came back from paying
 * there. The provider's word may be behind, so for a while there is nothing to pay. `cancelling`: this tab asked to cancel.
 * Until that is confirmed the server still speaks of a renewal, which must not be promised.
 */
export function subscriptionView({ plan, endsAt, renewsAt, interval, grace, settling: unconfirmed, refunded, refund, subscription, checkout, plans }: Payments, paying = false, cancelling = false): SubscriptionView {
  const status = subscription?.status ?? "canceled", live = status !== "canceled", chosen = interval?.chosen ?? null;
  /** What the plan costs, after `word`, or nothing where that isn't known. */
  const amount = (word: string, id?: string | null, every?: PayEvery | null) => {
    const cents = every && plans.find((p) => p.id === id)?.price?.[every];
    return cents ? ` ${word} ${money(cents)}` : "";
  };
  const every = subscription?.every, renewing = every ? ` renew${plan === "free" ? "ed" : ""} ${INTERVAL[every].as}${amount("for", subscription.plan, every)}` : "";
  if (plan === "free") {
    const offer = !live && !paying && checkout?.open && plans.find((p) => p.id === checkout.plan);
    const resume = offer ? { offer, every: checkout!.every } : null;
    const stopping = live && !!refunded, back = "Your last payment was refunded, so your account is on Free. Nothing you saved was deleted.";
    const confirming = stopping ? false : live ? ACTIVE.includes(status) : !!checkout && !resume;
    // It was already cancelled, so there is nothing left to cancel: the end only has to be confirmed.
    const settling = !checkout && !stopping && (!!unconfirmed || status === "scheduled_cancel");
    const bought = live ? subscription : checkout, awaited = plans.find((p) => p.id === bought?.plan), last = plans.find((p) => p.id === subscription?.plan)?.name;
    const text = stopping
      ? `${back} Your subscription isn’t confirmed as cancelled yet, so it may still renew.`
      : live && cancelling
      ? "You asked to cancel. If a payment already went through, you keep the time it paid for."
      : resume
        ? `You started a payment${amount("of", resume.offer.id, resume.every)} for ${paidAs(resume.offer.name, resume.every)}, that isn’t confirmed. Continue it, or check again if you already paid. You can choose again once that payment page expires.`
        : refunded && !live && !checkout
          ? `${back} ${settling ? "You can choose a plan again once it’s confirmed that your last subscription is over." : "Your subscription was cancelled. Choose a plan to do more each month."}`
        : settling
          ? `Your plan ended. You can ${chosen && last ? `pay for ${paidAs(last, chosen)},` : "choose one again"} once it’s confirmed that your last subscription is over.`
          : confirming && live && chosen
            ? `Your time ended before the change to ${INTERVAL[chosen].as} was confirmed, so it may have${renewing}. You get your plan as soon as that payment is confirmed.`
            : confirming
              ? `The payment${awaited && bought?.every ? `${amount("of", awaited.id, bought.every)} for ${paidAs(awaited.name, bought.every)},` : " for your subscription"} hasn’t been confirmed yet. You get your plan as soon as it is.`
              : !live
                ? chosen && last
                  ? `Your plan ended and nothing was charged. Pay for ${last} below to go on, ${INTERVAL[chosen].as} as you chose, or choose something else.`
                  : "Choose a plan to do more each month."
                : FAILED.includes(status)
                  ? "The last payment didn’t go through. Cancel the subscription to choose a plan again."
                  : "Your plan ended, but its subscription is still open. Cancel it to choose a plan again.";
    return { name: "Free", text, choose: !live && !checkout && !settling, cancel: live && !settling, confirming, resume, periods: null, settling, stopping, chosen, grace: null, refund: null };
  }
  const offer = plans.find((p) => p.id === plan), name = offer?.name ?? plan, { month, year } = offer?.price ?? {};
  // How it is paid is the subscription's: a plan given by hand has none.
  const paid = endsAt && subscription?.plan === plan && every, title = paid ? paidAs(name, paid) : name;
  if (inGrace({ endsAt, grace })) {
    const text = cancelling
      ? `You asked to cancel. You keep ${name} only until that’s confirmed. If a payment already went through, you keep the time it paid for.`
      : `${FAILED.includes(status) ? "The last payment didn’t go through" : "The payment to renew isn’t confirmed"}, and the time you paid for ended on ${endOf(grace!.from)}. You keep ${name} and its limits until ${endOf(grace!.until)}.`;
    return { name: title, text, choose: false, cancel: live, confirming: false, resume: null, periods: null, settling: false, stopping: false, chosen: null, grace: cancelling ? null : graceText(name), refund: refundText(refund) };
  }
  const confirmed = ENDING.includes(status);
  // Only where the plan ends with that period: a date to pay again on is no use while there is other time left.
  const periods = paid && interval?.at === endsAt && month && year && !(cancelling && !confirmed) ? { name, now: paid, chosen, confirmed, until: endOf(endsAt), at: endsAt, failed: FAILED.includes(status) || !!grace, price: { month, year } } : null;
  const due = subscription?.plan === plan ? amount("for", plan, every) : "";
  const until = endsAt && endOf(endsAt), failed = FAILED.includes(status) ? "The last payment didn’t go through. " : "", keep = `You keep ${name} until ${until}.`;
  const text = !until
    ? `You have ${name} with no end date.`
    : !subscription || (cancelling && !confirmed)
      ? keep
      : confirmed
        ? `Ends on ${until}. It won’t renew.${periods?.chosen ? "" : " You can choose a plan again once that end is confirmed."}`
        : periods?.chosen
          ? `${failed}${keep} You asked to pay ${INTERVAL[periods.chosen].as} from then on, and it isn’t confirmed yet: it may still${renewing}.`
          : grace?.from === endsAt
            ? `${failed}The time you paid for ends on ${until}. If no payment is confirmed by then, you keep ${name} until ${endOf(grace!.until)}.`
          : ACTIVE.includes(status)
            ? renewsAt === undefined ? `Renews on ${until}${due}.` : renewsAt ? `Renews on ${endOf(renewsAt)}${due}. ${keep}` : keep
            : `${failed}${keep}`;
  return { name: title, text, choose: false, cancel: live && status !== "scheduled_cancel", confirming: false, resume: null, periods, settling: false, stopping: false, chosen: null, grace: null, refund: refundText(refund) };
}

/** What the page waits for a signed event, or for the provider, to say. */
export type Waiting = "payment" | "cancel" | "change" | "end";
/** `cancelling`: this tab asked to cancel. Null: nothing was asked for, or it already happened. */
export const waitingFor = (cancelling: boolean, { cancel, confirming, periods, settling, stopping }: SubscriptionView): Waiting | null =>
  (cancelling || stopping) && cancel ? "cancel" : settling ? "end" : confirming ? "payment" : periods?.chosen && !periods.confirmed ? "change" : null;

/** What each period is and costs, until or from when, and what has to be done for the next one. */
export function periodsText({ now, chosen, confirmed, until, failed, price }: Periods) {
  const is = (every: PayEvery) => `${INTERVAL[every].name} for ${money(price[every])}`;
  const next = !chosen
    ? `${is(now)}, ${failed ? "if the payment goes through" : `from ${until}`}.`
    : confirmed
      ? `${is(chosen)}, once you pay for it: nothing is charged by itself. From ${until}, as soon as that end is confirmed, you can come back here and pay for a ${chosen}. If you don’t, your account goes to Free then. Nothing you saved is deleted.`
      : `You asked for ${INTERVAL[chosen].as}, for ${money(price[chosen])}, paid by hand. It isn’t confirmed yet.`;
  return { current: `${is(now)}, until ${until}.`, next };
}

/** What choosing `every` saves or loses in a year, against the other. Null when a year costs no less than 12 months. */
function against(every: PayEvery, { month, year }: Record<PayEvery, number>) {
  const saved = 12 * month - year, monthly = money(12 * month), months = saved / month;
  if (saved <= 0) return null;
  if (every === "month") return `12 monthly payments are ${monthly}, which is ${money(saved)} more than a year.`;
  return `12 monthly payments would be ${monthly}: you save ${money(saved)}${Number.isInteger(months) ? ` (${months} ${months === 1 ? "month" : "months"})` : ""}.`;
}
/** What a plan on offer costs, paid `every` month or year. Null where the server doesn't say. */
export function priceText({ price }: PaidPlanOffer, every: PayEvery) {
  const { month, year } = price ?? {}, cents = price?.[every];
  return cents ? { total: `${money(cents)} a ${every}`, saving: every === "year" && month && year ? against(every, { month, year }) : null } : null;
}

/** What moving to `every` once the period paid ends does, said before it is done. In paragraphs. */
export function changeText(every: PayEvery, { name, now, until, price }: Periods) {
  const compared = against(every, price);
  return [
    `Nothing is charged now. You keep ${name} until ${until}, and it won’t renew ${INTERVAL[now].as} then.`,
    `From that date, as soon as the end is confirmed, you pay by hand: come back here and pay ${money(price[every])} for a ${every}. It then renews every ${every} until you cancel.${compared ? ` ${compared}` : ""}`,
    "If you don’t pay, your account goes to Free on that date. Nothing you saved is deleted, and you can still pay later. Your monthly limits start over when you pay.",
    "Until that date you can change what you’ll pay for, but not take back that your plan ends then.",
  ].join("\n\n");
}

/** A refund that leaves the plan as it is, or may. How it goes on is said beside it, so here only that it is the same. */
function refundText(refund: Payments["refund"]) {
  if (!refund) return null;
  const on = endOf(refund.at), same = "your plan, its limits and whether it renews";
  if (refund.kind === "part") return `Part of a payment for this period was refunded on ${on}. That doesn’t change ${same}.`;
  if (refund.kind === "one") return `One of your payments was refunded in full on ${on}. Another one still keeps your plan, so that doesn’t change ${same}.`;
  if (refund.kind === "unmatched") return `A payment was refunded in full on ${on}. We couldn’t match it to the one that pays for this period, so that doesn’t change ${same}.`;
  return `A payment for this period was refunded in full on ${on}. We’re checking with the payment provider whether another one still covers it. Until we know, nothing changes.`;
}

/** What comes after the days the plan `name` lasts because its renewal failed, and what can be done meanwhile. */
const graceText = (name: string) =>
  `If no payment is confirmed by then, your account goes to Free. Nothing you saved is deleted. You can’t pay it from here. The payment provider may try again: if it goes through, your plan goes on. To pay another way, cancel the subscription, which ends ${name} right away, and choose a plan again once its end is confirmed.`;

const num = (n: number) => n.toLocaleString("en");
export const offerText = ({ links, autotags, lenses, saved, tags }: PaidPlanOffer) =>
  `${num(links)} new links, ${num(autotags)} auto-tags and ${num(lenses)} lens evaluations a month. Keeps up to ${num(saved)} links and ${tags} tags.`;

/** What cancelling does, said before it is done. */
export function cancelText({ plan, endsAt, grace, plans, interval, refunded, refund }: Payments) {
  if (plan === "free" && refunded) return "This asks the payment provider to stop it now. It’s cancelled only once that’s confirmed here. If a payment already went through, you keep the time it paid for.";
  if (plan === "free") return "It stops now and you won’t be charged again. If a payment already went through, you keep the time it paid for.";
  const name = plans.find((p) => p.id === plan)?.name ?? plan;
  if (!endsAt) return `You won’t be charged again. You keep ${name}.`;
  if (inGrace({ endsAt, grace })) return `${name} ends as soon as this is confirmed, because the time you paid for ended on ${endOf(grace!.from)}, and your account goes to Free. Nothing you saved is deleted. If a payment already went through, you keep the time it paid for.`;
  if (refund?.kind === "checking") return `You won’t be charged again. If another payment still covers this period, you keep ${name} until ${endOf(endsAt)}. If not, what it paid for ends as soon as that’s checked. Nothing you saved is deleted.`;
  const dropped = interval?.chosen ? ` It won’t change to ${INTERVAL[interval.chosen].as} either.` : "";
  return `You won’t be charged again.${dropped} You keep ${name} until ${endOf(endsAt)}, and then your account is on Free. Nothing you saved is deleted.`;
}
