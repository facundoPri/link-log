# Operations web

The private web where the people who run the server read feedback, usage and costs, and alerts. It is another site, with another sign-in, and the app holds nothing of it (ADR 0018, `docs/operations-web.md`).

## Capabilities

- `sign-in` Cloudflare Access asks who you are. Here it is `scripts/local-access.ts`: a page with one button per made-up person. `operator@linklog.test` gets in, and `guest@linklog.test` is refused with a 403. `Sign out` is in the header.
- `costs` `/`: region `Usage and costs`, with a `Period` toggle of 7, 30 or 90 days, four figures, and the tables `By feature`, `By day` and `Users who spent the most`. API: `GET /ops/usage?from&to`.
- `inbox` `/feedback`: see [Feedback](./feedback.md).
- `alerts` `/alerts`: the lists `Open alerts` and `Resolved alerts`, `Resolve`, and `Live`. A new one also shows a notice and a number in the navigation `Operations`, on every page. API: `GET /ops/alerts`, `GET /ops/alerts/stream`, `POST /ops/alerts/resolve`.
- `absent from the app` `/admin` is only the library (`onlyLibrary` in the helpers), and `/api/ops/*` and `/api/admin/*` answer 404 to anyone signed in.

## Preconditions

- `V up --ops`. Without it there is no operations web and the app takes no feedback.
- For costs with a price: `--var JEV_PROVIDER=typesafe --var TYPESAFE_API_KEY=qa-fake-key --var ALLOW_FIXTURE_JEV=0` (a fake TypeSafe).

## Verify

- `ops.pageAs()` is a page of the operator, `ops.pageAs(LOCAL_GUEST)` of somebody who is not one, and `ops.pageAs(null)` signed out. `ops.api` is its API, with paths that start with `/ops`. `shot` and `aria` take the page as their second argument.
- References: `journeys/ops-metrics.ts`, `journeys/feedback.ts`, `journeys/ops-alerts.ts`, `journeys/ops-alert-signals.ts`, `journeys/nested-routes.ts`.
