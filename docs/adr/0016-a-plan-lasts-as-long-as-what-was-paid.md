# A plan lasts as long as what was paid for

The payment provider (Creem) reports subscriptions with webhooks that can repeat, arrive late or come in any order. An account's plan ends at the end of the last period that `subscription.paid` says was paid. No other event gives time or takes it away: not the subscription's status, not a checkout completed, not the browser coming back from it. A payment can be for a month or for a year: the time is the one the payment says, and the limits count by the month either way. The other events only change the plan's name (an upgrade) and whether another subscription can be bought. Each event adds the fact it knows: a period paid, the newest status, the newest plan. The plan is worked out from all of them each time, so every order of the same events ends in the same plan. This is part 2 of FAC-176, on in local and test environments only.

An event finds its account by a random reference that the account's checkouts carry in their metadata and `request_id`, never by a user id. The provider's payment links let a buyer write that metadata, so an id could name someone else's account. Once a subscription has an account it keeps it.

An account has one payment page at a time, whatever the plan and the interval, because each page could be paid. Whoever tries again gets the same one until the provider, asked, says that it expired. Neither time passing, nor an error, nor the user saying so proves that nothing was charged. Asking the provider ties a paid checkout's subscription to the account, but gives no plan: that is still only `subscription.paid`.

How often a live plan is paid can change only from the end of the period paid on, and only with the simulator (`CREEM_SIMULATOR`): Creem documents no such change. The provider keeps it and carries it out at the renewal, and Linklog shows what the signed events say, as it does with a cancellation. It also writes down what the user asked for, and says that it isn't confirmed until an event does: the request may have been carried out even if its answer was lost. Choosing it, withdrawing it and dropping it with a cancellation never touch what was paid for.

Nobody is asked to agree to an amount the page can't show: a change of interval is offered only with what it will cost and the date it is charged. The amounts belong to whoever charges them, so the code has none. The simulator's are its configuration (`CREEM_SIMULATOR_PRICES`), chosen by the owner to test with, and without the simulator Linklog shows no price.

Deleting an account writes down its live subscriptions in the same transaction, in a table without a user, and they are cancelled at the provider at once or by the cron, until it works. It also writes down the reference, because a checkout still open can be paid later. Only that record proves an account was deleted: an event that nothing explains never cancels anything.

## Considered Options

- **Follow the subscription's status** (`active` gives the plan, `canceled` or `expired` takes it). It is what the provider's examples do. One lost or late event leaves an account paying without a plan, or with a plan for ever, and its pages disagree on which event ends access.
- **Ignore any event older than the last one applied.** A late payment would then be lost, and a failed payment that arrives first would hide the upgrade before it. The status and the plan's name each keep the date of their own newest news.
- **Merge each payment into one row** (a start and an end). It takes one table less, but the start then depends on the order when a middle month comes last.
- **Work out the end of a year here** (twelve months from the start). It could disagree by a day with what the provider charges around February 29, and would give a year for a payment that says something else.
- **Keep the change of interval in Linklog and tell the provider at the renewal.** It would need no invented call, but the charge and the page could then disagree: a job that runs late or fails charges what the user had changed. It may be the only way with Creem itself, and is decided then.
- **Write the test prices in the product's code**, next to the limits. They would then be in every deploy, one step away from being shown as real ones, and could disagree with what is charged.
- **Cancel, and buy the other interval when the period ends.** It asks the user to choose twice, and leaves a gap without a plan.
- **Ask the provider for the subscription on each event.** It would settle the order, at the cost of a call that can fail inside each webhook, and it needs the provider to be reachable to give what was paid.
- **Open another page after a while without a confirmation, and warn not to pay twice.** It was the first version. A slow webhook and a user in a hurry are enough for two subscriptions.
- **Give the plan when the provider, asked, says that the checkout is completed.** It would survive a lost webhook, but it trusts what its documentation doesn't say about that answer's dates and payment, and makes a second way to get a plan.
- **Cancel before deleting the account.** An outage at the provider would then block a deletion the user has a right to, or, if ignored, go on charging someone with no account.

## Consequences

- A lost webhook ends a plan early instead of leaving it free of charge. The provider tries 5 times in a day, and an event can be sent again by hand.
- Cancelling, a failed payment, a refund and a dispute leave the paid month or year whole. Refunds and disputes are written in `payment_events` and wait for a policy.
- An event that nothing ties to an account yet, a refund included, is refused with a 503, so the provider sends it again. One that still has no account after 10 minutes shows as an alert. That includes every event of a live subscription if these tables are lost or restored to an earlier day.
- A checkout paid after its account was deleted is cancelled, and the operators get an alert, because the money was taken and a refund is a person's decision.
- A checkout is refused while a subscription is live and while there is paid time left, because a new one would charge for those days again. Someone who cancelled at once waits for the paid month or year to end.
- With two subscriptions at once, the one paid for longest names the plan, so days of Pro can turn into Plus. It takes a page that the provider called expired and was paid all the same.
- Someone who left a page open for a month of Plus can pay for it at any time, but can't choose Pro, or a year, until the provider says that the page expired. Its documentation has no way to end a page sooner and doesn't say when it expires.
- While the provider can't say what became of a page, no other opens.
- A plan given by hand with no end is never replaced by a payment. An end date changed by hand in `user_plans` doesn't last: the next event works it out again. To give a subscriber more time, add a period to `payment_periods` too (docs/plans-and-quotas.md).
