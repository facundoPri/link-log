# Alerts are grouped in D1 and streamed from it

Operators see the service's own faults on the operations web ([ADR 0018](0018-the-service-is-run-from-a-web-of-its-own.md)), while they happen. The owner asked for a panel of our own with alerts that appear while someone looks at it, and email and Slack as optional extras (FAC-642, 2026-12-24).

One row per distinct fault, not one per occurrence. A repeat raises the row's count, and a fault that returns after being resolved opens the same row again as a new episode. So a storm is one alert, and the table's size depends on how many different things can break. That also means there is nothing to expire: the owner has not set a retention period, and none is imposed.

A job that fails for a reason of ours or a provider's is counted in the transaction that settles it, so it is counted exactly once and never lost. The price is that the settlement now depends on the `alerts` table: roll back the Worker before migration 0038.

The panel gets changes as server-sent events from the Worker, which looks at D1 about once a second from the last change that reader saw. Every change takes the next number (`seq`), so a reader that reconnects asks for what it missed and receives each alert once, as it is now. A stream lasts about 40 seconds and the browser opens another. That repeats the check of who is asking, so an operator taken off the list stops receiving at the end of its stream.

We considered a Durable Object that pushes over WebSockets. It would cut the delay from about a second to a few milliseconds and stop the polling, but it adds a class, a binding and a migration to every environment for a page that one or two people open. We also considered plain polling from the page: it costs a check per read instead of one per 40 seconds. If many operators watch at once, or a second is too slow, revisit the Durable Object. `seq` works the same behind it.

Costs and limits are alerts too (FAC-177, 2026-12-24). The owner asked for a day that costs too much, provider calls without a price, sign-in emails near their daily cap and the Slack faults that were only logged. They use the same rows, stream and notices. The thresholds are proposals, kept as constants in `src/alerts.ts` until there is data to set them.

- **They are found from what is already stored, by the cron.** No request pays for a sum over the usage table, and one check covers every way a call ends, also when it is cut short and never reports back. The price is a delay of up to 5 minutes. The email cap is the exception: its counter restarts at 00:00 UTC, so it is read once after each sign-in email, by its key.
- **Cost and the email cap are counted per UTC day,** the day Usage and costs and the cap itself use. A day is one occurrence however often it is checked, and an alert closes after a full UTC day without another. It does not close at midnight, because every day starts at $0 and the alert would be gone before anyone saw it.
- **A call without a price is marked once it is counted,** in its own `usage_events.rate_snapshot`. A call cut short is settled long after it started, so neither a time nor a total tells which calls are new, and this needs no column. If the table grows until reading two days of it every 5 minutes matters, add a column with a partial index instead.

Alerts live in the same D1 as the product, so they can't report that D1 or the Worker is down. That needs a check from outside.
