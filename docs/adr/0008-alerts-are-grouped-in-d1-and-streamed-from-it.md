# Alerts are grouped in D1 and streamed from it

Admins see the service's own faults in `/admin/alerts`, while they happen. The owner asked for a panel of our own with alerts that appear while someone looks at it, and email and Slack as optional extras (FAC-642, 2026-12-24).

One row per distinct fault, not one per occurrence. A repeat raises the row's count, and a fault that returns after being resolved opens the same row again as a new episode. So a storm is one alert, and the table's size depends on how many different things can break. That also means there is nothing to expire: the owner has not set a retention period, and none is imposed.

A job that fails for a reason of ours or a provider's is counted in the transaction that settles it, so it is counted exactly once and never lost. The price is that the settlement now depends on the `alerts` table: roll back the Worker before migration 0038.

The panel gets changes as server-sent events from the Worker, which looks at D1 about once a second from the last change that reader saw. Every change takes the next number (`seq`), so a reader that reconnects asks for what it missed and receives each alert once, as it is now. A stream lasts about 40 seconds and the browser opens another. That repeats the admin check, so a revoked session stops receiving at the end of its stream.

We considered a Durable Object that pushes over WebSockets. It would cut the delay from about a second to a few milliseconds and stop the polling, but it adds a class, a binding and a migration to every environment for a page that one or two people open. We also considered plain polling from the page: it costs a session check per read instead of one per 40 seconds. If many admins watch at once, or a second is too slow, revisit the Durable Object. `seq` works the same behind it.

Alerts live in the same D1 as the product, so they can't report that D1 or the Worker is down. That needs a check from outside.
