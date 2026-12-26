---
name: verify-linklog
description: Launch an isolated Linklog instance (web UI + Worker on local D1/R2/Queue/Workflow, fixture external services, two verified accounts) and drive it in Chromium with Playwright to prove a change works, with screenshots, ARIA snapshots, API state and video as evidence. Use when you need to show that a Linklog web UI or API change behaves correctly for a user, reproduce a bug in the running app, or check a feature end to end. Not for the Chrome extension (use `bun run test:browser`) or for real third-party sites (see "Outside this harness").
---

# Verify Linklog

Linklog is a personal link library: a React UI (Bun server on the UI port, proxying `/api/*`) and a Cloudflare Worker (Hono + Better Auth) on local D1, R2, Queues and Workflows. This skill starts a disposable copy of it and drives the web UI the way a user does.

The instance runs the QA Worker from `qa/video/worker-entry.ts`. It is the product Worker with fakes at its external edges. DNS, preview fetches, Browser Rendering Markdown and Jev answer from the fixture catalog in `qa/video/fixtures.ts`, and every other outbound fetch is refused. A run therefore costs nothing and cannot reach a real site. Use a fixture URL whenever a journey saves a link. Any other host is treated as unreachable.

Testing a PR or a feature and not sure where to start? Read "How to test each thing" below: it picks the tool and lists what every test must show.

All commands run from the repo root. `V` below stands for `.agents/skills/verify-linklog/scripts/verify.ts`, run as `bun $V up` (or the command written out). Keep `bun` out of the variable: zsh does not split `$V`, so `V="bun …"; $V` fails.

## Launch

An instance is a heavy run: the machine runs two at once. `up` takes a free slot, or exits 75 when none is free; then do not wait or retry, and report `needs heavy run at <sha>` to your coordinator. With a lease from your coordinator, run `bun scripts/slots.ts attach <id>` first and `release <id>` last. The lease fixes the ports (3400/9100 or 3410/9110); never pass port flags. Never export `LINKLOG_SLOT` yourself. Read `docs/agents/heavy-runs.md`.

To test a pull request, `bun scripts/qa-up.ts <PR>` does the next three steps in the current worktree: it checks out the PR head (the worktree must be clean), runs `bun install --frozen-lockfile`, and runs that PR's `verify.ts up`, which takes the lease. It exits 75 when no slot is free, with "needs heavy run at <sha>"; do not wait or retry. Flags for `up` go after `--`: `qa-up 85 -- --fast-retries`.

```sh
bun install --frozen-lockfile        # once per checkout; a stale node_modules fails with "Could not resolve "hono""
V up                                 # returns when the instance is usable (about 5 s)
V up --fast-retries                  # Workflow retry backoffs become 1 s (attempt counts and timeouts unchanged)
V up --ops                           # also the operations web, behind a made-up Cloudflare Access (features/operations-web.md)
V up --var BROWSER_CONCURRENCY=1     # extra Worker vars; repeat --var as needed
```

`up` starts a detached `serve` process that owns the stack, and prints:

```
READY http://127.0.0.1:3400
run: .cache/verify-linklog/<run>
accounts: demo-a@linklog.test, demo-b@linklog.test
```

Ready means usable. Migrations are applied to an empty D1, both accounts went through real sign-up, the emailed verification link and sign-in, and `GET /api/library` answers 200 with Demo A's session. The run directory holds `session.json` (ports, pid, session cookies, passwords), `state/` (D1/R2), `logs/` (`dev.log`, `dev.err.log`, `verify.log`) and `evidence/`. `.cache/verify-linklog/current` points at the newest run; pass `--run <dir>` to any command to target another.

Accounts: `demo-a@linklog.test` / `linklog-demo-a-password` (the default page and API) and `demo-b@linklog.test` / `linklog-demo-b-password`.

The UI is bundled from `src/` and the Worker from `worker/` when the instance starts, without hot reload. After you edit code, run `V down` and then `V up`. `doctor` and `run` refuse a stale instance.

## Doctor

```sh
V doctor
```

This check only reads. Run it first, and again whenever something looks off. It exits 1 if any line fails:

