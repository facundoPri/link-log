# Lost queue messages are recovered from D1, and a job that can't recover fails after a day

Neither queue has a dead-letter queue. A message carries only a job id, and the job is a row in D1 before its message is sent, so a message that Cloudflare deletes after its last retry loses nothing. Every 5 minutes the cron's `recover()` sends the queued and running jobs again, up to 100 at a time, and a repeated or late message does nothing: a job starts only from `queued`, a Workflow's id is its job's id, and `jev_call` allows one Jev call per job (ADR 0002).

What was missing was an end. A job that could never start was sent again for ever, and so was a Jev job whose paid answer could not be saved. The link showed as processing and nobody was told which job it was. Now the cron gives up on a job 24 hours after its turn came: when it was created, or when the job ahead of it on its link ended (FAC-646, 2026-12). The day starts over when its Jev call is sent, so an answer already paid for has a whole day to be saved, and when a job goes back to the queue for its second attempt. The job fails with a reason, its link is free, the next job on the link starts, and an alert counts it (ADR 0008). A day lets a daily quota or a long outage pass first. Giving up needs only D1, so it works while the queues or Workflows are down.

An extraction already running in its Workflow is not judged by age. It can wait hours for a browser slot, and the Workflow itself says whether it is alive. If it ended without settling its job, the next delivery marks the job as interrupted.

## Considered Options

- **A dead-letter queue per queue.** It would hold ids that D1 already has. Running them again would need a consumer that does what the cron does, and that consumer could be down for the same reason. It also means one more queue to create in production and in every PR preview, and a message left there is deleted after 4 days.
- **Fail the job on its message's last delivery.** Four deliveries take under a minute, so a one-minute outage would fail work that the cron finishes 5 minutes later.
- **Count the recoveries in a column.** It is more exact than age, but it needs a migration and a write per job on every cron run to answer the same question.
- **Set `retry_delay` on the consumers.** It is only a default. Both consumers already retry with their own delay (15 seconds, or 5 for a Jev job's second attempt), so it would apply only when an invocation dies. Then a repeat is harmless and the cron covers the rest.

## Consequences

- After an outage of more than a day, including one of the cron itself, the oldest jobs fail without another try. Their owners run them again. If one of them had a Jev answer that was paid for but not saved, running it again pays for a second call.
- A given-up extraction leaves its link neutral, like any interrupted one: it is a failed run in Activity, but not in Needs attention (ADR 0009).
- If Cloudflare can't say how a running Workflow is, its job stays running until it can. A request that fails opens a `queue/dispatch` alert. A Workflow reported as `unknown` opens none.
