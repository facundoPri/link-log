# Heavy runs: slots for browser runs

Two things start a whole stack and a real Chromium: `verify.ts up` (the `verify-linklog` skill) and `bun run test:browser`. This machine runs at most **two** of them at once, because they compete for CPU, ports and the owner's screen. `scripts/slots.ts` keeps a machine-wide ledger (`~/.linklog/slots`, override `LINKLOG_SLOTS_DIR`) of who may run one. Its header comment lists every command. Any checkout's copy of the script works; coordinators use the main checkout's. Run it as `bun scripts/slots.ts <command>`.

A lease has a `kind` (`verify`, `test-browser` or `desktop`), an `index` (0 or 1) that fixes its ports, and a deadline (30 min by default). The ports follow the index: verify UI/API 3400/9100 and 3410/9110 (with `--ops`, also the next port of each); `test:browser` 3010/8790/3099/3098 and 3020/8890/3097/3096. CI (`CI` set) never touches the ledger.

## Coordinator protocol

You are a coordinator when you start workers (`orca orchestration worker-start`) for a ticket that needs a heavy run. Ask for the slot **before** you create the worker, so nothing waits inside a half-prepared worktree.

1. Request: `bun scripts/slots.ts request --kind verify|test-browser --owner bot:<YourName> --label <ticket>`. It never blocks. Asking again with the same owner and label returns the lease or queue entry you already have, so waking twice from one message does not queue twice.
2. `GRANTED <id> index <n>` (exit 0): go to step 4.
3. `QUEUED <id> position <n>` (exit 75): set your item to Waiting (`orca bot item set <n> --status waiting --note "slot <id>"`) and **end your turn**. Start no worker. When a slot frees, `release` promotes the head of the queue and sends its owner a handoff, "Slot granted: <label>", with the lease id in the body.
4. Start the worker with `worker-start` only on `GRANTED` or on that "Slot granted" handoff. Put the lease id in the worker's spec. The grant expires unclaimed after 10 minutes and goes to the next request.
5. The worker runs `attach <id>` first in its worktree and `release <id>` last (see below).
6. When the worker reports `worker_done`, run `release <id>` yourself as a backstop. It is idempotent: a second release prints that there is nothing to release.

**On "Slot granted", run `bun scripts/slots.ts status` before `worker-start`.** Delivery is at least once: a failed send is re-sent by `sweep`, so the same handoff can reach you twice, late, or after the lease was already taken, expired or released. Start the worker only if `status` still shows your lease as `granted` (or `running` for your own worker). If it is gone, request again.

