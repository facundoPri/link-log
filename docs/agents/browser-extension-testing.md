# Test the extension from the current worktree

Use this procedure when a change touches Browser, the extension, or the shared
browser protocol. Build and run the app and extension from the same worktree.
An extension installed from `main` does not verify a feature worktree.

## Use the worktree launcher

On macOS, run these commands from the checkout that owns the change:

```sh
bun run extension:ego up
bun run extension:ego status
bun run extension:ego down
bun run extension:ego:clean
```

`up` rebuilds `apps/extension/dist` and starts Ego Lite with that extension,
an isolated profile, and a browser service named from the worktree path.
Repeat `up` after edits. It stops its previous browser and rebuilds before
starting again, so the extension background and content scripts reload together.

Complete Ego's onboarding once in the isolated window. If onboarding is pending,
the command exits with an error and keeps the window available. After completing
onboarding, run `status` to verify installation. An unsupported `--load-extension`
also fails verification; do not treat an opened window as a successful install.

To open this worktree's already-running app, set its URL:

```sh
LINKLOG_URL=http://127.0.0.1:3400 bun run extension:ego up
```

The launcher does not start the app or sign in. Use the isolated app setup from
`verify-linklog` separately. An enabled extension is not proof of the Browser
handshake or a feature result.

Use the named service printed by `up` for subsequent browser automation:

```sh
ego-browser --ego-server-name=<printed-service> nodejs -e 'console.log(await listTaskSpaces())'
```

`status` checks source and build hashes, then verifies the loaded absolute path
and enabled state through `chrome://extensions`. It saves installation evidence
to `.cache/ego-extension/verification.json`. Use the same build environment
variables when running `up` and `status`.

`down` stops only the browser whose executable, profile, and service match the
worktree receipt. It preserves the profile for reuse. `clean` also removes that
QA profile; onboarding is required again afterward. Both commands preserve the
extension build, receipts, screenshots, other worktrees, and personal profiles.
Cleanup refuses a browser with another task space or a space under user control.

The default executable is `/Applications/ego lite.app/Contents/MacOS/ego lite`.
Set `EGO_LITE_BINARY` if Ego is installed elsewhere. Unset `LINKLOG_EXTENSION_OUT`;
the launcher always builds the owning worktree's `apps/extension/dist`.

## Load into an existing browser manually

Use the manual steps below only when you need to use an existing Ego window.
The automated launcher uses its own window and does not modify that installation.

## Build the worktree extension

Run these commands from the checkout that owns the change:

```sh
git rev-parse --show-toplevel
git branch --show-current
git rev-parse HEAD
git status --short
bun install --frozen-lockfile
bun run extension:build
```

Load the absolute `<worktree>/apps/extension/dist` directory. Do not load
`apps/extension/src`, a release ZIP, another worktree's `dist`, or a copy in a
shared temporary directory. Record any `LINKLOG_ORIGINS` and `LINKLOG_UI_PORT`
overrides used for the build. Localhost and 127.0.0.1 bridges support any port;
the UI port controls the extension's **Open Linklog** destination.

## Load it in Ego Lite

1. Read the `ego-browser` skill and run `ego-browser skill` for the installed guide.
2. Create one task space for this QA session. Give parallel sessions their own
   spaces. Keep ownership of extension loading and reloading with one session.
3. Open `chrome://extensions` and enable **Developer mode**.
4. Click **Load unpacked** and select the absolute worktree `dist` directory.
   If a native chooser or permission prompt cannot be handled through the
   supported browser API, hand control to the user. Do not bypass the prompt.
5. Open the extension's **Details**. Verify its source path, ID, enabled state,
   and errors. The version number alone is insufficient; different worktrees
   can produce the same version. Do not disable unrelated extensions.
6. Open this worktree's Linklog instance in the same browser window as the QA
   tabs. Complete Connect and verify Browser actually lists those tabs. Keep
   test tabs separate from personal tabs; the extension operates on a window.

If another Linklog build can answer the same bridge in that window, use a
dedicated QA browser/window and ensure only the intended Linklog build is
active there before proceeding. Preserve other sessions' installations.

## Rebuild and reload after edits

After changing extension code, the shared protocol, or build configuration:

1. Run `bun run extension:build` in the owning worktree. A successful watch
   rebuild also updates `dist`, but does not reload the installed extension.
2. Reload that exact extension in `chrome://extensions`.
3. Reload the Linklog page so it gets the current bridge content script, then
   reconnect Browser. If app code changed, restart/rebuild the owning app too.
