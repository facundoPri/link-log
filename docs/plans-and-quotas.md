# Plans and quotas (FAC-176)

Part 1, in this repository and **off by default**: each plan's limits, what an account has used of them, and the refusal when something does not fit. Part 2: payments, only in local tests with a fake of the provider. A deployed Worker has none. This page has the rules, the contract between both parts, what is still undecided, and how to turn it on and back.

No final price is decided, and none appears in the deployed app or on the landing page. The payment simulator has [prices to test with](#test-prices-only-in-the-simulator). FAC-176 stays open until the owner accepts the whole commercial model.

## Limits

The owner's approved basis for validation (2026-12-25). They live in `PLANS`, in `worker/plans.ts`.

| | Free | Plus | Pro |
| --- | --- | --- | --- |
| New links a month | 100 | 1,000 | 2,500 |
| Links in the library | 1,000 | 10,000 | 50,000 |
| Auto-tags a month | 100 | 3,000 | 6,000 |
| Lens evaluations a month | 200 | 4,000 | 8,000 |
| Tags, also the ones an auto-tag evaluates | 10 | 30 | 50 |

The hourly limits (500 links) and the 100 links per request stay as they are, on every plan.

## Rules

- **A unit** is one new link saved, one link auto-tagged, or one lens evaluated on a link or an open tab, however many tags or options it has.
- **Autogroup** uses one lens evaluation per tab it asks about, out of the same ones as lenses, however many groups there are. "Don't group" is an answer and counts. A tab that is pinned, already in a group or can't be read is not asked about and uses nothing. Moving the tabs, or not, changes nothing.
- **Links** count when they are saved, from any way in: the web, an API key, a live Slack message, a Slack import, or Browser. A first import has no room of its own: it uses the month's links like any other save. A duplicate does not count. A link whose extraction fails does, once. Deleting it makes room in the library, not in the month.
- **Auto-tags and lens evaluations** hold their unit from the moment they are asked for, and give it back if they fail or are cancelled. Automatic retries use nothing more. A manual retry counts only if it works. Repeating one that worked counts again.
- **A request that does not fit is refused whole**, before any job starts, and says how many fit. A selection of more than 100 links is refused by its first request, a re-evaluation of open tabs before any tab loses its answer, and an Autogroup of several requests before the first one.
- **The month** is the UTC calendar month on Free, and runs from the day and time a paid plan started. Work counts in the month it was asked for. Nothing carries over.
- **Over a limit** (after a plan ends, or from before the limits existed) nothing is deleted. Reading, searching, editing, extracting again and deleting always work.
- Settings > Usage shows what is used, and so does the message when a limit is reached. Nothing shows in the sidebar, and there is no warning before the limit ([ADR 0010](adr/0010-the-usage-limit-shows-when-it-matters.md)).

[ADR 0013](adr/0013-plan-usage-is-counted-from-jobs.md) explains why usage is counted from jobs.

### What a refusal looks like

`403`, on the private API and on `POST /api/v1/links`. Not `429`: trying again soon does not help, so there is no `Retry-After`.

```json
{
  "error": "Your plan has 2 new links left until January 1 at 00:00 UTC and this needs 3. Nothing was saved.",
  "code": "plan-limit",
  "limit": { "meter": "links", "max": 100, "left": 2, "needed": 3, "resetsAt": "2027-01-01T00:00:00.000Z" }
}
```

`meter` is `links`, `saved`, `autotags`, `lenses` or `tags`. `resetsAt` is `null` for `saved` and `tags`.

Slack has nobody to answer to. A live message that does not fit is dropped, as the hourly limit already does. An import ends with a reason in Settings, and importing again goes on from there. It doesn't bring back a live message dropped since: an import only reads messages older than the last time Slack was connected or, in a channel imported before, than the last one it handled.

### Known limits of this part

- A paste of more than 100 links goes in several requests. The requests that fit are saved, and the message says how many links were not. The hourly limit does the same today. Save tabs in Browser works like a paste.
- A lens turned on in Browser fills the window 20 tabs at a time, with no total to check first. The requests that fit run, and the message says that nothing else was started. The tabs that got no answer in time are tried again when the tabs of the window change, up to 20 marked as failed each time while there is no room.
- An Autogroup goes in several requests when it has more than 100 tabs or their text passes 1.8 MB (about 11 long pages). Its check holds nothing either. If something else takes that room meanwhile, the tabs already asked about keep their suggestions, and the dialog says how many were not asked about and why.
- Cancelling an Autogroup, which closing its dialog also does, gives back the tabs that had not started. One already sent to the provider counts, as with a lens.
- An Autogroup request whose answer is lost is sent again under the same id for about 7 seconds, and counts once. If the server is still out of reach after that, the page can't tell whether it was accepted: it tries once to cancel it, and says that its tabs have no answer. If it was accepted and that didn't arrive either, they count.
- The first request of a long selection checks the whole of it but holds nothing, and neither does the check before a re-evaluation. If something else uses that room meanwhile, a later request is refused, and the message says so too.
- The tags of an account that already has more than its plan allows are kept, but auto-tag refuses to run until there are few enough.
- Deleting the account deletes its usage, so signing up again starts a new Free month.

## Part 2: payments, in local tests only

Built against a fake of Creem, the provider (FAC-49), and never run against Creem itself: no account, key or call of theirs was used to build it, not even of their test API. The one thing here that was seen in Creem's test mode, by the owner, is [what `upgrade` charges](#changing-how-often-a-plan-is-paid-only-in-the-simulator). [ADR 0016](adr/0016-a-plan-lasts-as-long-as-what-was-paid.md) explains the rules.

**Off unless all of this is true**: a local or test environment (`APP_ENV`), and `CREEM_API_KEY` (one that starts with `creem_test_`), `CREEM_WEBHOOK_SECRET`, `CREEM_PRODUCT_PLUS` and `CREEM_PRODUCT_PRO`, the monthly products. Otherwise every payment route answers `404`. A plan is also sold by the year with `CREEM_PRODUCT_PLUS_YEARLY` and `CREEM_PRODUCT_PRO_YEARLY`: without them only the month is on offer, and one alone, or one id used twice, is a mistake that turns everything off. Before taking the yearly ones out, let the open pages of a year expire and cancel those subscriptions: a page left open can't be continued then, holds up any other, and what it sells gives no plan, only an alert. A deployed Worker has no payments whatever its configuration, and the code only knows the address of the test API: opening either is a change of code, on purpose. `PLAN_LIMITS` is separate: payments can give a plan while nothing is limited.

`CREEM_SIMULATOR=1` says that the simulator plays Creem, and only then can a live plan [change how often it is paid](#changing-how-often-a-plan-is-paid-only-in-the-simulator). Without `CREEM_SIMULATOR`, also with a real test key, nothing offers that change and its route answers `404`. With it, every call goes to `creem-simulator.invalid`, a name that can't exist and that only the QA Worker answers for: even with a real test key, nothing reaches Creem. And `CREEM_SIMULATOR_PRICES` has to give the price of every product, or every payment route answers `404`.

| Route | Who | What it does |
| --- | --- | --- |
| `POST /api/payments/checkout` with `{ "plan": "plus", "every": "month" }`. `plan` is `plus` or `pro`; `every` is `month`, also when it isn't sent, or `year` | The signed-in user | `{ url }`, Creem's page: the one the account already has open, or else a new one. `409 already-subscribed` while a subscription is live or there is paid time left, `409 payment-pending` while a payment is on its way, `409 checkout-open` for any other plan or interval while a page is open, `409 not-over` while Creem doesn't confirm that [the last subscription is over](#nothing-is-sold-until-the-last-subscription-is-over). `400` for a year where only the month is on offer. `502` when Creem doesn't say what became of the last page or subscription |
| `POST /api/payments/check` with `{}` | The signed-in user | `{ checked: true }`: Creem was asked what became of the page the account has open, and whether its last subscription is over, and it was written down. It gives no plan |
| `GET /api/payments/subscription` | The signed-in user | `{ plan, endsAt, subscription: { plan, every, status }, checkout: { plan, every, open } }`, `grace: { from, until }` when the renewal failed ([below](#when-a-renewal-fails)), `renewsAt` when a live subscription's next payment isn't due at `endsAt` (`null` when nobody knows), `refunded: true` on Free after [a payment given back](#when-a-payment-is-refunded), `refund: { at, kind }` for one that leaves the plan as it is (`part`, `one` of two, `unmatched` or `checking`), `settling: true` while the last subscription's end isn't confirmed by Creem and nothing is on sale, and, only with the simulator, `interval: { at, chosen }`, when the period paid ends (`null` once it has) and how the user chose to pay from then on (`null` if they didn't): the plan in force, the subscription at Creem, and the payment page the account has. `open: false` means that a payment is on its way |
| `POST /api/payments/cancel` with `{}` | The signed-in user | `{ requested: true }`: Creem was asked to cancel what they are subscribed to, at the end of the month or year paid, or now when none is running. `409 no-subscription` when there is nothing to cancel |
| `POST /api/payments/interval` with `{ "every": "year", "at": "…" }`. `every` is `month` or `year`; `at` is `interval.at` as it was shown | The signed-in user, only with the simulator | `{ requested: true }`: the choice was written down and, unless it was ending already, Creem was asked to cancel at the end of the period paid. `409 interval-refused` when `at` isn't the end of the period under way (it ended or renewed meanwhile), when the subscription is ending with nothing chosen, or for the interval it already renews by. `502` when nothing confirms it, and asking again is safe |
| `POST /api/payments/events` | Creem, signed | What happened to a subscription. The only thing that gives a plan |

**The screen** is Subscription, in Settings > Usage: choose how often to pay and Plus or Pro, wait for the payment to be confirmed, see the plan, how it is paid and until when, choose how to pay once that ends, and cancel. `GET /api/usage/summary` carries `payments` (with `every`, the intervals on offer, and, only with the simulator, the `price` of each plan) and `GET /api/settings` carries `payments: true` only while payments are on. Without them the page shows nothing about payments, the search of Settings doesn't find them, and no payment route is asked for.

- **A year changes only how long the payment lasts.** The limits are the plan's own and count by the month: they start over each month on the day `started_at` fixes, all year long, and a renewal starts nothing over. A payment gives exactly the time Creem says it was for: Linklog works out no date of its own. The interval kept with a subscription (`every`) is only shown.
- **Only Creem's signed event changes what it says.** After paying or cancelling, the page asks the server every 3 seconds for a minute, then says that it isn't confirmed yet and asks every 30. Nothing in the address the browser comes back to is believed: a `checkout_id` in it only makes that tab wait, for a minute at most, and have Creem asked every 10 seconds, instead of offering to go on with a payment that Creem may be slow to know of. Everything Creem adds to the address is taken off at once. For a cancellation, the tab remembers that this account asked for it, and all that does is make the page wait.
- **One payment page per account**, for one plan and one interval, kept in `payment_checkouts`, because each one could be paid. Whoever tries again (after a minute, a reload, from another tab or twice at once) gets the same page while Creem says `pending`, and none while it says `processing` or `completed`. A new one opens only once Creem says `expired`, or once what the last one sold is known to be paid and is over. Time, silence, an error or the user's word are never taken as proof that nothing was charged. A declined card leaves the same page to pay on.
- **The page asks Creem** (`POST /api/payments/check`) when it shows a page left open, and with "Check again". A completed checkout ties its subscription to the account at once, as `checkout.completed` does. The plan still waits for the signed `subscription.paid`.
- **Free with a live subscription** is its own state: the payment is not confirmed yet, or it failed and what was paid for ended. Another checkout would be a 409, so the page says why and offers to cancel, unless it was cancelled already: then it only waits for its end to be confirmed, however long that takes, and says so without a date. With several subscriptions it shows one that may still charge.
- **What is assumed only for the simulator**, and the owner decides before charging ([Undecided](#undecided)): people cancel in Linklog; someone who cancelled chooses a plan again once the paid month or year ends, which can be a year away; cancelling a year stops the next one, keeps the plan until what was paid for ends and gives nothing back; someone with a plan can move it from the month to the year, or back, only by paying again once the period paid ends; and the month is chosen until the user says otherwise.

Quotas read one row per account, and with it whether [its renewal failed](#when-a-renewal-fails) (`PLAN_ROW` in `worker/plans.ts`), which the row doesn't say. For one account that query also tells an operator: it is in those hours when `ends_at` is past and `grace_ends_at` isn't:

| `user_plans` | What it means |
| --- | --- |
| no row | Free |
| `plan` | `plus` or `pro` |
| `started_at` (Unix ms) | Start of the last stretch paid without a gap. It fixes the day the monthly limits start over, whatever the payment covers, unless `months_from` says another |
| `months_from` (Unix ms, or NULL) | The day the monthly limits start over. It is `started_at`, or an earlier one when the same subscription renewed up to 72 hours late: that is no way to start the month over. It never goes back, so a payment told after a later one keeps what was used since in the month. NULL, as in a row written by hand: `started_at` |
| `ends_at` (Unix ms, or NULL) | The end of what was paid. From then on the account is Free, with no job or cron needed, or 72 hours later if its renewal failed. NULL is only for a plan given by hand with no end, which no payment replaces. Any other date set by hand is worked out again at the next event. To give a subscriber more time, add a period to `payment_periods` with `granted` = 1 (Creem knows nothing of it), that starts no later than the current end, and set `ends_at` to its end: both, because a cancelled subscription may never send another event. Someone who goes on paying uses that time up with their own renewals: each one inside it is the alert `no_new_time`, and until the next of them arrives the page says that it renews when the added time ends |

`worker/payments.ts` is its only writer:

| Event | `user_plans` |
| --- | --- |
| `subscription.paid`, first or renewal | The period paid is kept. `started_at` and `ends_at` = the last stretch of paid periods without a gap |
| Any subscription event with another plan's or interval's product, while `active` or `scheduled_cancel` | `plan`: an upgrade or downgrade. A change of interval changes only what the page says; the time already paid stays |
| `checkout.completed` | nothing: it ties the subscription to its account |
| `subscription.scheduled_cancel`, `canceled`, `past_due`, `unpaid`, `expired`, `paused`, `trialing`, `active` | no time given or taken: the plan ends at `ends_at`. The date of a `past_due` or an `unpaid` is also kept (`payment_failures`), and [the plan then lasts a little more](#when-a-renewal-fails) |
| `refund.created` of a whole payment | [That time stops counting](#when-a-payment-is-refunded) as soon as Creem's list of payments shows that no other one is left: Free if nothing else is paid, and the renewal is stopped |
| `refund.created` of a part, or of one of two payments for the same time | [nothing](#when-the-plan-stays). Settings > Usage shows it |
| `dispute.created` | nothing until it is [decided](#undecided). The event is kept in `payment_events` |

Each event is applied once, in one transaction with its id. One that nothing ties to an account yet answers `503`, so that Creem sends it again, and becomes an alert after 10 minutes. No card, address, email or amount is stored. Creem gets a random reference of the account, not its id or email.

### When a renewal fails

The owner chose this on 2026-12-30, and it has only run with the simulator. The plan and its limits last **72 hours from the end of the last period paid**, for Plus and Pro, by the month and by the year.

All of this has to be true:

1. A period was paid. The failed first payment of a sign-up gives nothing.
2. A signed event said that a charge failed (`past_due` or `unpaid`), with a date no older than a day before that period ended. An older one was for something else, an upgrade for example. The event has to name the plan and interval in force: another one is a change that failed. Nothing else in it says what the charge was for.
3. The subscription goes on: its newest status is `past_due`, `unpaid` or `active`. Not once it is `scheduled_cancel`, `canceled` or `paused`.
4. The user didn't choose to pay by hand for the other interval.

What follows:

- **Nothing moves the last day.** It isn't written down: it is worked out from the end of what was paid each time the plan is read. Another try, an event repeated or a late one gives the same day, and news that arrives after it gives nothing.
- **A payment confirmed gives exactly the period it says.** If it starts within the 72 hours, the month of the limits goes on, so failing to pay never starts it over. If it starts later, so does the month.
- **With no payment the account goes to Free on its own**, with no job or event. Links, tags and everything else saved stay, and Free's limits apply to what is new.
- **With two subscriptions**, which takes Creem being wrong about a page, only the one the plan comes from, paid for longest, can lengthen it.
- **Nothing else is sold**, during those hours or after them, while the subscription can still charge: `409 already-subscribed`. To pay another way they cancel it, and choose again [once its end is confirmed](#nothing-is-sold-until-the-last-subscription-is-over).
- **Cancelling during them** asks Creem to cancel now, and the plan ends when the signed event arrives. The dialog says so. Cancelling before the period ends keeps the plan until that end, with nothing after it.
- **The month of the limits goes on from the same day.** When a period paid ends, a month of the limits usually ends with it, so the 72 hours start with a full one.

Settings > Usage says that the last payment didn't go through, when the time paid for ended, until when the plan is kept, what happens then, and what can be done. It looks for news every 30 seconds. It never says that something was charged or that the subscription was cancelled, and doesn't promise another try. Before the period ends it gives both dates.

What is assumed until it is tried with Creem:

- That a failed renewal is told as `past_due` or `unpaid`, soon after the period ends. Until it is told, the account is on Free. If Creem sends only `subscription.expired`, still `active`, there are no 72 hours, because that event alone doesn't tell a failure from an end that was asked for. Such an event no longer changes the status known before it.
- That `updated_at` moves with the failure (item 6 [below](#what-it-doesnt-say-to-check-in-creems-test-mode)). If it stayed at an earlier date, or didn't come, there would be none: the event's own date isn't used, because an old failure sent again by hand would look like a new one. One without a date says nothing of how the subscription is.
- How often and for how long Creem tries again. Nothing depends on it: a payment after the 72 hours brings the plan back.

### When a payment is refunded

The owner chose this on 2026-12-31, and it has only run with the simulator. When a signed `refund.created` says that **all** of the payment for the month or year in course was given back, the account goes from Plus or Pro to Free, keeps everything it saved, and its next renewal is stopped. Creem is first asked for every payment of that subscription, right after the event: another one may still keep the plan. Linklog has no way to ask for a refund or to make one.

- **Which payment it was.** Each one is kept by Creem's id with the period it paid for (`payment_charges`), and never its amount. The refund has to be confirmed (`succeeded`), whole (`refunded`, for no less than what was paid, in one time or several) and of a payment of that same subscription. One of a payment not known yet waits for it. A payment that came without an id can't be told from another of the same period, so giving one of them back changes nothing, and the page says that it couldn't be matched. Anything else that isn't clearly a part of a payment changes nothing and is the alert `payments/refund`: `unclear`, or `unknown_payment`.
- **The period stays written down, as `returned`.** It gives no time, but Creem did charge for it, and still counts it when it is asked whether the subscription is over. So nothing sent again brings the plan back, in any order.
- **No 72 hours.** Not after that period, and those of a renewal that had failed end.
- **A later period isn't touched.** A payment given back when another one of the same subscription reaches as far or further, whenever it began, changes nothing, and nothing is cancelled. A renewal charged while the refund was on its way gives the time it paid for, and drops a cancellation still to be made. The month of the limits never goes back.
- **What else gives time stays**: a period added by hand, a plan with no end, another subscription, or another payment for the same time, such as an upgrade in the same month.
- **The renewal is stopped at Creem, not only on the page.** Linklog asks it to cancel now (`mode: "immediate"`), also if it was to end later: that can be taken back in Creem's portal. It asks right after the event and the cron tries again until Creem does it (`payment_cancellations`, as for a deleted account), with an alert each time the cron fails: a first try that fails is only in the logs. Each try [looks at the payments](#what-has-to-be-known-first) again first. A subscription that Creem says it doesn't know stays to be cancelled. The same goes for a refund that comes once the period is over.
- **It is said to be cancelled only once the signed event says so.** Until then Settings > Usage says that it may still renew, waits, and lets the user ask for it too. Nothing else is sold.
- **Paying again** follows the [same rule as always](#nothing-is-sold-until-the-last-subscription-is-over). What was given back is no paid time, so the account can choose a plan once the subscription is `canceled` and Creem confirms its end, if no other time is paid and no page is open. That is proposed, for the owner to review. The new payment starts another month of limits, like any other.

What is assumed until it is tried with Creem: that `transaction` in the refund has the `id` of the payment's `last_transaction`, or else its `period_start` and `period_end`; that a whole refund says `refunded` with both amounts; that `last_transaction_id` of a subscription is its last payment collected, and not one that failed (a cancelled one with a payment not known here can't be replaced yet); that one not confirmed yet is told again when it is; and that a payment sent again says the same period.

#### When the plan stays

The owner chose this on 2026-12-31 too. In both cases the plan, its end, whether and when it renews, what was used this month and everything saved stay as they were. It doesn't bring back a cancellation, give more of the limits or more time, nor let anything else be bought.

- **A part of a payment**: USD 10 of the 50 of a year, for example. Once the parts make the whole, it is a payment given back. One of a payment that nobody told of is the same alert as [below](#what-has-to-be-known-first) after 10 minutes, and if Creem names it as the last one, nothing else is sold once it is all over until its event comes.
- **The whole of one of two payments for the same time**, while the other is valid. Two payments are two ids (`last_transaction`): the same one told again, by the same event or by another, is one.

Settings > Usage says which of the two it was and when, while that time runs, and never how much: no amount is stored. That holds in any order, also when the refund is told before the payment it is of, or before the other one.

#### What has to be known first

A payment given back whole looks the same alone or with another one that nobody told of yet. So before any time is taken away, or the subscription is cancelled, and on each retry, Linklog asks Creem how the subscription is and then for **every** payment of its customer (`GET /v1/transactions/search`, page by page), and looks at those of that subscription:

- **One paid, or given back only in part, that reaches as far or further** keeps everything as it is. So does one under a dispute, because nothing is decided about those. If no event told of it, it is written down by its id and period (`found_at`), and after 10 minutes without its event it is the alert `payments/event`, `untold_payment`. It gives no time by itself: that is still only its `subscription.paid`. If it shows up once the plan was taken away, the plan comes back until the same end as before, and no later.
- **None** is what makes the rule above apply.
- **Anything else proves nothing**: an error, a page or a payment missing, pages that don't add up, a payment twice, a list that changes between two of them, one that lacks the refund, the last payment or the period in course, and a payment of this subscription still in process, with money left in it and no period in milliseconds, in a state that Creem doesn't document, or that doesn't say which subscription it is of. The plan then stays, the page says that it is being checked, and the cron tries again, with an alert each time it can't tell either.

Creem is asked for this list only with the simulator: nobody has approved it with Creem itself. Without the simulator a payment given back whole stays as being checked.

### Test prices, only in the simulator

The owner chose them on 2026-12-26 to try the screens with. **They are not final prices**, and nobody has approved charging them.

| | A month | A year | 12 monthly payments | A year saves |
| --- | --- | --- | --- | --- |
| Plus | USD 5 | USD 50 | USD 60 | USD 10, 2 months |
| Pro | USD 10 | USD 100 | USD 120 | USD 20, 2 months |

- **They are written once**, in `FAKE_PRODUCTS` (`qa/video/fake-creem.ts`), in cents. The simulator charges them and puts them in its events, and Linklog gets them as configuration: `CREEM_SIMULATOR_PRICES`, JSON of cents by product id. `qa/video/wrangler.qa.jsonc` has to repeat them, and a test compares both. The saving is worked out from them.
- **No deployed Worker has any.** The product's code has no amount in it, in words or in cents (`tests/bundle.test.ts` looks for them), a deployed Worker has no payments, and without `CREEM_SIMULATOR=1` the configured prices are ignored: with a real test key the page says, as before, that the price is seen before paying.
- **What the screen says with them**: what each plan costs for the interval chosen and what a year saves; the amount of a payment left open or on its way; how much the next payment is and when, except once cancelled, when there is none; and, before confirming a change of interval, that nothing is charged now, until when the plan is kept, how much there is to pay by hand from then on, how that compares, and that the account goes to Free otherwise. A change whose price isn't known isn't offered.
- **A cancellation asked for and not confirmed** promises no renewal, amount or change in the tab that asked for it. Any other tab still does until the event arrives, because that request isn't stored. A change of interval is: every tab says that it isn't confirmed.
- **What they leave out**: taxes, other currencies, discounts, and a price that changes while someone is subscribed. The page shows the price configured now, not the amount in each payment's event, which is still not stored.

### Changing how often a plan is paid, only in the simulator

The owner chose this on 2026-12-26: Linklog keeps the choice, and asks for the payment when what was paid for ends. It is on only with the simulator. It replaces the first version, in which the simulator charged the other interval by itself at the renewal: Creem has nothing like it. **Creem's `upgrade` is never called.** Its page says that the change "takes effect immediately", and in Creem's test mode (2026-12-26, with `proration-none`) it charged the whole new price at once, with almost all of the period paid still left.

1. **Choosing it charges nothing.** Someone on a month chooses the year, or the other way round. Linklog writes the choice down, and asks Creem only to cancel at the end of the period (`mode: "scheduled"`, `onExecute: "cancel"`). The plan, its end and the month of its limits stay as they are.
2. **Before confirming, the dialog says** until when the plan is kept, that the other interval is paid by hand from that date, how much it is, that the account goes to Free if it isn't paid, and that the end can't be taken back from Linklog.
3. **Until the signed `subscription.scheduled_cancel` arrives, every tab says that it isn't confirmed**, and that the plan may still renew as it was. That includes a request that failed or whose answer was lost. It can be asked for again, or the subscription cancelled.
4. **Once confirmed**, the other interval can still be chosen instead, until the period ends. That only changes what will be on offer: the first interval is then paid by hand too.
5. **When the period ends the account is on Free**, for as long as nothing is paid. The plans come back with the interval chosen already set, once [nothing can still be charged for the last subscription](#nothing-is-sold-until-the-last-subscription-is-over). Paying opens a new subscription, whose period and limits start that day.

What can cross on the way:

- **It renews while the request is on its way.** The period charged is kept whole, the cancellation applies to its end, and the choice waits for it.
- **The cancellation is taken back at Creem** (its portal can do it). The subscription is active again, so the choice is void for good, it renews as it was, and no page opens. If nobody heard of it, its renewal's payment says so.
- **A tab from before a renewal** sends the end it showed, so it can't change the next period. It is told why, and shown what there is.
- **Cancelling drops the choice**: the plan ends, and nothing is said about what comes next.
- **Events in any order, or twice, end the same**, because the choice is the user's, with its date, and the status is the newest that Creem signed.

### Nothing is sold until the last subscription is over

A new payment page opens only when all of this is true, for any plan and however the last subscription ended:

1. No paid time is left.
2. A signed event has said that it is `canceled`: `subscription.canceled`, or any other that says so. It can come many hours after the end, also as `subscription.expired` with that status.
3. Creem, asked for that subscription (`GET /v1/subscriptions`), says that it is `canceled`, and that its last period ends exactly when the last one charged for here does. One cancelled just as it renewed may have been charged for another period whose event is still on its way: Creem then gives a later end, and nothing is on sale until that payment arrives and gives its time. The same goes for a last payment (`last_transaction_id`) that isn't known here, such as a second one for the same period. One that never paid only has to be `canceled`.

While Creem says anything else, or doesn't answer, no page opens, and the page says that it is waiting. It asks when it shows, every 10 seconds for a minute once the signed end arrives, and with "Check again", which gives it another minute. The same goes with a payment page left open, when the last subscription turns out to have charged for more. If that doesn't confirm it either, it says where to ask for help: Send feedback, where the server takes it. What Creem answers never gives or takes a plan, or changes a status: it only lets the next page open. A confirmed end is kept (`confirmed_end`), so it isn't asked again, unless a later payment moves it.

### What Creem's documentation says

Read on the pages themselves on 2026-12-25, unless it says otherwise.

| Fact | Page |
| --- | --- |
| The `creem-signature` header is the hex HMAC-SHA256 of the raw body, with the webhook's secret | [Webhooks](https://docs.creem.io/code/webhooks) |
| 5 attempts in all (30 s, 5 min, 30 min and 6 h after), 15 s to answer, any 2xx is delivered. An event can come more than once, with the same `id`. One sent again by hand has a new `id` and `created_at` | [Webhooks](https://docs.creem.io/code/webhooks) |
| `subscription.paid` is the one to give access with, `subscription.active` only for keeping in step | [Webhooks](https://docs.creem.io/code/webhooks) |
| `POST /v1/checkouts` with the `x-api-key` header, `product_id`, `request_id`, `success_url` and `metadata`; it answers `checkout_url` | [Create checkout](https://docs.creem.io/api-reference/endpoint/create-checkout) |
| `GET /v1/checkouts?checkout_id=…` answers the checkout: `status` (`pending`, `processing`, `completed` or `expired`) always, and, without a promise, `checkout_url`, `request_id`, `metadata` and its one `subscription`. Linklog keeps the address itself | [Retrieve checkout](https://docs.creem.io/api-reference/endpoint/get-checkout) |
| `GET /v1/subscriptions?subscription_id=…` answers the subscription: its `status` and `current_period_end_date`, among others. Read on 2026-12-26 | [Retrieve subscription](https://docs.creem.io/api-reference/endpoint/get-subscription) |
| `GET /v1/transactions/search?customer_id=…&page_number=…` lists the payments, 10 a page unless asked otherwise, with `pagination` (`total_records`, `total_pages`, `current_page`, `next_page`, null on the last). Each has its `id`, `type` (`invoice` for a subscription) and `status` (`pending`, `paid`, `refunded`, `partialRefund`, `chargedBack`, `uncollectible`, `declined`, `canceled` or `void`) always, and, without a promise, its `subscription`, `period_start`, `period_end` and `refunded_amount`. There is no filter by subscription. Read on 2026-12-31 | [List all transactions](https://docs.creem.io/api-reference/endpoint/get-transactions) |
| A subscription's `last_transaction_id` is "the ID of the last paid transaction", so one before it isn't named there. `customer` is always there. Read on 2026-12-31 | [Retrieve subscription](https://docs.creem.io/api-reference/endpoint/get-subscription) |
| `refund.created` is sent once the refund is `succeeded`. How much was given back is compared with `transaction.amount_paid`. Read on 2026-12-31 | [Webhooks](https://docs.creem.io/code/webhooks) |
| `POST /v1/subscriptions/{id}/cancel` with `mode`: `immediate` or `scheduled`, and with `scheduled` also `onExecute`: `cancel` or `pause`. No default is given, so Linklog always sends `cancel` | [Cancel subscription](https://docs.creem.io/api-reference/endpoint/cancel-subscription) |
| The test API is `https://test-api.creem.io`, with keys of its own | [Test mode](https://docs.creem.io/getting-started/test-mode) |
| A test key looks like `creem_test_…`, and the browser comes back with `checkout_id`, `order_id`, `customer_id` and `product_id` | [Quickstart](https://docs.creem.io/getting-started/quickstart) |
| A product's `billing_period` can be `every-month` or `every-year`, among others | [Create product](https://docs.creem.io/api-reference/endpoint/create-product) |
| `POST /v1/subscriptions/{id}/upgrade` changes the product, with `update_behavior`: `proration-charge-immediately` (the default), `proration-charge` or `proration-none`. Whichever it is, "the plan change takes effect immediately". Read on 2026-12-26 | [Upgrade subscription](https://docs.creem.io/api-reference/endpoint/upgrade-subscription), [Managing subscriptions](https://docs.creem.io/features/subscriptions/managing) |
| A payment link takes `metadata[key]` from its address, so a buyer can write it | [Checkout links](https://docs.creem.io/features/checkout/checkout-link) |

### What it doesn't say, to check in Creem's test mode

What happens here meanwhile is said in each. Items 3, 6, 9 and 10 can give or take the wrong plan, 11 to 13 can charge twice, and 16 can stop someone from buying, so check them first.

1. **Whether the checkout's metadata reaches the subscription's events.** The samples show it, no page says it. Without it, whatever arrives before `checkout.completed` waits for Creem's next attempt, up to 6 hours.
2. **The order of delivery.** Nothing depends on it.
3. **Which events an upgrade or a downgrade sends, and when.** An `active` event with the other product changes the plan at once, paid or not. If Creem announces a downgrade before it is in force, days of Pro are lost. If it announces an upgrade before it charges for it, days of Pro are free. Whether a customer can change plans without Linklog is not said either.
4. **Whether a refund cancels the subscription.** No text says it does, though the sample shows one that is cancelled. Linklog [asks for it](#when-a-payment-is-refunded) in any case, and takes an error as done only if Creem then says that it is `canceled`. The sample of a partial refund is missing.
5. **What cancelling answers when it was cancelled before**, and which events a scheduled cancellation sends, and when. After an account is deleted, an error is tried again every 5 minutes, with an alert, until Creem does it or answers that the subscription is `canceled`. An event that says so doesn't settle it, before the deletion or after: it can be older than a charge. One whose end Creem had already confirmed, with the last period charged, isn't asked for again unless it charges after that. Someone who moves between intervals waits for that event to be able to pay again, so how long after the end it comes is time on Free.
6. **Whether `updated_at` moves with every change of status.** It decides which news is newer. News without a valid one never replaces news that has it, because an old event sent again by hand has a new date of its own. Four things are told apart all the same, in whichever order they come: that it is `canceled` is always the end; a payment is as new as the start of the period it paid for, and newer than the failure of that same renewal (same plan and interval), unless that period was already paid: it is then the same one again; the first cancellation told of the period in course counts from the day it was sent, so there are no 72 hours after it; and a failure without a date says nothing. Where nothing has one, the event's own date decides. If the date doesn't move, two different news tie: the choice is then always the same, but may be the wrong one.
7. **Whether the address the browser comes back to carries its signature in test mode.** [Checkout API](https://docs.creem.io/features/checkout/checkout-api) says how to check it. Linklog doesn't: nothing is given for that address.
8. **Whether the real names match the samples.** The samples say `"mode": "local"` and the API reference `test`, `prod` or `sandbox`: only `prod` is refused.
9. **Whether each period starts exactly where the last one ended.** After a gap of more than 72 hours the monthly limits start over. A renewal paid early that left a gap would leave the account on Free from that moment until the new period starts.
10. **The dates of the payment.** The period comes from `last_transaction.period_start` and `period_end`, in milliseconds in the samples. In any other form the subscription's own dates are used. A payment that adds no new time is an alert, never silent.
11. **Whether a checkout can be paid only once.** Its statuses and its single subscription suggest it, no page says it. Linklog counts on it when it gives the same page again.
12. **What `expired` promises.** Linklog takes it as "never paid, and it can't be any more", and opens another page. If a payment still in progress can end after it, two could be charged.
13. **Whether a declined card or an abandoned page stays `pending`**, and what `processing` covers. A page that said `pending` with a payment in progress would be offered again: that is only safe if item 11 holds.
14. **When a checkout expires**, if it does, and how to end one sooner: the API lists no call for it. Until then the account can only pay for the plan and interval it first chose. Abandoned cart recovery (off by default) emails links to pages left behind: leave it off, or check what it opens.
15. **Whether `request_id` stops a second checkout.** Nothing says so, so Linklog doesn't count on it.
16. **Whether every `completed` checkout is followed by `subscription.paid` for what was sold.** Linklog takes it as paid and sells nothing else until that event comes. A free trial wouldn't send it, and a product whose `billing_period` isn't the one it is configured as gives no plan, so each must match and have no trial. One that stays that way is an alert ([how to release it](#an-account-that-cant-buy)).
17. **When a year bought on February 29 ends**, and when the next ones do. The simulator says February 28 and goes on from there. Whatever Creem says is what the account gets.
18. **What Creem does when a subscription changes interval** (from its API, its portal or its dashboard): whether it can at all, whether it charges at once, gives back what was left, and which dates the payment carries. Its pages describe no change that waits for the end of the period, nor a way to see or withdraw one, nor an event for it. Here each period paid is kept whole, so one that overlaps another adds only what goes past it, and one inside another adds nothing: it is the alert `no_new_time`, whichever comes first. (One covered by several periods together is not noticed: it takes two subscriptions.) The newest product names the plan for all the time left, so a month of Pro bought inside a year of Plus would make the rest of that year Pro, and the other way round. Linklog asks Creem for no such change, and moves between intervals only [by paying again](#changing-how-often-a-plan-is-paid-only-in-the-simulator), where none of this happens: keep it off in Creem's portal.
19. **What Creem answers about a subscription that is over**: whether its last period keeps the exact end that its last payment had, also after a payment that failed or a cancellation at once. If it changes, nothing can be bought until someone looks ([how](#an-account-that-cant-buy)). And whether a payment made at the last moment already shows there when `subscription.canceled` arrives.
20. **How soon the list of payments shows a payment or a refund** that an event already told, in which order it comes, and whether a payment of a subscription ever lacks its `subscription` or its period. Until it shows them nothing is taken away, so if it never did, someone given their money back would keep the plan and its renewal, with an alert.

### Trying it

`bun .agents/skills/verify-linklog/scripts/verify.ts up --var PLAN_LIMITS=1`, then `run .agents/skills/verify-linklog/journeys/subscription.ts` for the screen, `subscription-yearly.ts` for paying by the year, `subscription-interval.ts` for moving between both, `subscription-grace.ts` for a renewal that fails, `subscription-lost-payment.ts` for news that comes late or without a date, `subscription-refund.ts` for a payment given back, `subscription-partial-refund.ts` for a part of one or one of two, or `payments.ts` for the events and the deletion of an account, all on this machine. The fake is `qa/video/fake-creem.ts`, and `qa/video/creem-events.ts` signs the events.

By hand, on the same instance: Settings > Usage > Choose Plus opens a simulated payment page, which can pay, pay with a late confirmation, leave the payment processing, decline the card, or sell a month or a year that ends in a minute. `/api/__qa/creem` then lists the pages open, to expire them, and what was sold, with what it was charged and what it is charged next, to renew it once its period ends, fail its payment, charge it twice, give the last one back (whole, or some cents of it), take its cancellation back or end it, can make every cancellation or the list of payments fail, and sends the events held back, in order or the last one first. It is `qa/video/creem-simulator.ts`, part of the QA Worker, which is never deployed: `tests/bundle.test.ts` checks the bundle.

### Known limits of this part

- A cancellation without a date counts only the first time one is told in a period. If the user takes it back and cancels again in the same period, and that second one has no date either, it isn't shown until the subscription ends; nothing else can be bought meanwhile. If the first one is lost, and it is sent again by hand after it was taken back, the page says it ends until the next renewal is paid.
- A renewal charged before its period starts, sent again without a date before it was ever told, counts from that start: a cancellation asked between both isn't shown until other news comes.
- Taking back a cancellation, told without a date, doesn't drop the interval chosen to pay by hand: it can be an old event sent again. There are no 72 hours for that choice, so none until the next payment or news with a date says it goes on.
- News without a date that a Worker from before this rule already applied keeps the date it was given then. No deployed Worker has payments, so only a local simulator can have it: start a fresh instance.
- If Creem took the cancellation that a refund asked for and its signed event is lost, the page goes on saying that it may still renew, and nothing can be bought, until that event is sent again.
- With time given by hand, or another subscription, the account stays on its plan after a refund, and the page doesn't say that the renewal of what was refunded is still to be stopped. The cron and its alert do go on.
- When Creem was wrong and there are two subscriptions at once, giving back the older one moves the month of the limits to the start of the other.
- A cancellation the user asks for themselves is sent at once, without asking first whether Creem has just renewed. Time already paid is kept.
- If Creem took two payments for the same time in two subscriptions, each is its own: the one given back is cancelled, and the other keeps what it paid for once its event is told. The page doesn't tell of that refund.
- A refund of a payment for a period already over isn't shown, and changes nothing.
- The list is only read when nothing known here is left paid. If the refund of one of two payments is never told and then the other is given back, the first still counts as paid: the plan stays until that refund is sent again from Creem. Any refund whose event is lost is the same.
- While a refund is being checked, the subscription can renew. That payment is then one more that keeps the plan.
- A payment that Creem takes after its list was read, and before the subscription is cancelled, gives its time once it is told, but the subscription no longer renews.
- A renewal that Creem charges in the moment between answering how the subscription is and cancelling it is cancelled too. The month or year it paid for is kept, and it isn't renewed.
- The month of the limits of a new purchase counts from the date of its payment. If that is the first instant of a UTC month, what was used on Free that month counts in it too, as with any purchase.
- A refund that a Worker from before this applied, during a deployment, isn't applied, or shown, by the new one. No deployed Worker has payments.
- A Usage page already open when the refund arrives still shows the old plan until it is looked at again. The server applies Free at once.
- The store in Creem has to sell only Linklog's plans: a refund of anything else can't be told apart, and becomes an alert.
- Nobody can change plans or take back a cancellation from Linklog. How often a plan is paid can change only in the simulator. Creem's customer portal can change a plan and take back a cancellation, and two of its pages give different addresses for the call that opens it.
- A change of interval whose event is lost stays unconfirmed until another event comes: asking again brings one. If the period ends first, nothing can be bought until Creem says what it did.
- When a request to change the interval fails, and another event says after it that the subscription is active, the choice is void, although the cancellation may still come. The plan then just ends, and they choose again when it does. If that event comes while Creem is still answering the request, the page may say that the change isn't confirmed instead: asking again settles it.
- Someone who chose the other interval can't take back from Linklog that the plan ends: Creem's `resume` is documented and nobody has tried it. They pay for either interval by hand.
- Nobody is told by email that the time is over, or that a renewal failed: they see it when they come back. If the payment still fails after 72 hours, someone who didn't open Linklog in them finds the account on Free.
- Nobody can pay a failed renewal, or change the card, from Linklog.
- A plan given by hand, or any time beyond the subscription's own period, hides the change of interval. It can still be cancelled.
- With two subscriptions, which takes Creem being wrong about a page, a change reaches only the one the page shows. Cancelling reaches both.
- A cancellation, or a change of interval, asked for again before its event arrives asks Creem to cancel again (item 5 above). If Creem answers that with an error, the page says that it wasn't done, until the event arrives.
- A subscription Creem says it doesn't know can't be cancelled from the page, and no event will end it: someone has to look at it.
- A user whose last event, the one that says `canceled`, was lost can't buy again until Creem sends it again, and can't bring it by cancelling once more. The page sends them to Send feedback; a server that takes none (without `FEEDBACK_INBOX`) shows nowhere to ask. Nor can one whose last subscription Creem doesn't know, or gives another end for.
- Someone who cancelled at once can't buy again until the month or year they paid ends, unless that payment was given back.
- Someone who left a page open for one plan and interval can't choose any other until Creem says that the page expired, and nobody can say when that is (item 14). They can pay for the first one at any time.
- If Creem goes on failing when asked about a page, or no longer knows it, nothing can be bought until it answers: another page could be a second charge. A page known to be paid that stays unconfirmed for 10 minutes is an alert. If every event is lost and the user never opens Settings > Usage again, nobody knows that it was paid. See [below](#an-account-that-cant-buy).
- Two subscriptions can still exist if Creem is wrong about a page (items 11 to 13). The account gets the plan paid for longest, cancelling cancels both, and the second payment has to be refunded by hand.

### An account that can't buy

Three things lead here. The page goes on saying that the end of the last subscription isn't confirmed: see [its own steps](#the-last-subscription-isnt-confirmed-as-over). Alert `payments/event`, `unconfirmed`: Creem says that a page was paid (`completed`), and no `subscription.paid` for what it sold came. Or the user reports an error each time: Creem doesn't know the page any more, and its row stays as it was last heard of.

1. Find the row, by its age for the alert or by the account for a report, and look for its `checkout_id` in Creem. `subscriptions` and `last_paid_until` are what Linklog knows of the account:

   ```sql
   SELECT c.*, (SELECT group_concat(id||' '||status) FROM payment_subscriptions s WHERE s.user_id=c.user_id) subscriptions,
     (SELECT max(ends_at) FROM payment_periods p JOIN payment_subscriptions s ON s.id=p.subscription_id WHERE s.user_id=c.user_id) last_paid_until
   FROM payment_checkouts c WHERE c.status='completed' OR c.user_id=(SELECT id FROM user WHERE email='…')
   ```

2. If it was paid for a plan, send its events again from Creem, `checkout.completed` too. The plan arrives and the row goes on its own. That Creem doesn't know the page is no proof that it wasn't paid: look for a payment by the customer, or by the account's `ref` in `payment_accounts`.
3. If that page sold a subscription that is still live **in Creem** (a trial, for example), cancel it there first, whether or not Linklog knows it. If Linklog does, the account can't buy until an event that says it is `canceled` arrives.
4. Only then, remove the row by hand, and only when Creem shows that the page can't be paid any more **and** one of these is true of this page, not of an older one: nothing was charged; the charge was given back (a product charged at another interval than its configuration says, sold by mistake); or the month or year it paid for is over and is in `payment_periods` under the subscription this page sold. `last_paid_until` alone doesn't say that: it can be from an earlier purchase.

   ```sql
   DELETE FROM payment_checkouts WHERE checkout_id='…'
   ```

#### The last subscription isn't confirmed as over

1. The user may have written with Send feedback. The inbox says who only if they let us email them. Find it: `SELECT s.id, s.status, s.confirmed_end, max(p.ends_at) FROM payment_subscriptions s LEFT JOIN payment_periods p ON p.subscription_id=s.id AND NOT p.granted WHERE s.status IN ('scheduled_cancel','canceled') AND s.user_id=(SELECT id FROM user WHERE email='…') GROUP BY s.id`. One still `scheduled_cancel` waits for the event that says `canceled`, which can come many hours after the end, as `subscription.expired` too. If Creem shows that it was sent, send it again from there.
2. Look for it in Creem. If it charged for a period that isn't here, send that `subscription.paid` again: the account gets that time, and waits for its end.
3. Only if Creem shows that it is cancelled and that every payment of it is here, set `confirmed_end` by hand to the `ends_at` of its period not `granted` that starts last, or to 0 if it has none. That opens nothing for one still `scheduled_cancel`: it needs the event.

## Undecided

Before turning the limits on, what the notice to existing accounts still needs ([below](#telling-existing-accounts-first)). Until the owner decides it, the limits stay off.

The owner decided the rest on 2026-12-25: Autogroup uses lens evaluations; existing accounts are told first and start on Free with everything they have; a first import has no room of its own; and nothing else in the proposal's table is limited (saved lenses, stored content, API keys, Slack connections, the length of a tag's definition).

Before charging:

1. Until when a refund can be asked for, disputes, and what cancelling early does, above all with most of a year left. None is approved, and until then what was paid for stays whole in those cases. [What a refund does](#when-a-payment-is-refunded), whole, in part or of one of two payments, is (2026-12-31), but when someone can pay again after one is only proposed. So are the 72 hours after [a renewal that fails](#when-a-renewal-fails) (2026-12-30), and whether a user is told of either outside Linklog isn't decided. Paying by the year is approved to try in the simulator only (2026-12-26). Selling it is not, and its price and what it saves are only [for tests](#test-prices-only-in-the-simulator).
2. Final prices and currency, whether they include taxes, what happens to a subscriber when a price changes, the terms, and who reviews them. The privacy policy has to name the payment provider.
3. The provider's answers about the owner's account and payouts.
4. What the landing page says about plans, the final words of Settings, and whether cancelling and changing plans happens in Linklog (as in the simulator) or in the provider's portal. Whether someone who cancelled can choose a plan again before the paid month or year ends, and whether someone can move from a month to a year, or back, without the days on Free that paying again leaves (in the simulator it takes [coming back to pay](#changing-how-often-a-plan-is-paid-only-in-the-simulator)), what happens to what they had paid, and which plan names the time left when one period is inside another (none of it in the simulator). Whether waiting for a page to expire before choosing another plan or interval is acceptable, once Creem says how long that takes.
5. Who hears of a refund, a dispute or a payment for a deleted account, and who gives the money back.
6. A run against Creem's own test mode, with an account and keys of the owner's, for the list in part 2.

## Turning it on

It is a separate decision and deploy. Nothing in this part does it.

1. Migration `0040` is applied, everything the [notice](#telling-existing-accounts-first) was waiting for is decided and done, and its last check, right before this deploy, lists nobody.
2. Add the refusal to `docs/upload-api.md`, for API key users.
3. Set `"PLAN_LIMITS": "1"` in the `vars` of `env.production` in `wrangler.jsonc`, in a PR of its own. Everyone's month starts at zero that day. The library and tag limits count what is already there.
4. Watch the 403 answers and the reports people send in the first days.

To try a plan locally without paying:

```sh
bunx wrangler d1 execute linklog --local --command "INSERT INTO user_plans(user_id,plan,started_at) SELECT id,'plus',unixepoch()*1000 FROM user WHERE email='me@example.test'"
```

## Telling existing accounts first

Nothing here was sent, and no code sends it. The owner sends it by hand, before the deploy that turns the limits on.

**What happens to an account when they turn on.** One without a row in `user_plans` is on Free: there is nothing to migrate. One whose paid plan is in force at that moment keeps that plan, its month and its limits. Nothing is deleted or locked, also over a limit: its links, content, tags, lens results and Activity read as before, and it can edit, extract again and delete. Links and tags already there count towards what is kept, so with 1,000 links or more nothing new is saved until there are fewer than 1,000, and over 10 tags auto-tag doesn't run until there are 10. What it did earlier in the month does not count.

**A made-up case, for tests only** (the owner's choice, 2026-12-25): the notice would go out 14 days before the first day of a month, and new accounts would be told of the limits when they sign up, which the app doesn't do today. This case sets no real date, and doesn't decide who is told or how long before. Rehearse it with made-up accounts, with `--local` instead of `--remote` below, and in another folder.

**Not decided. Until the owner decides all of it, the notice isn't sent and the limits aren't turned on:**

1. **Using the email address for this.** The owner chose email for this notice (2026-12-25). The published privacy policy says that Linklog uses the address for sign-in, verification and password-reset emails, and a Google account's address only to sign in. It also says that new uses of data people already gave are told "by email or in the app before it applies". Nobody has been told of this one. The owner decides how and to whom that is told, what is enough, and when the new use starts. This notice doesn't count as telling them.
2. **The moment the limits turn on**, in UTC, and how long before it people are really told. The date in the text is that moment's date in UTC, which can be a day earlier or later where the reader lives.
3. **Accounts that verify their email after the first round**, new or not. They get the notice later than the rest, some of them with a day or less. The same goes for a paid plan that turns out to end before the limits turn on. Whether that is enough, and what to do if it isn't.
4. **Paid plans that end after the limits turn on.** Those accounts aren't in this notice, and go to Free on the day their plan ends. Whether, when and how to tell them.
5. **The text**, below. It has no price and doesn't offer a paid plan, because none can be bought. If one can by then, say so in the second to last paragraph.

**Steps, once that is decided:**

1. Check that what was decided in point 1 is done, and that the new use has started. Until then, send nothing. Then compare the numbers in the text with `PLANS` in `worker/plans.ts`, and write the date in it.
2. Make a folder outside the repository, with an empty record of what is sent. `ACTIVATION` is the approved moment in UTC, as `YYYY-MM-DDTHH:MM:SSZ`. In any other form step 3 fails, but a wrong day or year in that form doesn't: read it twice. Run this again in each new terminal; it keeps the record.

   ```sh
   NOTICE=~/linklog-notice
   ACTIVATION='YYYY-MM-DDTHH:MM:SSZ'
   mkdir -p "$NOTICE" && touch "$NOTICE/record.txt"
   note() {
     case "$2" in sending|told|failed|retry) ;; *) echo "Not written: $2 is not a state"; return 1;; esac
     grep -qF "\"id\": \"$1\"" "$NOTICE/accounts.json" || { echo "Not written: no account $1"; return 1; }
     echo "$1 ${ACTIVATION%%T*} $2 ${3:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}" >> "$NOTICE/record.txt"
   }
   ```

   `note` adds a line with the account's id, the date its notice gives, what happened and the time in UTC, never an address. Lines are only added, and the last one of each account counts.

3. Read every verified account as it will be at that moment. It is read-only, and has no address. `paid` is 1 only for a plan that has started by then and hasn't ended.

   ```sh
   bunx wrangler d1 execute DB --remote --env production --json --command "SELECT u.id, p.user_id IS NOT NULL paid, datetime(p.ends_at/1000,'unixepoch') paid_until, (SELECT count(*) FROM links l WHERE l.user_id=u.id)>=1000 full_library, (SELECT count(*) FROM tags t WHERE t.user_id=u.id)>10 over_tags, EXISTS(SELECT 1 FROM slack_connections s WHERE s.user_id=u.id) slack, EXISTS(SELECT 1 FROM apikey k WHERE k.referenceId=u.id AND k.enabled=1) api_key FROM (SELECT CASE WHEN strftime('%Y-%m-%dT%H:%M:%SZ','$ACTIVATION')='$ACTIVATION' THEN unixepoch('$ACTIVATION')*1000 ELSE json('ACTIVATION is not a date') END at) a JOIN \"user\" u LEFT JOIN user_plans p ON p.user_id=u.id AND p.plan IN ('plus','pro') AND p.started_at<=a.at AND (p.ends_at IS NULL OR p.ends_at>a.at) WHERE u.emailVerified=1" > "$NOTICE/accounts.json"
   ```

4. Count them by group, and list the paid plans that end later (undecided point 4):

   ```sh
   jq -nc 'input[0].results | group_by([.paid,.full_library,.over_tags])[] | {paid: .[0].paid, full_library: .[0].full_library, over_tags: .[0].over_tags, accounts: length}' "$NOTICE/accounts.json"
   jq -nc 'input[0].results[] | select(.paid_until) | {id, paid_until}' "$NOTICE/accounts.json"
   ```

5. List who is on Free at that moment and what to do with each. An error means that step 3 failed or the record has a broken line, not that nobody is left.

   ```sh
   jq -nc --arg at "$ACTIVATION" --rawfile record "$NOTICE/record.txt" '(reduce ($record | split("\n")[] | select(. != "") | split(" ")) as [$id, $date, $state, $time] ({}; .[$id] |= {date: $date, state: $state, time: $time, heard: (if $state == "told" then $date elif $state == "failed" then null else .heard end)})) as $last | [input[0].results[] | select(.paid == 0) | $last[.id] as $l | {do: (if $l == null or $l.state == "retry" then "send" elif $l.state != "told" then "stop" elif $l.date != $at[:10] then "send" else "done" end), heard: $l.heard, time: $l.time} + . | if .do == "done" then .hours = ((($at | fromdate) - (.time | fromdate)) / 36 | floor / 100) else . end] | sort_by([(.do | {stop: 0, send: 1, done: 2}[.]), .hours])[]' "$NOTICE/accounts.json"
   ```

   - `stop`: a message was started and nobody knows how it ended, or it came back. Send nothing to anyone until you have looked into it, as said below the steps.
   - `send`: it hasn't been told of this date. `heard` is the date it was told before, if any: its message has to say that the date changed. After a message came back `heard` is empty: look in the record for an earlier `told`.
   - `done`: it was told of this date, `hours` before the limits turn on. The shortest notice comes first.

6. For each `send`, one at a time: write down that you are about to send, read its address by its id, send the message, and write down that it was told only once the sender shows it as sent. If `note` says "Not written", don't send.

   ```sh
   note '<account id>' sending
   note '<account id>' told
   ```

   One message per person, never with the addresses in copy, with the extra paragraphs that `full_library`, `over_tags`, `slack` and `api_key` say. If you can't tell whether it was sent, write nothing more and stop there. If it comes back, then or days later, `note '<account id>' failed`. The addresses are not saved in the repository, a ticket or a chat.
7. Repeat steps 3 to 6 until the limits are on. A new round finds whoever signed up, verified their email or lost a paid plan since the last one, and skips who was told of this date.
8. Right before the deploy, look for messages that came back, and repeat steps 3 to 5 once more. If any line says `stop` or `send`, or the shortest `hours` are fewer than what the owner decided is enough, don't deploy.
9. [Turn the limits on](#turning-it-on), never before `ACTIVATION`. If the deploy will be later than that, set `ACTIVATION` to the new moment with step 2 and repeat step 8, because a paid plan can end in between. If that changes the date, keep the same record: step 5 lists everyone as `send` again, once each, and nobody counts as told until they know the new date. The old date can't pass before they do.
10. Delete the folder when the limits are on.

**Settling a `stop`.** Look for the message among the sent ones and the ones that came back. Never send it again just to be sure.

- It was sent and didn't come back: `note '<account id>' told '<when it was sent, in UTC>'`, in the same form as `ACTIVATION`.
- It was never sent, or it came back and the cause is solved: `note '<account id>' retry`. Step 5 then lists it as `send`.
- It isn't clear, or it can't be delivered: leave it, and go on with the others. The account doesn't count as told, so the limits stay off until the owner decides what to do.

If `ACTIVATION` has changed date since that message, give the old value on that line only, because it has to say the date that the message gave: `ACTIVATION='<old value>' note '<account id>' told '<when it was sent, in UTC>'`.

**The text:**

> Subject: Linklog will have monthly limits from [date]
>
> Hi,
>
> From [date], your Linklog account will be on the Free plan, which has limits. Nothing you saved will be deleted, and you don't need to do anything.
>
> Each month you will be able to:
>
> - save 100 new links, counting the ones you import, post in Slack or send with an API key
> - auto-tag 100 links
> - run 200 lens evaluations: one per link or open tab, also with Autogroup
>
> You will be able to keep up to 1,000 links and 10 tags. The monthly limits start over on the first day of each month (UTC). What you do before [date] doesn't count towards them.
>
> If you already have more than that, you keep all of it. You can still read, search, edit and delete everything.
>
> From that day, Settings > Usage shows what you have used.
>
> If you have a question, reply to this email.
>
> Linklog

Extra paragraph for an account with 1,000 links or more:

> You have 1,000 links or more today. They all stay. You will be able to save new ones once you have fewer than 1,000.

And for one with more than 10 tags:

> You have more than 10 tags today. They all stay on your links, and you can still add them by hand. Auto-tag will run again once you have 10 or fewer.

For one with Slack connected, because Slack can't answer them:

> You have Slack connected. Once you reach a limit, new links you post there are not saved and Slack doesn't tell you. Settings > Usage shows how many you have left. Importing the channel later doesn't bring in what was missed.

And for one with an API key:

> You have an API key. Once you reach a limit, sending new links with it answers 403 with the reason, and saves nothing.

"Reply to this email" needs a sender that someone reads: `auth@linklog.facundopri.com` sends the sign-in emails, and the privacy policy gives `linklog@facundopri.com` as the contact.

## Going back

- **Turn it off**: remove `PLAN_LIMITS` and deploy. Every refusal and the plan in Usage go away at once. What was counted stays, and what is used while it is off is never counted.
- **Remove it**: turn it off, roll the Worker back, then run `scripts/migrations/rollback/0040_plan_quotas.down.sql`. It loses every account's plan, so export `user_plans` first if anyone pays.

- **Remove payments**: cancel the live subscriptions at the provider, roll the Worker back, then run, from the newest, the scripts in `scripts/migrations/rollback/`: `0048_payment_failures.down.sql`, `0047_payment_confirmed_end.down.sql`, `0046_payment_next_interval.down.sql`, `0045_payment_interval.down.sql`, `0043_payment_checkouts.down.sql` and `0042_payments.down.sql`, whose header lists the tables. Plans already paid end on their own.

## Boundary with FAC-167

FAC-167 is on `main` with migration `0041`. It changes how a job waits for a Browser slot, and quotas only read whether a job failed, so neither depends on the other.
