# Production observability

What production (`https://linklog.facundopri.com`, `wrangler.jsonc` → `env.production`) records, and the known gaps. The `triage-production` skill adds a gap here whenever a triage could not measure something it needed; `retro` reviews this file under "Information access".

## Signals

| Signal | What it answers | Reach |
| --- | --- | --- |
| D1 `jobs` + `batches` | Outcome of every job (`status`, `step`, `error`, `reason`), when it was saved and settled. The source of truth for success or failure. | `prod.ts sql` / `prod.ts timeline` |
| D1 `usage_events` | Each provider call: `provider`, `service`, `status`, `duration_ms`, tokens, `estimated_usd`. | `prod.ts sql` |
| D1 `alerts` | Our faults, unusual costs and nearly spent limits, grouped by what and why, with counts, first and last time and the last job's id. Live on the operations web (docs/operations-web.md), if it is set up. See "Alerts" below. | Operations web › Alerts / `prod.ts sql` |
| Workflow instances (`linklog-process-link-production`, id = job id) | When `create()` ran ("Queued"), when it started, each step's start, end, output and error. | `wrangler workflows instances describe` |
| Workers Logs | `console.log` JSON events, mostly failures (`grep -rhoE 'event: "[a-z_]+"' worker` lists them). | Dashboard → Workers → linklog → Logs. The Observability API answers 403 to Wrangler's OAuth token. |
| Workers Issues | Errors grouped by cause: uncaught exceptions, failed invocations, 5xx responses and `console.error` lines, with counts, first/last seen and source-mapped stack traces. Only traffic since FAC-219's deploy. | Dashboard → Workers → linklog → Issues. |
| Workers Traces | One trace per invocation (fetch, cron, queue, Workflow step) with automatic spans for D1, R2, subrequests and their durations. Every invocation is sampled (`head_sampling_rate: 1`); kept 7 days. | Dashboard → Workers → linklog → Observability → Traces. |
| `wrangler tail` | Live invocations: URL, outcome, wall/CPU time, logs, exceptions. Only while connected. | `bunx wrangler tail linklog --format json` |
| Queues `linklog-jobs-production`, `linklog-jev-production` | Producers and consumers. Lens, auto-tag, query, and Browser lens and auto-group jobs run in the Jev queue's consumer with no Workflow instance; their D1 `jobs` row (`started_at`, `jev_call`, `jev_outcome`) is the record. | `wrangler queues info` |
| Deployments | Which version is live, and the commit it came from: `deploy-production.yml` sets the tag to the short SHA and the message to the commit's first line (the ref name on a manual run). A deploy by hand must pass both (README → Cloudflare: production). | `wrangler deployments list --env production` |

### Jev timing events (Workers Logs)

One JSON line each, ids and numbers only (`worker/jev-metrics.ts`). Group by `batch_id` or `job_id`. Durations are milliseconds.

| Event | Fields | Answers |
| --- | --- | --- |
| `jev_job_started` | `job_id`, `batch_id`, `kind`, `queue_wait_ms` | How long a job waited, from its creation, before it started running. |
| `jev_call` | `job_id`, `batch_id`, `provider`, `latency_ms`, `waited_ms`, `ok`, `http_status`, `reason` | Jev call latency (a call sent, answered or failed). `waited_ms` is the job's age when the call was sent: queue wait plus slot wait. |
| `jev_rate_limited` | `job_id`, `batch_id`, `retry_after_s` | One line per 429 from Jev. Count them. |
| `jev_batch_first_result` | `batch_id`, `kind`, `job_id`, `ms` | Time from the batch's creation to its first successful job. |
| `jev_batch_done` | `batch_id`, `kind`, `jobs`, `done`, `failed`, `first_result_ms`, `duration_ms` | Batch duration, once no job is left. Jobs settling together can log it twice: use the latest line per batch. A batch retry logs it again with the longer duration. |

Only Jev kinds log them (`autotag`, `lens`, `query`, `browser-lens`, `browser-autogroup`). In the Workers Logs query builder the JSON fields are queryable. p95 Jev latency: filter `event = jev_call` and `ok = true`, then calculate `p95` of `latency_ms`. 429 count: filter `event = jev_rate_limited` and count. These lines do not exist before the deploy that ships them.