- `session`: the run's `session.json` exists.
- `process`: the `serve` pid is alive.
- `ports`: the UI and API listeners, and with `--ops` those of the operations web, belong to this run's process group, not to someone else's dev server.
- `qa worker`: `/api/__qa/health` answers `qa: true`, so the Worker has fixture edges and is not the paid product Worker.
- `auth`: an anonymous `/api/library` gets 401 and Demo A gets 200.
- `operations` (with `--ops`): its API answers 401 to nobody and 200 to the operator, through the real Service Binding.
- `code`: no file under `src/`, `worker/`, `migrations/`, `qa/video/` or `scripts/` changed after launch.

## Drive

A journey is a TypeScript file that default-exports an async function. `V run <file>` opens Chromium already signed in as Demo A, calls the function, records the result, and exits 1 on any failed check.

```sh
V run .agents/skills/verify-linklog/journeys/add-link.ts            # proven reference journey; runs headless (only the owner makes it headed)
```

Write a new journey next to `add-link.ts` and copy its shape. Shared steps live in `scripts/helpers.ts` (see "Journey helpers"). The context it receives (types in `scripts/journey.ts`):

| Field | Use |
|---|---|
| `page` | Playwright page signed in as Demo A, already on the library |
| `api.get(path)`, `api.send(method, path, body)`, `api.ensure(path, body)`, `api.library()`, `api.link(url)` | Worker API as Demo A, through the UI proxy. Paths omit `/api`. Writes send JSON and a trusted `Origin` |
| `pageAs(1)`, `apiAs(1)` | Demo B, in its own browser context, for isolation checks |
| `ops.url`, `ops.pageAs()`, `ops.api` | The operations web of an instance started with `--ops`: its address, a page and an API client of the operator |
| `fixture(name, path)` | A fixture URL unique to this journey run, such as `https://article.qa.example/add-link-032946/one`. Reruns never dedupe into older links |
| `step(text)` | Starts a step. Its millisecond offset into `video.webm` goes in the report |
| `check(name, fn, { timeout })` | Polls `fn` until it returns something truthy and returns that value. The default timeout is 15 s. A failure stops the journey and saves `failed.png` |
| `shot(name)`, `aria(name)`, `note(name, data)` | Save a screenshot, an ARIA snapshot or JSON to the evidence directory |

Driving rules:

- Locate by role and accessible name, such as `getByRole("button", { name: "Add link" })`, `getByRole("dialog", { name: "Commands" })` or `getByRole("tab", { name: "Content" })`. Use visible text only for link titles. Never use CSS classes or coordinates.
- Make every claim a `check`, and assert both the UI and the API. The UI polls the library, so it can trail the API by a second or two. Check the API first, then check the UI with a polling `check`.
- Wrangler doesn't fire cron locally. `scripts/dev.ts` fires it every `LINKLOG_RECOVERY_MS` (30 s by default), not on production's schedule. A `check` that waits for cron work needs a timeout above that interval, such as 45 s, not the 15 s default.
- Extraction is asynchronous. Wait for `!link.processing` plus the end state you expect (`status`, `content_state`, `attention_kind`), not for a fixed delay.
- One instance is shared: every journey run on it, and the owner testing by hand afterwards, sees what earlier journeys left. Build URLs with `fixture()` and match your own links and batches, never library-wide counts or the first `Auto-tag` row; when you need an empty library, `down` and `up` first. End a journey only after the jobs it started finished or were cancelled. A row's title changes when its preview arrives and the list re-renders, so click a row by title only after that title is in the API. A journey that fails only after other journeys ran is order-dependent: rerun it on a fresh `up` to confirm, then fix its locators.
- Pick fixtures by behavior. `README.md` in `qa/video/` has the catalog, and `about` on each entry in `qa/video/fixtures.ts` says what it does. Examples: `article` (preview and content right away), `gone` (404), `down` (503 every time), `flaky` (503 once, then OK), `login-wall`, `pdf`, `blocked`, `nowhere` (DNS miss) and `article-yes` (content with a `jev:yes` marker, so fixture Jev applies tags).
- Assert a formatted value (a cost, a count, a duration) as a number through `api` first. When the rendered text matters, read its formatter and match every form it can print with an anchored pattern: `<$0.0001` contains `$0.00`. Seed values at production magnitude, so the formatter shows what users see.