Keep a long run alive: `touch <id>` marks the lease seen (a coordinator's lease with no live process is reaped after 10 minutes unseen), and `extend <id> --min <n ≤ 30> --why <text>` moves the deadline. At the deadline the owner gets one notice ("Slot deadline reached"); the lease is reaped 5 minutes later unless extended or released.

Every notice to a bot (granted, deadline near, deadline reached, expired, reaped) is sent as `--type handoff`, the only type besides `question` that `orca orchestration send` delivers to a bot; a `status` would be recorded on an item without waking it. Treat any of them as something to act on, and check `status` first.

**Notices from the sweep go out through the automation's agent.** `sweep` runs as the automation's precheck in a shell with no Orca session, so `orca orchestration send` fails there with `no_active_sender_terminal`. A failed notice stays in the outbox (this failure does not count toward the 20-resend cap; `log.jsonl` records `notify_failed` with the error), and `sweep --attention` exits 0 while the outbox has entries, which wakes the agent. The agent runs `bun scripts/slots.ts outbox --json` (each entry has `id`, `to`, `type`, `subject`, `body`), sends each with `orca orchestration send --to <to> --type <type> --subject <subject> --body <body>`, then `bun scripts/slots.ts outbox --ack <id>` (logs `notify_delivered`).

## Worker protocol

- Your lease id comes in your spec. Your first heavy step in your worktree is `bun <main>/scripts/slots.ts attach <id>`. It writes `<worktree>/.cache/slot`, which is how `verify.ts up` and `test:browser` find the lease. Your last step is `release <id>`, which cleans up your processes and frees the slot.
- **Never `export LINKLOG_SLOT` in your own shell.** Cleanup (release, reap, `exec` exit) signals every process whose environment carries `LINKLOG_SLOT=<id>`, sparing only itself and its ancestors. A shell with the marker would be killed with the run. The harness sets the marker on its own child processes; you rely on `.cache/slot`.
- **One run per lease.** A lease runs one stack at a time: `down` the first instance before you start another, and run before/after comparisons in sequence, never side by side. `test:browser` and `verify.ts up` do not run together on one lease.
- `bun scripts/qa-up.ts <PR>` (check out a PR, install, `verify.ts up`) follows these rules: it adds no lease of its own, and when `up` exits 75 it exits 75 too and prints `needs heavy run at <sha>`.
- Use the lease's own ports. Do not pass `--ui-port` or `--api-port`, and do not change `TEST_*_PORT`.
- Do not use `--headed` or `HEADED=1` (see below).

### No lease, no free slot: exit 75

An implementation worker holds no lease while it codes. Running `verify.ts up` or `bun run test:browser` without one takes a free slot automatically, but only when one is free and nobody is queued. Otherwise it prints the holders and exits **75** before starting anything.

On exit 75, **do not wait, retry or loop on `sleep`**. Commit your work and report `needs heavy run at <sha>` in `worker_done`. Your coordinator requests a lease and starts a short run in your worktree. A run started this way holds an automatic lease that `down` (or the end of `test:browser`) releases.

### "A port of this slot's block is in use"

A leased `verify.ts up`, or `test:browser` under `exec`, checks its slot's ports before it starts anything. If a listener holds one, it exits **1** (not 75, because the slot is yours) with this message, listing each `port N: pid P <command>`, and "That process belongs to a run outside the slots." It started nothing. The listener is a dev server, a person, or a worktree on old code. **Do not kill it**, even though the message says to stop it: that is its owner's call. Report the ports and pids to your coordinator in `worker_done` and release your lease. Never stop another run, only your own.

## People

A person at the terminal has no coordinator.

- `bun scripts/slots.ts exec --kind verify|test-browser --wait -- <cmd>` queues behind the holders and runs when a slot frees (`bun run test:browser` is already `exec --kind test-browser`; add `--wait` by running `exec` directly). Without `--wait` it exits 75 when none is free. It stops the command's process group and releases when the command exits.
- `LINKLOG_SLOT=force` takes an extra slot beyond the two, with its own port block. It is recorded as `FORCED` in `status`, and `sweep --attention` flags it after 30 minutes. Agents never use it.
- When `release` or `request` is run by hand and the notifier is not orca (`LINKLOG_SLOT_NOTIFY_CMD` set to another command, or unset where `orca` is not on `PATH`), the handoff it would send is printed instead: `to`, `subject`, `body`. Pass it on yourself.
- `status` shows holders, queue, age, time left and live pids. `sweep` reaps dead leases, promotes the queue and re-sends failed messages (it drops a "deadline" notice whose lease ended, an expired or reaped notice older than 2 h, or an entry that failed 20 resends, and logs `notify_dropped`); an Orca automation runs `sweep --attention` every few minutes.

## Headed browsers

A visible Chromium steals the owner's focus. `--headed` and `HEADED=1` run headless, and say so, unless `LINKLOG_HEADED_OK=1` is set. Only the owner sets it. Agents never set it. `scripts/chrome.ts` opens its window in the background (`open -g`).

## Desktop pool: ego-lite and `orca computer`

Tools that cannot run headless (ego-lite, `orca computer`, the Chrome extension in a real profile) use the `desktop` pool, which has one seat, separate from the two heavy slots: `bun scripts/slots.ts request --kind desktop ...`, or `exec --kind desktop -- <cmd>`. An agent requests it **only when the ticket or the owner explicitly asks** for it (store, production, a real installation). Extension coverage otherwise comes from `test:browser`.
