# Provider costs and tokens are for admins only

What a provider call used (tokens, browser time, model rates) and its estimated cost never reach a user: not in Activity, Settings, a dialog or an error text, and not in any API answer outside `/api/admin/*`, whoever asks. Hiding them only in the UI would leave them one request away, so the server doesn't send them. Users see what they did as runs per feature, how long a job took, and the quotas that apply to them. Metering and pricing are unchanged ([ADR 0001](0001-usage-cost-estimates.md)); this replaces the Show costs switch, whose stored `show_costs` rows are ignored.

An admin is a session whose verified email is in the `ADMIN_EMAILS` secret. Without the secret nobody is one. `requireAdmin` (`worker/http/middleware.ts`) checks it on every `/api/admin/*` request and answers a signed-in user like a route that does not exist, so a page under `/admin` only has to hide its link. An API key is never an admin. The admin reads costs on `/admin`, added up per day, feature and user, and their own Library looks like anyone else's: a second version of each screen would be one more place to leak from. A single call is traced in D1 (`usage_events`).

A list in a secret, rather than a role column, needs no screen to grant it and no write that could be abused; changing it needs a `wrangler secret put`. Decided by the owner in FAC-638 (2026-12).

A tab opened before the deploy keeps running the old app, whose Settings page reads the month's cost with no fallback and goes blank without it. `GET /api/usage/summary` tells such a tab apart by a header the new app sends and answers 409 with a message to reload, which the old page shows. Sending it empty or zero costs instead would have been either a wrong amount or a broken units column.