The feature map in `features/README.md` lists every user-facing feature with its entry points, handles and end states. Read the feature's file before you write its journey.

The Browser view needs the extension, which this harness doesn't load. A journey drives it through a scripted stand-in for the extension bridge, injected with `page.addInitScript` (see `journeys/bulk-open.ts` and `journeys/extension-version.ts`). CI (`.github/workflows/browser-journeys.yml`) runs every journey that imports `@linklog/browser-protocol` on PRs that touch the extension, the protocol or the Browser view, so such a journey must pass on a fresh instance and must not reach the internet (answer outside hosts with `page.route`):

- A fake of the current extension answers `hello` with `PROTOCOL_VERSION` imported from `@linklog/browser-protocol`, never a literal: a stale number puts the page on the update screen and every connected check fails. The init script runs in the page and can't import, so the journey hands the number over through `sessionStorage` before reloading. A fake of an old release takes its handshake and payload shapes from that release's tag (`git show extension-v<version>:packages/browser-protocol/src/browser.ts`), never from memory or the current types.
- Answer each command the connected view sends with the result shape its type in `packages/browser-protocol` declares (`previews` needs `{ previews: [] }`, `pending` needs `{ requests: [] }`). A bare `{}` where a list is expected crashes the page once a tab is listed.
- To prove something never renders, record `[data-tab-id]` rows with a `MutationObserver` started at `DOMContentLoaded`; sampling misses a one-frame flash. Also check that the fake sent its stimulus, so the negative check can't pass without it.

## Evidence

Each `run` writes to `.cache/verify-linklog/<run>/evidence/<journey>-<time>/`:

- `report.json`: status, steps with video offsets, every check with its duration and error, and the artifact list.
- `video.webm`: the whole session, including the action and the state that followed. Another account's page is saved as `video-<n>.webm`.
- `*.png`, `*.aria.yml` and `*.json` from `shot`, `aria` and `note`, plus `failed.png` on failure.

Proof standards:

- Drive the real user path: the dialog, the keyboard shortcut or the paste. A test-only route or a direct API write proves nothing about the UI. Use `api` for setup the feature under test doesn't own, and for reading state back.
- Capture the action and the state it produced, not only the final screen. Confirm a mutation from a second view, such as a reload or the API, as `add-link.ts` does.
- Check side effects alongside the visible UI: stored content (`GET /links/:id/content`), jobs (`GET /batches/:id`), tags and scores (`api.library()`).
- The browser loads Inter from Google Fonts, the one outside host a page needs. If it does not answer, the run prints a notice and uses the fallback font (`scripts/qa-offline.ts`), so `goto` does not hang; don't judge text widths from that run.
- Fixtures replace only the external systems: DNS, sites, Browser Rendering and Jev. D1, R2, Queues, Workflows, auth and email run for real on the local runtime.
- A negative check ("never renders", "is ignored") needs proof that the page received the stimulus in the state under test. Before trusting it, make the guard fail on purpose and confirm the check turns red. When porting a test that caught a broken guard, rerun that same broken version against the port.
- When you report, give the evidence path, the PASS/FAIL line, and the features or entry points you did not cover.

### Before and after for a PR

To show a change fixes something, run the same journey on `origin/main` and on the branch:
1. `git worktree add ../<slug>-before origin/main`, copy the journey into its `journeys/`, `bun install --frozen-lockfile` there.
2. In that worktree, `bun $V up`, then `bun $V run <journey>`, then `bun $V down`. A failing check on `main` is the "before" evidence. One lease runs one stack at a time, so finish and `down` the "before" instance before you start the branch one.
3. Run it on the branch the same way, then `git worktree remove ../<slug>-before`.

PR screenshots live on an orphan branch, never on `main`: `git worktree add --orphan -b <ticket>-evidence <dir>`, files under `<ticket>/before/` and `<ticket>/after/`, linked as `https://raw.githubusercontent.com/<owner>/<repo>/<ticket>-evidence/<ticket>/<file>`. Pushing it creates a remote branch; say so in the PR.

## How to test each thing

Pick the tool by what the change touches. Do not write a throwaway Playwright script: if no journey covers the feature, commit one.

