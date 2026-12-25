# Settings and API keys

A signed-in user opens Settings from the user menu at the bottom of the sidebar. It is a window over the library (FAC-648), at `/settings`, with a search and one section at a time: Account, Usage, Browser, API keys, Slack and Send feedback, each at `/settings/<section>`. In API keys the user creates a named API key, sees its full `lk_` secret once, lists their keys (name, visible prefix, creation date, last use, status), revokes, enables and deletes them. A Revoked API key no longer authenticates and moves to a closed `Revoked keys (N)` section, where it can be enabled again or deleted. The section talks to Better Auth's API key plugin routes (`/api/auth/api-key/*`) through its client; there is no custom key route.

## Sub-features

- `settings-open` the user menu's `Settings` item opens the dialog `Settings` at `/settings` on Account, with the keyboard in `Search settings`. The library behind keeps its search, selection and open link, and its shortcuts wait. `Close settings`, Escape or a click outside returns to `/`, with the focus on the account button. Reference: `journeys/settings-window.ts`.
- `settings-search` a combobox: an option is found by its name or another word for it (`token` finds `Create a key`), and by a key's or workspace's name. Arrows choose, Enter opens the section, scrolls to the option, puts the keyboard on its control and marks it for a moment. Escape clears the search first and closes on the second press.
- `settings-route` every section opens from its address and only the open section scrolls (`[data-pane]`). On a wide window changing section replaces the address; on a phone the list and the section are separate steps, so Back returns to the list, on the row it left.
- `settings-account` shows the email and a `Sign out` button.
- `account-delete` (FAC-629) Account's `Delete account` opens the confirmation `Delete your account?`; its `Delete account` button waits for the account's own email. It then signs out everywhere, shows `Your account was deleted.` once on the sign-in screen (with the Slack workspaces that didn't confirm the uninstall) and leaves no row, counter or file. API: `DELETE /api/account` with only `{ email }` -> `{ deleted, slackNotRemoved }`; another address is `400 email-mismatch`. Reference: `journeys/delete-account.ts`, on an account of its own, so the demo accounts stay. It takes about 2 minutes and asks for 2 sign-in links, so wait a minute between runs (3 per minute).
- `key-create` a name creates a key; the secret is shown once with `Copy` and `Done`, and is gone after `Done` or a reload.
- `key-list` each row shows the name, an `Active`/`Revoked` badge, `lk_…` prefix, `Created <date>` and `Last used <relative>` or `Never used`.
- `key-revoke` `Revoke` asks for confirmation; the row then leaves the active list for the `Revoked keys (N)` section.
- `key-revoked-section` `Revoked keys (N)` is a native disclosure, closed by default, only present when something is revoked; opened it lists the revoked keys in a list that scrolls with the section, each with `Enable` and `Delete` and no `Revoke`. `Enable` returns the key to the active list and it authenticates again.
- `key-delete` `Delete` (active or revoked rows) asks for confirmation naming the key; `Cancel` keeps it, `Delete` removes it for good (its secret answers 401). Names may repeat and there is no limit on keys; creating, renaming and enabling each take one write from the account's 120-per-minute budget, so when it is spent the page shows `Too many requests. Try again later.` (HTTP 429 with `Retry-After`, body `{ message, code: "writes" }`). `Revoke` and `Delete` are never charged or refused, so they work with the budget spent (a leaked key can always be shut off). A create that sends `prefix` or `configId` is `400 SERVER_ONLY_PROPERTY`: keys always start with `lk_`.
- `admin` (FAC-638) only a session whose verified email is in `ADMIN_EMAILS` sees `Open admin` in Account, which goes to `/admin` (navigation `Admin`, region `Usage and costs` with a `Period` toggle of 7, 30 or 90 days, four figures, and the tables `By feature`, `By day` and `Users who spent the most`). Anyone else gets `Page not found` there and a 404 from `GET /api/admin/usage?from&to`. No other screen or private API answer has tokens, browser time or cost, for an admin either (ADR 0006). API: `GET /api/settings` -> `{ admin }`. Start with `V up --var ADMIN_EMAILS=demo-a@linklog.test --var JEV_PROVIDER=typesafe --var TYPESAFE_API_KEY=qa-fake-key --var ALLOW_FIXTURE_JEV=0` (a fake TypeSafe whose calls have a price). Reference: `journeys/admin-metrics.ts`.
- `usage` the section `Usage` opens with `This hour`: `N links left`, `<used> of 500 saved` and `Resets at <time>, in N min` (the only cap). Then `Links saved in <Month Year>` (UTC calendar month): `All sources`, and the list `Links saved by source` with `Web`, each key that added Links under its current name (a deleted key under the name of its newest submission; `Revoked` and `Deleted` badges) and each Slack workspace; each Link counts once, under what created it, and Duplicates never count. Then `Runs in <Month Year>`: the list `Runs by feature` (Extract, Content, Lenses, Autotag, OCR, Autogroup, plus `Other` only when a call belongs to none), runs only. Each API key row in API keys also reads `N links this month`. When the hourly limit refuses a save, its toast has `See usage`, which opens this section; no other refusal does (ADR 0010). API: `GET /api/usage/summary` -> `{ quotas: { links }, month: { start, links, web, apiKeys: [{ id, name, links, status }], features: [{ key, label, runs }] } }`. A request with `x-linklog-rows` but no `x-linklog-usage` is a tab opened before FAC-638, whose Settings would go blank on this answer: it gets a 409 whose message asks to reload. Reference: `journeys/usage-settings.ts`. `usage-settings.ts` seeds with real Bearer secrets and uses deltas, so it can be rerun on one instance).
- `key-isolation` Demo B never sees Demo A's keys; getting, updating or deleting a foreign key answers 404.
- `invalid-json` a body that is not valid JSON answers 400 `Body is not valid JSON.` (with the parser's position when it gives one); JSON that is not an object answers 400 `Send a JSON object as the body.`.

## How to get to it (user POV)

- Sidebar footer: the button named with the account email opens a menu with `Settings` and `Sign out`.
- Directly at `/settings` or `/settings/<section>`.

## Driving it with verify.ts

Preconditions:

- The baseline from `README.md`.

- **Open.** `page.getByRole("button", { name: "demo-a@linklog.test" }).click()`, then `getByRole("menuitem", { name: "Settings" })`. The dialog `Settings` is visible and the URL ends in `/settings`. `openSection(page, "API keys")` from `scripts/helpers.ts` changes section.
- **Sections.** The open one is `getByRole("region", { name: "API keys" })`; the others are not in the page.
- **Create.** In the API keys region, fill `getByLabel("Name")` and click `Create key`. The secret is the text of `getByLabel("New API key")`. Read back with `api.get("/auth/api-key/list")`: the list holds `{ id, name, start, enabled, createdAt, lastRequest, ... }` and never the secret. `api.send("POST", "/auth/api-key/create", { name })` answers `{ id, name, key, ... }`, where `key` is the secret.
- **Revoke.** `getByRole("list", { name: "API keys" }).getByRole("listitem").filter({ hasText: name }).getByRole("button", { name: "Revoke" })`, then the `alertdialog`'s `Revoke` button. API: `POST /auth/api-key/update { keyId, enabled: false }`.
- **Revoked section.** `keys.locator("details")`; its `summary` reads `Revoked keys (N)`; click it to open. Rows are in `getByRole("list", { name: "Revoked API keys" })`. `Enable` is `POST /auth/api-key/update { keyId, enabled: true }`.
- **Delete.** The row's `Delete` button, then the `alertdialog`'s `Delete` button (or `Cancel`). API: `POST /auth/api-key/delete { keyId }`.
- **Isolation.** `apiAs(1).get("/auth/api-key/list")` and `apiAs(1).send("POST", "/auth/api-key/update", { keyId, enabled: true })` (rejects with `→ 404`).
- **Names and count.** Keys persist across journeys on one instance: use a unique key name per run and read the `Revoked keys (N)` count as a delta.
- Reference: `journeys/api-keys-settings.ts` (create, revoke, isolation), `journeys/api-keys-revoked-section.ts` (revoked section, enable, delete, deleted key in Usage, invalid JSON), `journeys/usage-settings.ts`.

## Gotchas

- `Last used` only changes when a key is verified; until the public API exists nothing in the UI uses a key, so every row reads `Never used`.
- `Copy` uses the Clipboard API, which headless Chromium may refuse; the toast then says it could not copy. Assert the secret text, not the clipboard.
