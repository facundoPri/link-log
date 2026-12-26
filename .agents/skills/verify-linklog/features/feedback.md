# Feedback

A signed-in user sends a bug, an idea or a comment from `/feedback`. It is stored in a private inbox that only an operator reads, on the [operations web](./operations-web.md). If the server has a GitHub repository for it, the author can also agree to publish a separate text as an issue, and an operator can publish their own (ADR 0007).

## Sub-features

- `entry` the account menu offers `Send feedback`, which is the section of that name in the Settings window (`/settings/feedback`; the old `/feedback` opens it too); both are missing when the server has no operations web in use (`FEEDBACK_INBOX`) (`GET /api/feedback` answers 404).
- `private` a report needs only a message. The form lists the context sent with it. The email reaches the operators only with `You can email me about this`.
- `public` `The people who run it, and a public issue on GitHub` adds a title and a text, then a review step with an unticked agreement. An email address or an API key in the public text blocks it.
- `failure` a lost connection keeps the text, and sending again stores one report. A GitHub failure still confirms the report.
- `limits` 5 reports an hour per user (429 with `Retry-After`), 3 public issues a day per user and 20 for everyone; past those the report is saved without an issue.
- `inbox` filter by status, 30 per page, status, private note, `Sensitive`, `Create public issue…` or `Try again…`.
- `once` a report has at most one issue, also after a lost answer: trying again looks for it on GitHub first.

## How to get to it (user POV)

- Sidebar footer (or the rail's avatar): the account button, then `Send feedback`.
- Settings › `Send feedback`.
- As an operator: `Feedback` on the operations web.

## Driving it with verify.ts

Preconditions:

- The baseline from `README.md`, and `V up --ops`: Demo B is the user, and the operator is somebody without a Linklog account (`ops.pageAs()`, `ops.api`).
- A fresh instance: Demo B's hourly limit is five reports.

- **Send.** `getByLabel("Message")`, then `getByRole("button", { name: "Send feedback" })`. The heading `Thanks, we got your report` takes the focus.
- **Publish.** `getByRole("radio", { name: "The people who run it, and a public issue on GitHub" })`, `getByLabel("Public title")`, `getByLabel("Public text")`, then the buttons and checkbox `Review public issue`, `Publish this text on GitHub, where anyone can read it` and `Send and publish`. The confirmation has the link `public issue on GitHub`. The public text starts empty; `Copy my message here` fills it.
- **GitHub.** The QA Worker answers `api.github.com` with `qa/video/fake-github.ts`. A marker in the title picks a failure: `[qa:503]`, `[qa:422-once]`, `[qa:lost]` (created, answer dropped) or `[qa:dropped]` (nothing created). `api.get("/__qa/github-issues")` returns what anyone could read there.
- **Inbox.** `getByRole("article").filter({ hasText: message })`; `Create public issue…` or `Try again…` opens the dialog `Public issue on GitHub`; fill `Public title` and `Public text`, tick the review checkbox, then `Publish on GitHub`. The card then links `Public issue #<n>` and takes the focus. API, with `ops.api`: `GET /ops/feedback` (`?status=new`, `&cursor=<next>`), `PATCH /ops/feedback/:id`, `POST /ops/feedback/:id/issue`.
- **Without an operations web.** On `V up --var ADMIN_EMAILS=demo-a@linklog.test --var FEEDBACK_INBOX=1`, `journeys/feedback-off.ts`: no entry in the menu or Settings, and `/feedback` says the server takes none.
- Reference: `journeys/feedback.ts`.

## Gotchas

- The fake GitHub lives in the Worker's memory: `down` and `up` empty it, but D1 empties with it too.
- An issue GitHub doesn't list yet can't be tried again for two minutes, so `[qa:dropped]` is proven in `tests/feedback-issue.test.ts`, not in the journey.