Jev queue failures log `job_id` and `detail`: `jev_settle_failed` means the job's settlement did not commit (it stays running until a later delivery settles it); `jev_start_next_failed` means it settled but the link's next queued job was not sent (the cron's `recover()` resends it). `recover_unknown_kind` (`job_id`, `kind`) is a queued or running job that recovery skipped because this deploy does not know its batch kind.

The `detail` of an error's line holds its type and the known parts of its message (`worker/error-detail.ts`), such as `Error: D1_ERROR; SQLITE_BUSY`. Anything else is `unrecognized`, because an error can quote a URL, a title or a person's data. When an `unrecognized` hides a platform error you need, add its fixed words to that file; never log the message.

### When a queue message is lost

Queues retry a failed delivery 3 times, 15 seconds apart, and then delete the message. There is no dead-letter queue to look in: the job is still in D1 (ADR 0012).

| State | What happens | What to do |
| --- | --- | --- |
| `queued`, or `running` in the Jev queue with its runner gone for 15 minutes | The cron sends it again every 5 minutes, up to 100 jobs per run, taking turns between kinds and between queued and running. | Nothing. A `queue/dispatch`, `queue/jev_consume_failed` or `queue/jev_settle_failed` alert says why deliveries fail. |
| The same, 24 hours after its turn came on its link (or after its Jev call was sent, if there was one) | The cron ends it as `failed` / `Interrupted`, up to 50 per run, logs `job_given_up` (`job_id`, `kind`, `from`) and counts it in a `job` alert. | Fix the cause first. Then its owner runs it again: Retry in Activity for auto-tag and lenses, Extract context on the link for an extraction, the same action again for a browser tab. |
| `running` in a Workflow | Its Workflow decides. If it ended without settling the job, the next delivery ends it as `Interrupted`. | `wrangler workflows instances describe` with the job id. |
| `running`, step `Waiting for Browser slot` | It is in line (`provider_waiters`). With a row in `provider_leases` too, it was given a slot and its Workflow has not looked yet: it looks when its event arrives, or on its own within 4 minutes. Accounts take turns, so a job can be passed by newer ones of other accounts (`provider_turns`, [ADR 0015](../adr/0015-browser-slots-are-handed-over-and-accounts-take-turns.md)). In neither table, its slot ran out unused: it joins again when it looks, within 4 minutes, unless its Workflow is dead. | Nothing, unless it stays in neither table: then check its Workflow instance, and cancel the job if the instance is gone. `slot_wake_failed` (`job_id`, `detail`) is an event that could not be sent, and `slot_fill_deferred` (`detail`) means a job was cancelled, deleted or interrupted and its slot waits until a job in line looks: seconds, or up to 4 minutes if the next ones were far back. |

Never set a failed job back to `queued` by hand. If its Jev call was already claimed it can't be sent again, and a Workflow with that id already exists. Running the work again makes a new job. A `cron/give-up` alert means a job could not be ended; the next run tries again.

`feedback_issue_not_published` (`state`, `reason`) is a feedback report whose GitHub issue was not made, or not confirmed. The report is in the operations web's inbox with the same reason; the line never carries its text.

The operations web's own lines, from the `linklog` Worker, never name a person: `ops_config_error` (`missing_or_invalid`) is a configuration that is not complete, or a server that still has `ADMIN_EMAILS`, `ALERT_EMAIL=1` or `FEEDBACK_INBOX=1` without one: the web is closed, feedback is not taken and no alert is emailed. `ops_access_denied` is somebody Access let in who is not in `OPERATOR_EMAILS`. `ops_access_keys_failed` (`errorType`) means the Access keys could not be read and nobody gets in; it also opens the alert `ops/access_keys`, which `prod.ts sql` can read when the web can't.

`invocation_logs` stay off on purpose: auth links carry tokens in the URL. Traces still record each request's `url.full` and `url.path`, and Cloudflare's docs don't say whether `redact_query_string` applies to them, so verify, magic-link and reset tokens, and the one-time code Google sends back, may appear in traces of `/api/auth/*` requests for up to 7 days. Only account members can read them; lower `head_sampling_rate` or turn traces off if that is not acceptable.

Issues, traces and source maps are set in `wrangler.jsonc` (top level and `env.production`) and in `scripts/preview/model.ts` for PR previews. Keep `observability.issues.enabled` there: a Wrangler deploy without it turns Issues off. From 2026-12-01 traces count toward Workers Observability ingestion.

## Alerts

`worker/alerts.ts` keeps one row per fault in `alerts` (ADR 0008). What opens one:

| Kind | Opens when | Closes when |
| --- | --- | --- |
| `request` | An API request ends in an unexpected 500, or in a 502 because Slack did not answer. | An operator resolves it. |
| `background` | A cron task, a queue delivery, a session check, a sign-in email, a Slack import or a Slack install fails. | An operator resolves it. |
| `job` | A job fails for a reason that is ours or a provider's (`OUR_REASONS`). Counted in the transaction that settles the job, so once per job. | The same kind of job has worked since, from the same source (from any, if the job died before it chose one), and an hour passed with no such failure. |
| `stalled` | A job has waited or run for over 20 minutes and none finished in the last 10. Checked by the cron. | A job finishes, or none has waited that long. An interrupted, given-up or cancelled job did not finish. |
| `spend` | The estimated cost of a UTC day goes over $5 (`over_limit`), or over $1 and over 3 times the median of the 7 days before (`over_usual`). Checked by the cron. | A full UTC day passed without it. |
| `unpriced` | A finished provider call has no estimated cost, from the first one: `done` (no rate or no usage), `failed` (no usage) or `interrupted` (cut short, with no earlier call to average). One alert per provider, service and reason. Checked by the cron. | The same service has had a priced call since, and an hour passed with no other. |
| `limit` | Sign-in emails reach 80% of `AUTH_EMAIL_DAILY_LIMIT` in a UTC day. Checked after each email. | A full UTC day passed without it. |

A row holds labels from the code (route pattern, error type, job kind, adapter, provider and service, reason) and the last job's id. Never put a message, URL, title, email or user id in one: `reportError` takes the error and stores only its type or our own error code, or takes a `cause` that must be a label written in the code.

How to read the daily and price alerts (the thresholds are proposals, in `src/alerts.ts`):

- **Days are UTC**, as in Usage and costs, and a call belongs to the day it started. The cron also checks yesterday, so what was spent after its last run of the day still counts. The count is the number of days, not of checks.
- **Incomplete history.** The 3x rule needs 7 full days since the first call ever stored. Before that only the $5 rule applies. After that, a day without calls counts as $0, so on a quiet service any day over $1 is unusual.
- **The sum is an estimate, and may be low.** It is list price, not the bill (ADR 0001), and calls without a price add nothing to it. An open `unpriced` alert means the day may have cost more.
- **Resolving a `spend` or `limit` alert holds for the rest of that day.** The next day over the threshold opens a new episode. A day already told as `over_usual` that then passes $5 opens `over_limit` too.
- **`unpriced` recovering does not repair the past.** Calls without a price stay out of Usage and costs until a backfill migration prices them. It reads calls that started since yesterday 00:00 UTC, so if the cron is down for longer, older ones are not told. A provider outage opens it next to the `job` alert, since a failed call reports no usage. For the same reason a page that Browser Rendering could not load may open `cloudflare/browser-markdown`, if Cloudflare's answer leaves out the browser time (not checked in production). With notices on, `unpriced` is told from its first call, without the five-failure wait of a job alert. A call cut short writes no `usage_unpriced` log line: its row and the alert are the record. The `fixture` provider and image downloads have nothing to price and never open one.
- **Slack.** `slack/import` and `slack/install` give the cause as `slack-unavailable`, `slack-refused` (Slack's own error name is in the logs, `slack_import_failed` and `slack_install_failed`), `slack-token-unreadable`, `interrupted` or our error's type. A bot removed from a channel, a revoked app, a code used twice and an Enterprise Grid workspace are not faults. A failure in the events route or in listing channels is a `request` alert. An import whose instance died is only noticed when its owner opens Settings or starts it again. Events with a wrong signature open none, because anyone can send them, so a wrong `SLACK_SIGNING_SECRET` shows only as `slack_event_rejected` in the logs.

The panel follows changes over a stream that looks at D1 about once a second, so an alert shows about a second after it is recorded. In 15 synthetic faults the median was 738 ms and the slowest 952 ms, on local workerd and not on Cloudflare (2026-12-24). Email (`ALERT_EMAIL=1`) and Slack (`ALERT_SLACK_WEBHOOK_URL`) are off unless set. Each is told once per episode, from the fifth failure for a job alert (at once for a refused Jev account), and at most 20 a day. A notice that failed, or whose run died, is sent again by the cron or the next fault, once 4 minutes have passed and if the alert is still open. A send that worked but could not be noted may repeat.

Rows are never deleted: there is one per distinct fault, so the table stays small. No retention period has been decided.

## Gaps

Each entry: what could not be measured, the triage that hit it, and the cheapest fix. Remove an entry when it is fixed.

- **Dispatch is invisible.** Nothing logs the Queue consumer (`dispatch`, `worker/jobs.ts`): how long saving → Workflow `create()` takes, per job, is reconstructed by joining D1 times with each instance's "Queued" time. Hit by the 2026-10-30 Browser lens slowness (21 tabs; `create()` ran up to 12 s after the jobs were saved). Fix: a `queue_dispatch` event with counts and duration.
- **No job lifecycle event for non-Jev jobs.** Jev jobs log `jev_job_started` and batch events, but extraction and preview jobs log nothing about how long they waited and ran; their timeline comes from D1 plus Workflows. Fix: the same helpers for those kinds.
- **Stored logs need the dashboard.** The Workers Observability query API returns 403 to Wrangler's OAuth token. Fix: a read-only API token with Workers Observability read, kept out of the repo.
- **Client interactions are invisible.** Nothing records which UI command a key press, paste or click ran, so a keyboard or palette bug (FAC-184, 2026-11-04) can only be reproduced locally, never measured. Fix: none for now; reproduction with `verify-linklog` is cheaper than collecting UI events.
- **Nothing outside watches the service.** Alerts are written to D1 by the Worker, so they can't tell that D1, the Worker or the cron is down. Fix: an external check of the public page (a scheduled GitHub Action, or Cloudflare Health Checks on a Pro zone).