| Thing | Test it with |
|---|---|
| Web UI or API | A repo journey in `journeys/`, found through `features/README.md`, run on the instance `qa-up <PR>` started. If none covers the feature, write a new journey next to `add-link.ts` and commit it with the PR, so the next worker reuses it. |
| Chrome extension | `bun run test:browser` for the real extension (read `docs/agents/browser-extension-testing.md` first). For the web app's side of the Browser view, a journey with the faked bridge: `installExtensionBridge` and `connectExtension`, as in `bulk-open.ts`. |
| Store listing or production | ego-lite (the `ego-browser` skill) with the owner's logged-in session, from the `desktop` pool (`bun scripts/slots.ts request --kind desktop`). Only when the ticket or the owner asks for it. |
| Visual change | `break`, then `interface-review`, at 1280, 390 and 320 px. `widthSweep` captures and checks those three widths. |
| Recheck after a fix | `bun scripts/qa-recheck.ts <PR> --lease <id>`: reruns the first pass's journey(s) and criteria with no agent, and posts the verdict. Use it only when the fix didn't change the UI the journey covers (a new control, a new state or a moved layout needs new evidence). Otherwise it is a normal QA pass. See "Recheck by script". |
| Bug | `diagnosing-bugs` to reproduce it and find the cause (`triage-production` first when it happened in production), then the journey that fails before the fix and passes after ("Before and after for a PR"). |

Always required, whatever the thing is:

1. **Evidence per acceptance criterion.** Each criterion of the ticket has a result and at least one file that shows it. A criterion you did not test is written down as "not covered", with the reason, so nobody reads silence as a pass.
2. **The width sweep** for any UI change: 1280, 390 and 320 px, with no horizontal overflow. `widthSweep` does it and keeps a capture at each width.
3. **Look at your own captures.** Open every screenshot you will publish, and a few frames of each video, before you publish them. A green check next to a capture of a blank page or a half-drawn dialog proves nothing.

### Publish the evidence

1. Write `criteria.json` in the evidence dir (the folder a journey run printed as `evidence:`). The header of `scripts/qa-publish.ts` shows its shape: one entry per criterion with `criterion`, `result` (`pass`, `fail` or `not covered`), `evidence` (file names in that folder) and an optional `note`. Put text evidence (ARIA snapshots, JSON) in the note.
2. `bun scripts/qa-publish.ts <evidence-dir> <PR> --dry-run` validates it and prints the plan and the comment. Read it.
3. Run it again without `--dry-run`. It converts each webm to mp4 and gif with ffmpeg, uploads the images with `gh pr-image` (it takes images, not video, so the gif is what the comment shows) and posts one comment, criterion by criterion.

A real publish also records the first pass for `qa-recheck`: the journey(s) that ran (from `report.json`; pass `--journey <file>` for each when one pass ran several) and a copy of `criteria.json`, in `~/.linklog/qa/<PR>/` (`LINKLOG_QA_DIR`). A criterion may carry `"journey": "add-link"` (the file name without `.ts`) to name the journey that proves it; without one it depends on every journey. Commit every journey you write, so the PR head has it.

Never use `screencapture`, or any capture of the whole screen: it records the owner's other windows. Capture with `shot`, `page.screenshot` or the journey's video. `qa-publish` takes only files that resolve inside the evidence dir, and refuses absolute paths, `..` and symlinks that lead out.

### Recheck by script

After Eng fixes what the first pass reported, do not start another QA agent when the journey already covers the claim. `qa-recheck` reruns it:

```sh
bun scripts/qa-recheck.ts <PR> --lease <id> [--dry-run]   # lease: from your coordinator, like any heavy run
```

It finds the first pass's journeys and criteria by PR number (no record: exit 1, "no first pass recorded; run a normal QA pass"; no `--lease`: exit 75, nothing started). With the lease it runs `attach`, `qa-up`, each journey, `qa-publish` and `down`, then `release`, even when a step fails. A covered criterion passes when the journey(s) behind it pass; "not covered" stays as the first pass wrote it. The comment starts with `Verdict: **passes**`, `**does not pass**` or `**needs a QA pass**` (the script exits 1 for the last two). `--dry-run` runs the same but prints the comment instead of posting it.

