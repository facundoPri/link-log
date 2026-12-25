# A freed Browser slot is handed to the next link, and accounts take turns

Only two pages open at once in Browser Rendering, and a large import needs hundreds. Each waiting Workflow used to ask D1 every 2 seconds whether a slot was free. That cost about 500 requests to D1 per link in an import of 100, and more in a larger one. The slot went to whoever asked first after it was freed, so a link could be passed over for as long as others kept asking.

Now the waiting jobs form a line in D1 (`provider_waiters`). Whoever frees a slot gives it to the next job in the same transaction and then wakes that job's Workflow with an event. D1 decides and the event only wakes, so a lost, repeated or late event never gives a slot twice or runs a page twice.

**Whose turn it is** (owner's decision, 2026-12-25): accounts with waiting links take turns, one slot each, and an account's links go in the order they were saved. An account that joins the line, or that was just given a slot, goes behind the others already waiting (`provider_turns`). So nobody waits more than one round per link of their own, however many links another account has and however many accounts arrive later.

**When events don't arrive**, each waiting job looks for itself, on its own clock. It sleeps for about as long as the jobs ahead of it need: 15 seconds for the next ones, up to 4 minutes for the far ones. Four minutes is less than the 5 that a slot is kept for a job that doesn't use it, so a job always finds the slot it was given.

## Considered Options

- **First come, first served, for everyone.** It is what the prototype did. One link saved during someone else's import of 100 waited about 6 minutes.
- **An account that joins goes first.** It would answer a single link sooner, but a stream of new accounts could keep an older one waiting for ever.
- **A Durable Object as gatekeeper**, the option ADR 0002 left open for this. It would also order and hand over, but it is a new component with its own state to keep in step with the jobs in D1, and it would still need an answer for a Workflow that doesn't hear it.
- **Let the cron send lost events again.** It uses the channel that failed. With every event lost, 12 links took 75 minutes, because the line moved only when a job's 15-minute wait ended.
- **Look at a fixed interval.** Short enough to recover quickly is polling again, and every job in line pays for it.

## Consequences

- Turns count slots, not time: an account with slow pages uses more browser time than one with fast pages.
- With two accounts waiting, a large import takes about twice as long while the other one has links in line. No slot is left empty for it.
- The order is that of the links already in line. When slots are free, a link that reaches the line first starts first, even if it was saved a moment later.
- A slot given to a Workflow that died, while it read a page or while it waited, is lost for 5 minutes. Before, only the first case cost one. The dead job then leaves the line, so it happens once per job.
- Jev is not affected: its jobs run in their own queue without slots (ADR 0002).
- The number of slots (2) and the limit per site (off) did not change.
