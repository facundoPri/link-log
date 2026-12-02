# Needs attention and Activity

When a link's preview or content fails for good (after its retries), the link is flagged and listed under Needs attention with a plain reason. From there the user can Retry only the failed step, use the preview's metadata as content, or Dismiss the flag. Transient failures that recover, cancelled jobs, and failed re-extractions that keep earlier content are never flagged. The Activity sheet shows batches and jobs in progress, the current step and attempt, and lets the user cancel a batch or a single job. Each finished job row reads title (or URL), `NN tok` and a verdict chip, and must stay inside its card at every width.

## Sub-features

- `attention-flag` flags permanent preview failures (404, PDF, blocked, unreachable) and content failures (login wall, empty) with a reason.
- `attention-recover` keeps a transient failure that recovers on retry (`flaky`) out of the list.
- `attention-retry` reruns only the failed step and clears the flag on success.
- `attention-use-preview` stores the preview's title and description as content.
- `attention-dismiss` removes the flag without changing anything else.
- `activity-progress` shows batches, the current step and attempts in the `Activity` sheet.
- `activity-cancel` cancels a batch (`Cancel batch`) or one job. The job ends Cancelled and no flag is set. `Cancel batch` skips a job whose provider call is running; only that job's own `Cancel`, inside the expanded batch, interrupts the call (`DELETE /jobs/:id`).
- `activity-rows` the rows of an expanded run: the title (the URL when the title is empty or blank), `NN tok` with its tooltip (`<model> · <time>`), and a verdict chip with the answer and its `%`. An Autogroup chip names the group (`Quarterly-planning-…`, `Cooking`, or `Don't group` for the `other` answer), never `p:<uuid>`, `g:<id>` or `none`. A chip that doesn't fit is cut with an ellipsis and keeps its `%`. A failed job shows its title, an error icon and the error text, with no chip. With no runs the sheet reads `Nothing yet. Select links to extract context, auto-tag or apply a lens.`

## How to get to it (user POV)

- The sidebar `Needs attention` button with its count. It only appears while at least one link is flagged.
- A flagged row's inline `Retry`, `Use preview` (when metadata is usable) and `Dismiss` buttons.
- A row's `Link actions` menu, which offers retry and extract.
- The sidebar footer `Activity` button. While a batch runs, it shows the batch label instead.

## Driving it with verify.ts

Preconditions:

- The baseline from `README.md`. Launch with `V up --fast-retries` so transient failures settle in seconds. Product timing otherwise takes up to a minute.
- Fixtures: `gone` (404), `down` (503 every time), `flaky` (503 once, then OK), `login-wall` (the content is a login page), `pdf` (not HTML) and `nowhere` (DNS miss).

