# Linklog verification map

This directory is the maintained source for verifying Linklog's user-facing web behavior. Read this index before driving the app, then use the matching feature file as the recipe for a journey.

## Baseline preconditions

- `V up` started the instance, and `V doctor` passes all six lines. `V` is `bun .agents/skills/verify-linklog/scripts/verify.ts`, run from the repo root.
- The instance was launched after your last code edit. `doctor` checks this.
- Demo A (`demo-a@linklog.test`) and Demo B (`demo-b@linklog.test`) exist and are verified. Both libraries start empty, with no tags or lenses.
- External services are fixtures. Save only `fixture(name, path)` URLs. Any other host reads as unreachable.

## Driving conventions

- One journey file per proof, run with `V run <file>`. Start from `journeys/add-link.ts`.
- Use roles and accessible names. The handles quoted in each feature file come from `src/components/`.
- Wait on state with `check`, never with a fixed sleep.
- Shortcuts use `ControlOrMeta`, as in `page.keyboard.press("ControlOrMeta+K")`. The app accepts either modifier.

## Proof and skip reporting

- Capture the user action and the resulting state. `video.webm` covers the action. Add a `shot` or `aria` of the end state, and read the stored value back through `api`.
- Prove a mutation from a second view, either a reload or the API.
- Record which entry point each journey used. Don't report an entry point as verified when you exercised the feature through a different one.
- Report an unreachable path with the attempted step, the failing check from `report.json`, and the unmet precondition.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs, one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify.ts` starts with `Preconditions:`, then pairs each user action with the Playwright call and the observable result.
4. `Gotchas` lists traps that can waste or invalidate a run.

## Features

- [Add links](./add-link.md) covers the ⌘K palette's links page (Add link button, paste and drop), multi-URL import, tags at save, and duplicates. Proven by `journeys/add-link.ts`.
- [Search and filter](./search-filter.md) covers search, the Filter menu (context, tags, domains), Untagged, and clearing.
- [Tags and auto-tag](./tags-autotag.md) covers creating and editing tags, manual tags, selection-bar Auto-tag with fixture Jev, and lenses. A lens on a page far over the Jev text cap is proven by `journeys/long-page-lens.ts`.
- [Needs attention and Activity](./needs-attention.md) covers failed previews and content, Retry, Use preview, Dismiss, the Activity sheet (including how its rows lay out, with Autogroup chips and the token tooltip) and cancelling. Activity rows are proven by `journeys/activity-autogroup.ts`.
- [Accounts and privacy](./accounts.md) covers sign-in, sign-out, sign-up with emailed verification, magic link, password reset, and library isolation between accounts.
- [Bulk open](./bulk-open.md) covers the bulk `Open` action (toolbar, palette, drawer and `O` key): gating on the extension's connection and capability, opening background tabs, partial failure, and retry safety. Only its missing-extension state is proven live here; the rest uses a scripted stand-in for the extension bridge (see the file's own caveats).
- Write replies and counts (FAC-600): a write answers with the rows it touched (`links`, `removed`, and `tags`, `lenses` or `batches` when it changed them) when the request sends `x-linklog-patch: 1`, which the web app does; without it the Worker answers with the whole library. The sidebar, the rail, the tag menu and the lens header read `GET /api/counts` (all, untagged, needs attention, links per tag, results per lens verdict) for the whole library, and a write makes them read it again. Proven by `journeys/write-patches.ts` (launch with `--fast-retries`): reply shape and size, counts after Dismiss, tag and delete with no reload, no `GET /api/library`, and the counts equal to the library's real totals.
- Lean polling (FAC-600 slice 2): while work is in flight (a link processing or a batch with active jobs) the page asks `GET /api/batches?active&ids=<batches it holds as active>` every 1.8 s (the active batches in the library's shape, about 150 bytes revalidated) and never `GET /api/library`; a batch it has never listed reads the library once. A poll of a batch's jobs (`GET /api/batches/:id`) that sees a job settle reads that job's link with `GET /api/links?ids=` (up to 100 per request) and the counts again, before the row leaves "In progress…". `GET /library`, `/counts`, `/batches?active` and `/batches/:id` answer an `ETag` with `Cache-Control: private, no-cache` and a 304 with no body to the same `If-None-Match`. Proven by `journeys/lean-polling.ts`: no `/api/library` while an auto-tag batch of 5 runs, answers under 5 KB, links read by id, counts read at most once per settle, the tag's sidebar count equal to `/api/counts`, and a 304. `journeys/row-settle.ts` still proves a row never shows neither state.
- [Bulk delete](./bulk-delete.md) covers deleting selected links from the `⌘K` palette and the mobile drawer: the confirmation, cleanup of content and tag assignments with tags kept, jobs still processing a deleted link cancelled and kept in Activity as "Cancelled: link deleted", and cross-account ids ignored. Proven by `journeys/bulk-delete.ts`.
- [Settings and API keys](./settings-api-keys.md) covers opening Settings from the user menu, the Account section, and creating, listing, revoking, enabling and deleting API keys. Proven by `journeys/api-keys-settings.ts`, `journeys/api-keys-revoked-section.ts` and `journeys/api-keys-gate-fixes.ts` (the lk_ prefix, a renamed key in Usage, the shared writes budget on key routes).
- Slack connections (FAC-321 server, FAC-322 Settings › Slack) cover adding Linklog to Slack, the `?slack=` result, and picking channels. Settings › Slack has an **Add to Slack** link to `/api/slack/install`, one block per workspace with a checkbox per channel and the `/invite @Linklog` hint, toasts for the outcomes (`connected`, `invalid`, `taken`, `failed`, `denied`, removed from the address after showing), and **Connect again** for a `409 slack-reconnect`. Each workspace has a **Disconnect** button with a confirmation (Cancel sends nothing); an answer of already disconnected, from a stale list, refreshes it, and a `409 slack-reconnect` offers **Connect again**. The QA Worker fakes slack.com's Web API (`qa/video/fake-slack.ts`); `scripts/slack.ts` answers Slack's authorize page in the browser (`answerSlackAuthorize`). Proven by `journeys/slack-connect.ts` (the API path) `journeys/slack-settings.ts` (connect and channels in the Settings UI) and `journeys/slack-settings-disconnect.ts` (connect, a saved message, Usage and Disconnect). Messages Slack delivers to `POST /api/slack/events` (signed with `qa/video/slack-events.ts`, also a CLI) land in the author's library: Activity shows `Extract context · Slack · <workspace>` and Settings › Usage a `Slack: <workspace>` row. Proven by `journeys/slack-messages.ts`. Importing a channel's past messages (FAC-323): an allowed channel's row offers **Import earlier links**; while it runs, the row shows messages read and Links found (polled every 3 s, also after leaving and coming back), a note that it can take a while, **Cancel**, and the action disabled; then `Import cancelled · N Links`, `Imported N Links from #channel` (no action), or Slack's refusal in plain words with the action again. The fake history (`FAKE_HISTORY` in `qa/video/fake-slack.ts`) has 33 messages in #read-later, 15 per page a minute apart; a team id with `RATELIMITED` gets a 429 per page, one with `REVOKED` gets `token_revoked` after the first page. Imported Links keep their Slack message time. Proven by `journeys/slack-import.ts` (the API path and the library order), `journeys/slack-import-stop.ts` (Cancel, resume, a refusal) and `journeys/slack-import-settings.ts` (the Settings row at 1280, 390 and 320 px). Each takes 3 to 4 minutes and needs a fresh instance.
- Public API submit (`POST /api/v1/links` with a Bearer API key): 202 results, Duplicates, 401s, a key refused on private routes, the Activity label `Extract context · API · <key name>` and cancelling the batch. Proven by `journeys/api-submit-activity.ts` (launch with `--var BROWSER_CONCURRENCY=1`).
- Extension version prompts. Entry point: sidebar **Browser**. Handles: heading "Connect the Linklog extension" or "Update the Linklog extension", link "Add to Chrome" (the Chrome Web Store item), link "Download extension <expected>" (GitHub), link "install guide", banner link "GitHub release". The GitHub links point at the expected version's release, or at the latest release when GitHub answers 404 for it (the journey answers api.github.com with `page.route`). End states: no extension shows the store button plus the GitHub alternative; an extension on another protocol is blocked with both versions named, the store-updates-itself note and the GitHub steps, and its old-shape events ignored; an older one on the same protocol shows the tabs plus the update banner (Chrome updates within a day, GitHub release to update now); the expected version shows no banner. Proven by `journeys/extension-version.ts` with a scripted stand-in for the extension bridge, not the real extension.
- [Link side panel resize](./inspector-resize.md) covers dragging the inspector's left edge on windows of at least 1100 px: the 320 px minimum and `min(720 px, 60% of the window)` maximum, the width kept on the next link and after a reload, the double-click reset to 400 px, and the drawer with no handle under 1100 px. Proven by `journeys/inspector-resize-limits.ts`.
- [Navigation sidebar and icon rail](./sidebar-resize.md) covers dragging the sidebar's edge between 168 and 216 px, collapsing to the 48 px rail below 120 px, expanding it again (toggle, ⌘\, Enter, drag), the rail's icons and tooltips, the 1 px/3 px handle with a 9 px grab area, the 200 ms width transition, tooltips on truncated labels, and the unchanged phone Sheet. Proven by `journeys/sidebar-resize.ts`.

Not mapped here: the Browser view and the rest of the Chrome extension (`bun run test:browser`), Usage, the inspector's Links and Analysis tabs, transcript upload, and YouTube and social adapters, which have no fixtures.
