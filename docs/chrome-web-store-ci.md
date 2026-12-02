# Chrome Web Store updates from CI

Every extension release (`extension-release.yml`, FAC-319) also submits its ZIP to the Chrome Web Store. GitHub stays the source of truth: the `package` job builds the ZIP and creates the GitHub release; the `store` job then downloads **the ZIP attached to that release** (`gh release download`; it fails if the release or asset is missing, never a rebuild) and submits it for review, so a manual retry uploads exactly what was released. The first store version is manual (the API cannot create items).

## What the `store` job does

`scripts/webstore-publish.ts`, on `main` only (a push, or a manual run to retry):

1. No `CWS_*` secrets: prints "skipping" and ends green. The GitHub release is a separate job and is unaffected either way.
2. Some but not all secrets: fails, naming the missing ones.
3. Asks `fetchStatus` first, so a rerun never fails or double-submits:

| The store already has this version | Result |
| --- | --- |
| in review or approved (`PENDING_REVIEW`, `STAGED`) | nothing to do |
| published | nothing to do |
| a newer version than this one | not uploaded (a rerun of an old commit) |
| another version in review | not uploaded, run annotated with a warning (see below) |
| this version `REJECTED` | job fails: raise the extension version |
| item taken down | job fails |
| none of the above | `upload`, wait while `IN_PROGRESS`, `publish`, `fetchStatus` |

The version the store read from the ZIP is checked against the expected one: from the `upload` response when it answers at once, otherwise (async upload; `fetchStatus` shows no draft version) from the submitted revision right after `publish`. A mismatch cancels the submission (`cancelSubmission`) and fails the job.

A failed upload or publish fails the `store` job with the step, the HTTP status and Google's reason (never a token or a secret).

## The store lags GitHub

- A GitHub release is live the moment it is created; the store version only after review (days at worst).
- A rejected or pending update leaves the store behind the GitHub release. The web app compares the installed version with the repo's (`EXPECTED_EXTENSION_VERSION`), so a store install can show "outdated" while the new version is in review.
- If a version is still in review when the next one is released, the next is **not** uploaded (publishing during a review is undocumented). The run shows a warning; after the review ends, run the workflow again on `main` (Actions → Extension release → Run workflow) and the current version goes up.
- Upload fails when the version is not higher than the store's draft. If a run uploaded but failed to publish, publish that draft from the Developer Dashboard, or raise the version.
- `publish` uses the dashboard's current visibility. After changing it by hand, publish once by hand before CI can publish again.

## Secrets (repository secrets, owner-created, FAC-314)

| Secret | Value |
| --- | --- |
| `CWS_SERVICE_ACCOUNT_KEY` | the service account's JSON key (whole file) |
| `CWS_PUBLISHER_ID` | Developer Dashboard → Publisher → Settings |
| `CWS_ITEM_ID` | the 32-character item ID (same as the extension ID) |

The service account's email must be added in the Developer Dashboard (Account section). It needs no Google Cloud roles. The scope used is `https://www.googleapis.com/auth/chromewebstore`.

## Try it locally

```sh
bun scripts/webstore-publish.ts --dry-run                        # 0.0.1 published; this version is uploaded and submitted
bun scripts/webstore-publish.ts --dry-run --published=<version>  # already published: nothing to do
bun scripts/webstore-publish.ts --dry-run --submitted=<version>  # already in review: nothing to do
bun scripts/webstore-publish.ts --check                          # no CWS_* in env: "skipping", exit 0
```

`--dry-run` runs the real code against an in-memory fake store (`scripts/lib/fake-webstore.ts`) with a throwaway key: no network, no credentials. `--version=<x.y.z>` overrides the version it submits.
