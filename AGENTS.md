<!-- nodeterm:get-linked-context:start -->
# Nodeterm linked context

When `NODETERM_NODE_ID` is set and linked-node context is needed, first read
`/Users/facundopri/.codex/references/nodeterm.md`, section "Reading linked nodeterm nodes".
It preserves the commands, session checks and sandbox retry rules. Outside a
nodeterm session, these commands do not apply.
<!-- nodeterm:get-linked-context:end -->

<!-- nodeterm:manage-canvas:start -->
# Nodeterm canvas

When running in a nodeterm node and the user requests canvas/session control,
node delegation, browser control or media display on that canvas, first read
`/Users/facundopri/.codex/references/nodeterm.md`, section "Managing the nodeterm canvas".
Use its ownership, authorization, dry-run, queued-session and retry rules before
acting. Ordinary repository work does not need the canvas manual.
<!-- nodeterm:manage-canvas:end -->

## Agent skills

### Issue tracker

Track Linklog issues and specs in the existing Linear project. Before starting ticket work (including owner feedback relayed on an open PR), reading or updating tickets, opening a PR, or reporting completion, read `docs/agents/issue-tracker.md`. Apply its authorized lifecycle transitions without asking for confirmation.

### Triage labels

Use the five default triage labels, plus exactly one type label (`Feature`, `Bug` or `Improvement`) on each open ticket. Before triaging, creating a ticket or changing labels, read `docs/agents/triage-labels.md`.

### Domain docs

Use a single-context layout. Before exploring domain concepts, proposing architectural changes, or acting on a policy the owner settles during ticket work, read `docs/agents/domain.md`.

### D1 migrations

Before writing a migration in `migrations/` or its rollback script, read `docs/agents/d1-migrations.md`.

### Model roles

For multi-step agent work, the coordinator reads [the model profile](.agents/pstack-models.md): the shared sections, then the section for its harness (Codex or Claude Code). These choices override the user-level `~/.agents/pstack-models.md` and bundled pstack defaults.

### React code health

After changing React code, run the `react-doctor` skill for an advisory scan of what your branch introduced. It is on demand only: never add it to CI, a git hook or a merge gate.

### Verification

To prove web UI or API behavior in a running app, use the `verify-linklog` skill. It is this repo's control skill (poteto-mode's `control-ui`): reproduce and verify a symptom the user sees in the UI there, because Worker tests skip what the screen renders. It starts an isolated instance with fixture external services and records evidence.

### Heavy runs

`verify.ts up` and `bun run test:browser` are limited to two at once by the slot ledger. Before starting a worker that needs one, or if a heavy run exits 75, read `docs/agents/heavy-runs.md`: a coordinator requests a lease first, a worker never waits or retries.

### Production

A bug, failure or slowdown the user hit in real use (production, the deployed app, the extension) starts with the `triage-production` skill, `poteto-mode` included: it replaces the Bug fix and Perf issue playbooks' reproduce and root-cause steps, and its last step decides whether a fix starts. Before a retro, or when proposing monitoring changes, read `docs/agents/production-observability.md`: what production records and its known gaps.

### Browser and extension

Before touching Browser, the Chrome extension, or `packages/browser-protocol`, read `docs/browser-feature-plan.md` (product spec) and `docs/browser-implementation-handoff.md` (how it's actually built: monorepo map, commands, decisions, known limits). `docs/browser-validation.md` holds the evidence. Before running or judging `bun run test:browser`, read `docs/agents/browser-extension-testing.md`. It explains that a failing privacy check is a finding, never a flake, and lists what each run must report.

Every PR that changes `apps/extension/` or `packages/browser-protocol/` raises `"version"` (x.y.z) in `apps/extension/package.json`. CI fails without it, and merging to `main` publishes that version as the extension release the web app links to.

### Privacy barrier

`bun install` points `core.hooksPath` at `.githooks`, whose pre-commit rejects staged files under `local/`, `fixtures/private/` or the other local-only folders in `scripts/check-private-paths.ts`; CI runs the same script on the PR diff and deploys run it on the whole commit, so never bypass the hook.