- **Flag.** Save `fixture("gone", "x")` through the dialog. Wait until `api.link(url)` has `!processing` and `attention_kind === "preview"`. The sidebar shows `Needs attention 1`, and the row shows a reason with `Retry` and `Dismiss`.
- **Recover.** Save `fixture("flaky", "x")`. It ends with `status === "ready"` and `attention_kind === null`, and it never appears under `Needs attention`. Use `check` until settled, then assert the flag is absent.
- **Content failure.** Save `fixture("login-wall", "x")`. Content never stores the login text, and `api.get(\`/links/${id}/content\`)` does not contain `Password`. The row shows that metadata is available as content (`Metadata available as content`), or it is flagged `content`.
- **Retry.** On a flagged row, click `Retry`. Only the failed step reruns, and the row stays listed until that step succeeds. A `down` link stays flagged after the retry.
- **Use preview.** On a content-flagged row with usable metadata, click `Use preview`. `content_source === "preview"` and the flag clears.
- **Dismiss.** Click `Dismiss`. `attention_kind === null`, while `content_state` or `status` keep their failed values. The `Needs attention` count drops.
- **Activity.** Click `Activity`. The sheet titled `Activity` lists the batch with each job's step, such as `Waiting to extract content` (stored as `Waiting for Browser slot`). Use `page.locator("button button").count() === 0` to confirm the markup is valid.
- **Cancel.** With `fixture("pool", …)` links queued behind the Browser pool (launch with `--var BROWSER_CONCURRENCY=1`), click `Cancel batch`. The cancelled jobs show `Cancelled`, and no cancelled link gains content or a flag. Use `check` repeatedly over a window of about 15 s. To interrupt a running provider call, save a `fixture("browser-hang", …)` link, wait for its `browser-markdown` usage event to read `started` (`GET /usage`), expand the newest `Extract context` batch and click the job's `Cancel`.
- **Activity rows (Autogroup, FAC-559).** The extension isn't loaded, so send what it sends: `const { libraryId } = await api.get("/browser/catalog")`, then `api.send("POST", "/browser/evaluations", { requestId, libraryId, sessionId, kind: "autogroup", catalogVersion: "v1", destinations: [{ key: "p:<uuid>", name, description }, { key: "g:local-1", name, description }], targets: [{ targetKey, url, title, capture }] })`, with `capture = { source: "dom", capturedAt, completeness: "complete", reasons: [], facts: [], description: "", siteName: "", markdown: "# Tab\n\njev:group=<destination name>" }`. The fixture Jev reads the marker: `jev:group=<name>` picks that group, `jev:choice=other` the `Don't group` answer, `jev:fail` fails the job. Wait for the batch in `api.library()` to read `active === 0`, then click `Activity` and expand `Autogroup · open tabs`. Seed long and empty titles, a blank (`"   "`) title, a title with no spaces, a long group name, and 30 targets, and assert in the page: no element's `getBoundingClientRect().right` beyond the expanded card (`[data-slot="collapsible-content"]`), `dialog.scrollWidth - dialog.clientWidth <= 0`, each chip (`[data-variant="secondary"]`) keeps its `%` inside itself, and no `\b[pg]:[\w-]{4,}` in the sheet's text. Check at 1280 px (the sheet is 448 px) and at 390 px. `journeys/activity-autogroup.ts` does this and also checks that the token tooltip covers no other row's title. Re-key check: the API job `result.answer.choice` stays the page's key (`p:<uuid>`), so only the UI shows the name.
- **Proof.** Save a `shot` of the Needs attention view and a `note` of the flagged links' `attention_kind`, `attention_reason` and `content_state`. The video shows each Retry and Dismiss with its result.

## Gotchas

- Without `--fast-retries`, `down` and `slow` take the full product backoff before they flag. Size `check` timeouts to the mode, about 60 s without the flag.
- `browser-hang` alone takes more than 200 s, because of the attempt budget of 100 s × 2. Avoid it unless that path is the point.
- `Needs attention` is absent from the sidebar while the count is 0. Assert its absence, not a zero count.
- **Deleted tab (FAC-359).** Seven days after a browser target was created (`BROWSER_RESULT_TTL_DAYS`), the cron blanks its url, title, page facts and answer, and clears its job's `result` and `jev_outcome`. The rows stay, so Activity still lists the job, now titled `Deleted tab` with a done check mark and no verdict, and its tokens still show. A target with an unfinished job waits. The journey can't wait 7 days: it makes the run old with `d1("UPDATE browser_targets SET created_at=? WHERE request_id=?", ...)` (the journey context's `d1`, local D1 only) and waits for the cron (30 s here), so give that `check` a 60 s timeout. `journeys/activity-autogroup.ts` does this at its end.
- A failed re-extract of a link that already has content keeps the content and only shows in Activity. Don't expect a flag.
- Cron recovery runs every 30 s, as in `bun run dev`. A job interrupted by a restart resumes on that tick.
- Activity at 390 px: the sidebar is a drawer. If the `Activity` button isn't clickable, click `Toggle sidebar` first. The collapsed state persists in the page, so a later run at 1280 px can start with the sidebar closed too. While a batch runs, the button's name is the batch label, so match `/^(Activity|Extracting|Autogroup)/`.
- Tooltips open after a delay and stay up until the pointer truly leaves: poll `[data-slot="tooltip-content"]` for visibility, and move the pointer away with `steps` and wait about 500 ms before the next hover. A tooltip left open can sit over a batch header and block its click.
- The `NN tok` tooltip opens left of its trigger, so it hides part of its own row's title by design. Assert only that it covers no other row's title. The chip's probability tooltip opens above the chip: it can cover the row above, and at 390 px or less a long group name makes it wider than the viewport (seen in FAC-559 QA; not a failure of the token-tooltip check).
- A lens option label takes at most 60 characters (`POST /lenses` answers 400 `Invalid or too-long text.` above that). Autogroup runs show no cost (`—`) with the fixture Jev, and Lens or Extract runs show `<$0.0001`.
- `qa/video/chapters/integration.ts` holds working Playwright code for fallback, retry, skip and cancel. Copy its locators.
