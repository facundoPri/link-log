# Plans and quotas (FAC-176)

Part 1, in this repository and **off by default**: each plan's limits, what an account has used of them, and the refusal when something does not fit. Part 2, not built: payments, first in the provider's test environment. This page has the rules, the contract between both parts, what is still undecided, and how to turn it on and back.

No price appears here, in the app or on the landing page. FAC-176 stays open until the owner accepts the whole commercial model.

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
- **Links** count when they are saved, from any way in: the web, an API key, a live Slack message, a Slack import, or Browser. A duplicate does not count. A link whose extraction fails does, once. Deleting it makes room in the library, not in the month.
- **Auto-tags and lens evaluations** hold their unit from the moment they are asked for, and give it back if they fail or are cancelled. Automatic retries use nothing more. A manual retry counts only if it works. Repeating one that worked counts again.
- **A request that does not fit is refused whole**, before any job starts, and says how many fit. A selection of more than 100 links, is refused by its first request, and a re-evaluation of open tabs before any tab loses its answer.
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

Slack has nobody to answer to. A live message that does not fit is dropped, as the hourly limit already does. An import ends with a reason in Settings, and importing again goes on from there.

### Known limits of this part

- A paste of more than 100 links goes in several requests. The requests that fit are saved, and the message says how many links were not. The hourly limit does the same today. Save tabs in Browser works like a paste.
- A lens turned on in Browser fills the window 20 tabs at a time, with no total to check first. The requests that fit run, and the message says that nothing else was started. The tabs that got no answer in time are tried again when the tabs of the window change, up to 20 marked as failed each time while there is no room.
- The first request of a long selection checks the whole of it but holds nothing, and neither does the check before a re-evaluation. If something else uses that room meanwhile, a later request is refused, and the message says so too.
- The tags of an account that already has more than its plan allows are kept, but auto-tag refuses to run until there are few enough.
- Deleting the account deletes its usage, so signing up again starts a new Free month.

## Contract for part 2: payments in the test environment

Quotas read one row per account and nothing else about payments:

| `user_plans` | What it means |
| --- | --- |
| no row | Free |
| `plan` | `plus` or `pro` |
| `started_at` (Unix ms) | Start of the first paid period. It fixes the day the monthly limits start over, whatever the payment covers |
| `ends_at` (Unix ms, or NULL) | From then on the account is Free, with no job or cron needed. NULL is only for a plan with no known end, such as one given by hand |

Part 2 is the only writer of that table, and must:

1. **Write the plan only from a verified webhook**, never from the return page of the checkout or from anything the browser sends.
2. **Always write `ends_at`** as the end of the period already paid, plus whatever grace the owner approves (none is). Each renewal moves it. A lost webhook then ends a plan instead of leaving it free of charge for ever.
3. **Keep `started_at`** on renewals and on a change between Plus and Pro, so the month and what is used of it go on. Set it again only when the account had no plan in force.
4. **Process each event once and in any order**: store the event's id under a unique key in the same transaction that writes `user_plans`, and ignore an event older than the last one applied to that subscription.
5. **Find the account from the provider's customer or subscription id**, stored when the checkout completes. The Linklog user id travels in the checkout's metadata. An event for an account that no longer exists is acknowledged and changes nothing.
6. **Cancel the subscription when the account is deleted.** `user_plans` goes with the account. The subscription at the provider does not, and it would keep charging.
7. Keep provider ids and event ids in its own table, with a cascade to `user`, and never a card or an address.
8. Answer `404` on every payment route when the provider's keys are missing, and refuse a live key until the owner opens live charging.

| Event, in Linklog's terms | `user_plans` |
| --- | --- |
| First payment | `plan`, `started_at` = period start, `ends_at` = period end |
| Renewal paid | `ends_at` = new period end |
| Cancellation asked for | no change: it ends at `ends_at` |
| Payment failed | no change: it ends at `ends_at` |
| Upgrade or downgrade in force | `plan` |
| Refund or lost dispute | undecided (item 5). To end the plan at once, `ends_at` = now |

The provider is Creem (FAC-49). From its documentation, read through search excerpts on 2026-12-25, so part 2 has to check each against the page itself: the signature is an HMAC-SHA256 of the raw body in the [`creem-signature` header](https://docs.creem.io/code/webhooks), the test API is [`test-api.creem.io`](https://docs.creem.io/getting-started/migrate/lemon-squeezy/technical-guide), and a checkout accepts [`metadata` and `request_id`](https://docs.creem.io/api-reference/endpoint/create-checkout). Its pages disagree on which event ends access (`subscription.canceled` or `subscription.expired`). Rule 2 makes that matter less.

Its tests need a signed event accepted and a forged one refused, the same event twice, a renewal that arrives before the first payment, an event for a deleted account, a refund, and a checkout abandoned.

## Undecided

Before turning the limits on:

1. **Autogroup** calls the same provider as a lens and has no monthly limit in the approved table. It is not counted today. Counting it as lens evaluations is one entry in `METER_OF`.
2. **Accounts that already exist.** Whether they start on Free like the rest, and whether they are told first. Some may already be over a limit.
3. **A first import** larger than the month's links: whether it gets room of its own.
4. **The rest of the proposal's table** (saved lenses, stored content, API keys, Slack connections, the length of a tag's definition) is not limited by this part.

Before charging:

5. Yearly payment, grace period, refunds, and what cancelling early does. None is approved.
6. Final prices and currency, the terms, and who reviews them. The privacy policy has to name the payment provider.
7. The provider's answers about the owner's account and payouts.

## Turning it on

It is a separate decision and deploy. Nothing in this part does it.

1. Migration `0040` is applied and items 1 to 4 above are decided.
2. Add the refusal to `docs/upload-api.md`, for API key users.
3. Set `"PLAN_LIMITS": "1"` in the `vars` of `env.production` in `wrangler.jsonc`, in a PR of its own. Everyone's month starts at zero that day. The library and tag limits count what is already there.
4. Watch the 403 answers and the reports people send in the first days.

To try a plan locally, before part 2 exists:

```sh
bunx wrangler d1 execute linklog --local --command "INSERT INTO user_plans(user_id,plan,started_at) SELECT id,'plus',unixepoch()*1000 FROM user WHERE email='me@example.test'"
```

## Going back

- **Turn it off**: remove `PLAN_LIMITS` and deploy. Every refusal and the plan in Usage go away at once. What was counted stays, and what is used while it is off is never counted.
- **Remove it**: turn it off, roll the Worker back, then run `scripts/migrations/rollback/0040_plan_quotas.down.sql`. It loses every account's plan, so export `user_plans` first if anyone pays.

## Boundary with FAC-167

FAC-167's local pilot has its own migration `0040`, which is not on `main`. This part takes `0040`, so the pilot renumbers its own when it is ready to merge. Neither depends on the other: the pilot changes how a job waits for a Browser slot, and quotas only read whether a job failed.