4. Verify the extension path and Browser handshake again before retesting.

Reloading the extension resets its session storage and can discard lens results
and browser-session state. Recreate the test setup after reload. Reloading only
the Linklog page does not update the extension background worker.

## Verify the behavior

Run `bun run test:browser` from the worktree for the existing isolated Chromium
extension integration checks. It writes its evidence to `.cache/browser-validation/`;
only `LINKLOG_BROWSER_EVIDENCE=docs/browser-validation` rewrites the committed evidence. Use the `verify-linklog` skill for isolated web
UI/API proof; that harness does not install or verify the Ego Lite extension.

`test:browser` takes about 11 minutes; run it in the background and wait on its
exit, not on `sleep`. It is a heavy run: the script is `slots.ts exec --kind
test-browser`, which takes a slot (at most two heavy runs at once) and gives the
run that slot's ports, 3010/8790/3099/3098 or 3020/8890/3097/3096. Do not set
`TEST_*_PORT`. With no free slot it exits 75 before starting anything: do not wait or retry,
report `needs heavy run at <sha>` to your coordinator. With a lease from your
coordinator, `attach` it in the worktree first and see `docs/agents/heavy-runs.md`.
It never runs headed unless the owner set `LINKLOG_HEADED_OK=1`; agents never do.
It uses Playwright's Chromium: install it once with
`bunx playwright-core install chromium`, or set `CHROME_PATH` to another
Chromium binary. If a port of your slot is held by a run outside the slots, it
stops and names the listener pids: report them, never kill another run, and stop
only your own (its background task). `LINKLOG_BROWSER_ONLY=sleeping` runs only
the native Sleeping-tab lane (about 5 minutes), `=settings` only the check
of Settings over the Browser view (about a minute), and `=stop` only the "Stop
reading tabs" check (about half a minute). When that check fails, its detail is
the step, the kind of failure and yes/no or number states of the extension and
both pages (`tests/browser/diagnosis.ts`): never what a page or the storage holds.
`=commands` runs only the Commands palette and the keys that act on selected tabs
(about a minute), and `=queue` only the 450-tab Load content queue (5 to 8 minutes).
The full run still makes both checks.
`=plan` turns plan limits on and runs only a lens that reaches one (about two
minutes); every other run has them off.

The app's CSS imports Inter from Google Fonts, and a page's `load` waits for it.
When the machine has no route to that host, every `goto` used to time out at
30 s. Each QA browser now asks the host first (`scripts/qa-offline.ts`); if it does
not answer in 3 s, that browser refuses the font hosts, renders the fallback
font and says so on stderr. With a network nothing changes. Set
`LINKLOG_QA_OFFLINE=1` for a connection that comes and goes. Don't judge text
widths from a run that printed that notice. Both QA harnesses also turn off
Wrangler's update check and telemetry: offline, each kept a finished `wrangler`
command from exiting, and the run ended in "API did not start".

A check that fails once may be timing-flaky. Compare it with the committed
`docs/browser-validation/run.md`. If it passed there and your branch doesn't touch
its area, rerun the suite once before treating it as a regression. The rerun
deletes the evidence folder, so copy the first run's report and screenshots
elsewhere before rerunning. Name the
flaky check in your report. A failing privacy check is the exception: sign-out forget,
account isolation, or data left in another account's scope. That failure is a
finding to explain, never a flake to rerun.
For an Ego Lite check, connect the actual extension to the owning worktree's
isolated app and drive the feature through its UI.

For bulk open, verify selected URLs open as real tabs in the intended window,
unavailable/disconnected behavior, partial failures, and existing selection
actions. Record the actual tab URLs/count before and after the action. State
which cases use fixtures or mocks and which use the real extension.

## Keep evidence tied to the build

Store the following in the worktree's QA report:

- Worktree absolute path, branch, HEAD, and dirty source state.
- Build command, build time, configured origins, and app URL/ports.
- Absolute loaded `dist` path, enabled extension ID, and browser version.
- SHA-256 hashes of the generated manifest and JavaScript files used in the run.
- Reload/reconnect time, screenshots of extension identity and Browser connection,
  and feature results with before/after state.
- Checks that passed, failures, and cases not exercised.

Hash the loaded files immediately before the run and compare them afterward.
If source or generated files changed during the run, rebuild, reload, reconnect,
and repeat affected checks. Do not report evidence from an older build as proof
of the final code.

At cleanup, stop only the isolated app you started and close only your task
space's test pages. Leave another session's app, extension, and pages alone.
