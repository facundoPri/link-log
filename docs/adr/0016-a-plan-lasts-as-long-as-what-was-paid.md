# A plan lasts as long as what was paid for

The payment provider (Creem) reports subscriptions with webhooks that can repeat, arrive late or come in any order. An account's plan ends at the end of the last period that `subscription.paid` says was paid. No other event gives time or takes it away: not the subscription's status, not a checkout completed, not the browser coming back from it. The other events only change the plan's name (an upgrade) and whether another subscription can be bought. Periods add up and older news never replaces newer, so every order of the same events ends in the same plan. This is part 2 of FAC-176, on in local and test environments only.

An event finds its account by a random reference that the account's checkouts carry in their metadata and `request_id`, never by a user id. The provider's payment links let a buyer write that metadata, so an id could name someone else's account. Once a subscription has an account it keeps it.

Deleting an account writes down its live subscriptions in the same transaction, in a table without a user, and they are cancelled at the provider at once or by the cron, until it works.

## Considered Options

- **Follow the subscription's status** (`active` gives the plan, `canceled` or `expired` takes it). It is what the provider's examples do. One lost or late event leaves an account paying without a plan, or with a plan for ever, and its pages disagree on which event ends access.
- **Ignore any event older than the last one applied.** A late payment would then be lost. Only the status and the plan's name follow that rule.
- **Ask the provider for the subscription on each event.** It would settle the order, at the cost of a call that can fail inside each webhook, and it needs the provider to be reachable to give what was paid.
- **Cancel before deleting the account.** An outage at the provider would then block a deletion the user has a right to, or, if ignored, go on charging someone with no account.

## Consequences

- A lost webhook ends a plan early instead of leaving it free of charge. The provider tries 5 times in a day, and an event can be sent again by hand.
- Cancelling, a failed payment, a refund and a dispute leave the paid month whole. Refunds and disputes are written in `payment_events` and wait for a policy.
- A payment that nothing ties to an account yet is refused with a 503, so the provider sends it again. One that never finds its account shows as an alert.
- A checkout paid after its account was deleted is cancelled, and an admin gets an alert, because the money was taken and a refund is a person's decision.
- With two subscriptions at once, the one paid for longest names the plan. A checkout is refused while one is live, so it takes two checkouts open at the same time.
