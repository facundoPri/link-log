# What a plan has used is counted from its jobs, not in a counter

Plans limit new links, auto-tags and lens evaluations per month (FAC-176, 2026-12). There is no counter to keep. Every unit already has a job, so the job carries the month and limit it counts in (`jobs.quota_key`), and what is used is the number of jobs that carry it. An auto-tag or lens job that failed is left out.

That gives the owner's rules without code that runs when a job ends. A queued job already holds its unit. One that fails, is cancelled, is stopped with its batch or is given up by recovery gives it back, because all of those leave the job failed (ADR 0003, ADR 0012). An automatic retry is the same job. A manual retry is a new job, and the failed one no longer counts. A saved link counts whatever happens to its extraction or to the link, because the job outlives both.

A request that doesn't fit is refused whole. Its jobs are inserted and then counted in the same D1 transaction, and if they pass the limit the last statement breaks a NOT NULL constraint on purpose, which undoes everything. D1 has no other way to roll back a batch on a condition. So two requests at once can't both take the last unit.

Links and tags kept at once are counted from their own tables, in the same way.

Autogroup shares the limit of lens evaluations, one per tab it asks about (decided by the owner in FAC-176, 2026-12-25). It is the same call to the same provider, with the user's groups as options, so a limit of its own would only be one more number to explain. The cost is that a user of Autogroup alone meets a limit named after lenses, so its refusal says what one is before how many are left. Jobs from before that decision, or from before the limits were turned on, carry no key and count as nothing.

## Considered Options

- **A counter row per account and month.** Cheaper to read, but each of the eight places that end a job would have to give the unit back exactly once, and a missed one is a wrong number nobody can recompute.
- **A counter moved by triggers on `jobs`.** One place instead of eight, but D1 adds the rows a trigger changes to `meta.changes`, which the code reports as the number of jobs cancelled.
- **Count from `usage_events`.** Those are the calls that may have been billed to Linklog, including failed and cancelled ones, which the owner decided not to charge to the user.

## Consequences

- Jobs can't be deleted while their month is open: it would give quota back. A future cleanup of old jobs has to leave the last two months.
- Each check reads the jobs marked in that month: what the account used, 8,000 at most, plus the auto-tags or evaluations that failed, which have no cap. Saving a link also counts the library, 50,000 at most. Reads are cheap in D1; a write per job is not.
- [ADR 0010](0010-the-usage-limit-shows-when-it-matters.md) keeps its rule with more limits: a plan's refusal leads to Usage, and nothing shows before it.
- A cancelled job whose Jev call had already been sent is not charged to the user, though it may be to Linklog.
- Turning the limits on starts everyone's month at zero, because jobs created before carry no key.