A criterion QA failed while its journey passed (a visual bug no check asserts) cannot be rechecked by script: it comes back "not covered" with the verdict "needs a QA pass". So before handing a visual bug to Eng, put its check in the journey (`widthSweep`, an `expect`), so the recheck can see it fail and pass.

Run a normal QA pass instead when the fix changed what the journey looks at: a new control or state, a moved layout, a changed copy. A script cannot write new criteria or journeys.

### Journey helpers

`scripts/helpers.ts`, imported as `from "../scripts/helpers"`:

- `widthSweep(ctx, name)` resizes to 1280, 390 and 320, calls `settle`, saves `<name>-<width>.png`, and fails a check named "no horizontal overflow at N px" when the document is wider than the viewport. The measurement and the offending elements go to `<name>-<width>-overflow.json`. It restores the viewport.
- `settle(page)` waits for animations to finish, so a dialog that is closing or a drawer that is sliding in is not in the next capture or measurement. Use it instead of `waitForTimeout`.
- `installExtensionBridge(page, fakeBridge)` injects a fake extension and answers GitHub's release lookup offline. `connectExtension(page, { protocol: PROTOCOL_VERSION, ... })` checks the page is signed in as Demo A, hands the fake its mode and reloads; `{ openBrowser: true }` also opens the Browser view, and `null` means no extension. Keep importing `PROTOCOL_VERSION` in the journey: CI selects journeys by that import.

`scripts/slack.ts`: call `answerSlackAuthorize(page, identity)` (or `"cancel"`) before a click on **Add to Slack**. It answers `/api/slack/install` itself, because Playwright does not call a route handler for a redirected request: a route on the outside host a redirect leads to never runs, and the browser goes there for real. Every journey's browser also has slack.com blocked (`blockHosts` in `scripts/qa-offline.ts`), so a missing answer fails at once with `ERR_NAME_NOT_RESOLVED`.

## Cleanup

```sh
V down                 # or: V down --run .cache/verify-linklog/<run>
```

`down` sends SIGTERM to `serve`, which stops `scripts/dev.ts`, Wrangler, workerd and the UI server. It then stops whatever is left in the run's process group, sending SIGTERM and then SIGKILL after 5 s. It never kills processes by name or touches other listeners. It then deletes `session.json`, `state/`, the generated Wrangler config and `.wrangler/`, which hold live session tokens and sign-in links. It keeps `evidence/` and `logs/`. Run `down` after every attempt, including failed ones. A failed `up` already cleans up its own processes and leaves `logs/` for diagnosis.

As a safety net, `serve` also stops its process group on its own about 10 s after the UI or API port stops listening, or after `session.json` or the worktree is deleted. It logs the reason in `logs/verify.log`. That does not replace `down`, which also deletes the instance state.

## Isolation

Each `up` uses the ports of its slot, its own D1/R2 under the run directory, and its own process group. Several instances can therefore run side by side, and none of them touches `.wrangler/state`, `bun run dev` (3000/8787), `bun run demo` (3100/8800), the QA video harness (3300/8990) or browser tests (3010/8790). One lease runs one instance at a time. Don't drive an instance whose `doctor` fails, and don't drive one you didn't start.

## Outside this harness

- **Chrome extension (Browser view):** the extension surface has its own real-Chromium harness, `bun run test:browser` (`tests/browser/`). It covers isolated ports and profiles and the fixture Jev provider. Read `docs/agents/browser-extension-testing.md` before running it or judging a failure. A failing privacy check (sign-out forget, account isolation) is a finding, never a flake to rerun. It runs the whole checkout and loads `tests/browser/` when it starts: commit every edit, product code and `tests/browser/` alike, before launching, and report each result with the SHA it ran on.
- **Real sites, YouTube, social posts and Workers AI OCR:** these adapters are not fixtured, so their hosts read as unreachable here. `bun run demo` runs the product Worker on 3100/8800 with real DNS and preview fetches but local-only bindings. `bun run demo:connected` adds real Browser Rendering and AI, which needs `wrangler login` and may cost money. Neither has a doctor or evidence capture, so say which one you used when you report.
- **Narrated QA videos:** `bun qa/video/run.ts` (see `qa/video/README.md`).
