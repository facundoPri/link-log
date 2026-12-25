# Slack

Any Linklog user can add the Linklog Slack app to a workspace. Links in the messages they post in the channels they choose land in their library. Activity shows such a batch as `Extract context` from `Slack · <workspace>`, and Settings › Usage counts its Links under the workspace's name.

The design is the accepted decision doc [FAC-170](grills/FAC-170-slack.md) (B1–B9), and the routing rule is [ADR 0004](adr/0004-slack-connections-route-messages-by-author.md). The server shipped in FAC-321. The Settings › Slack screen is FAC-322, and importing a channel's past messages is FAC-323.

## How it works

- **Slack connection.** Adding the app links one Slack identity (a workspace plus a Slack user) to the signed-in Linklog user. It is one row of `slack_connections`, keyed by `(team_id, slack_user_id)`. Several Linklog users can connect the same workspace, and one user can connect several workspaces. A Slack identity belongs to one Linklog user. Anyone else who tries it gets `/settings/slack?slack=taken`.
- **Bot token.** Each workspace has its own bot token. It is stored sealed with `symmetricEncrypt` from `better-auth/crypto`, keyed by `BETTER_AUTH_SECRET`, and never in plaintext. No log line carries a token, an OAuth code or message text.
- **`installed_at`.** This is the Worker clock in Unix milliseconds, set on every callback. It versions an installation: uninstall events and disconnects compare against it. Re-authorizing updates the row in place and keeps its channels.
- **Routing.** Slack signs every event (v0 HMAC-SHA256 over the raw body, 5-minute window). A message lands only in the library of the Linklog user linked to its author `(team_id, event.user)`, and only if its channel is on that connection's list. Bots, edits, deletes, joins and authors from another workspace are dropped. A message with links costs its author 1 write. The links count against the hourly links quota. When that quota is used up the message is dropped, because Slack would retry long before the window resets. One message saves at most 100 links.

### When the app goes away

| What happens | Result |
| --- | --- |
| Slack sends `app_uninstalled`, or `tokens_revoked` with bot tokens | The workspace's connections with `installed_at < (event_time + 1) × 1000` are deleted. The two events come in either order and can be redelivered. A delayed event leaves a newer installation in place. `tokens_revoked` with only user (`oauth`) tokens deletes nothing. |
| The owner disconnects a connection that is not the workspace's last | The row is deleted. The app stays in the workspace for the others. |
| The owner disconnects the workspace's last connection | Linklog calls `apps.uninstall` with that workspace's bot token, then deletes the row. Slack then sends `app_uninstalled`, which finds nothing left. |
| A Linklog account is deleted (Settings › Account, or `scripts/delete-account.ts`) | Same as disconnecting each of the account's connections, before the account row goes. See [Deleting an account](#deleting-an-account). |

The disconnect is versioned and race-safe. `DELETE /api/slack/connections/:team/:user` takes the `installedAt` the client listed. One conditional `DELETE … AND installed_at=? AND (team count) > 1` checks for the last connection and deletes in a single statement. When it deletes nothing, one more statement looks at that exact installation:

- It is gone, was re-installed since (a different `installed_at`), or belongs to another Linklog user: `200 {"status":"already-disconnected"}`, and nothing is deleted or uninstalled.
- Other rows remain: the conditional delete runs again.
- It is the workspace's only row: `apps.uninstall`, then a delete with the same `installed_at`, so a re-install that landed meanwhile is kept.

D1 runs one statement at a time. When two users disconnect a workspace's last two connections at once, exactly one of them uninstalls. Slack answering `invalid_auth`, `token_revoked` or `account_inactive` means the app is already gone, so the row is deleted. Any other failure, such as `ratelimited` or Slack being unreachable, keeps the row and answers `502 {"code":"slack-unavailable"}`, so the user can try again.

### Known edges

- **An install in the same second as an uninstall is removed.** The comparison covers the whole `event_time` second, so a stale row never survives. A user who finished installing in that second sees the connection disappear and adds the app again.
- **An install that finishes while the last connection is disconnected is revoked too.** `apps.uninstall` revokes the workspace's bot token, and Slack's `app_uninstalled` then removes the new connection. It is rare and visible, so there is no lock. The user adds the app again.
- **Two disconnects of the same last row** can both call `apps.uninstall`. The second one gets an already-revoked token, which counts as success.
- **An unreadable token.** When `BETTER_AUTH_SECRET` changed, the channel list and the last-connection disconnect answer `409 {"code":"slack-reconnect"}`, and the row stays. Adding Linklog to Slack again seals the token with the new secret. After that, Disconnect works. A connection that is not the workspace's last disconnects without its token.
- **Enterprise Grid org installs** are refused (`?slack=failed`).

## Setting up the Slack app (owner, once)

1. Create the app at [api.slack.com/apps](https://api.slack.com/apps), **From scratch**, in your workspace, named "Linklog".
2. Under **OAuth & Permissions**:
   - Add the Redirect URL `https://linklog.facundopri.com/api/slack/callback`.
   - Add exactly these bot scopes: `channels:history`, `groups:history`, `channels:read`, `groups:read`. The `history` scopes deliver messages and the `read` scopes list the channels a user can pick. A scope added later makes every workspace add the app again, so all four are requested at install.
3. Under **Basic Information**, copy the Client ID, Client Secret and Signing Secret:
   ```sh
   wrangler secret put SLACK_CLIENT_SECRET --env production
   wrangler secret put SLACK_SIGNING_SECRET --env production
   ```
   `SLACK_CLIENT_ID` is a plain var in `wrangler.jsonc` (`env.production.vars`). Without all three, every `/api/slack/*` route answers 404 and the rest of Linklog runs as before.
4. Once the Worker with the Slack routes is deployed, open **Event Subscriptions**:
   - Enable it with the Request URL `https://linklog.facundopri.com/api/slack/events`. Slack should show "Verified".
   - Subscribe to the bot events `message.channels`, `message.groups`, `app_uninstalled` and `tokens_revoked`.
5. Under **Manage Distribution**, complete the checklist and click **Activate Public Distribution**. Do this only after disconnect and uninstall (FAC-321 slice 321c) are deployed: before that, a workspace that removed the app would keep its connections. The distribution is unlisted, so there is no review. Anyone with the **Add to Slack** link can install the app in a workspace that allows it. The app applies to the Slack Marketplace only once 10 workspaces are active.
6. Optional: under **Basic Information**, add an icon and a description. Slack shows them on its consent page.

### Rotating secrets

- **`BETTER_AUTH_SECRET`** seals every stored bot token. Rotating it makes all of them unreadable: picking channels and disconnecting a workspace's last connection answer `409 slack-reconnect`, and each user must **Add to Slack** again. Messages keep landing, because routing doesn't need the token. Rotating it also signs everyone out, as it always has.
- **`SLACK_SIGNING_SECRET`**: regenerate it under **Basic Information**, then `wrangler secret put SLACK_SIGNING_SECRET --env production` at once. Events signed with the other secret get 401 in between. Slack retries them for a while, then drops them.
- **`SLACK_CLIENT_SECRET`**: regenerate it, then `wrangler secret put SLACK_CLIENT_SECRET --env production`. Until both match, installs answer `?slack=failed` and disconnecting a last connection answers 502. Stored bot tokens stay valid.

## Using it before Settings › Slack ships (FAC-322)

Signed in to Linklog in the browser:

1. Open `https://linklog.facundopri.com/api/slack/install` and click **Allow** on Slack's page. You land on `/settings/slack?slack=connected`.
2. In Slack, run `/invite @Linklog` in each channel you want. The bot only receives messages from channels it is in.
3. In the browser's DevTools console, on a Linklog page:
   ```js
   // Your connections: teamId, slackUserId, channels and installedAt.
   const { connections } = await (await fetch("/api/slack/connections")).json(); connections
   const { teamId, slackUserId, installedAt } = connections[0];
   const base = `/api/slack/connections/${teamId}/${slackUserId}`;
   // The channels you can pick (ones you and the bot are both in), and which are on.
   await (await fetch(`${base}/channels`)).json()
   // Turn on the channels whose messages should land (ids from the list above).
   await (await fetch(`${base}/channels`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ channels: ["C0123456"] }) })).json()
   // Disconnect. The workspace's last connection also removes the app from the workspace.
   await (await fetch(base, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ installedAt }) })).json()
   ```

## API

All of these except the events route use the session cookie, as the web app does. Writes need a same-origin `Origin` and JSON, and each one counts against the account's write budget.

| Route | Answer |
| --- | --- |
| `GET /api/slack/install` | 302 to Slack's authorize page. 429 after 20 installs in an hour. |
| `GET /api/slack/callback` | 302 to `/settings/slack?slack=connected`, or `invalid`, `denied`, `failed` or `taken`. |
| `GET /api/slack/connections` | `{connections: [{teamId, teamName, slackUserId, channels, installedAt}]}` |
| `GET /api/slack/connections/:team/:user/channels` | `{channels: [{id, name, isPrivate}], selected}`. 502 `slack-unavailable` when Slack fails, 409 `slack-reconnect` for an unreadable token. |
| `PUT /api/slack/connections/:team/:user/channels` | Body `{channels: [ids]}`, only ids from the list. Answers `{channels}`. |
| `DELETE /api/slack/connections/:team/:user` | Body `{installedAt}`. Answers `{status: "disconnected"}` or `{status: "already-disconnected"}`, and errors 409 `slack-reconnect` or 502 `slack-unavailable`. |
| `POST /api/slack/events` | Slack's Events API, signed by Slack. No session. |

Someone else's connection answers 404 on the channel routes. On DELETE it answers `already-disconnected`, like a connection that doesn't exist, and nothing changes: whether a Slack identity is linked to anyone stays hidden.

## Deleting an account

A user deletes their own account in Settings › Account (`DELETE /api/account`, FAC-629), and the owner deletes one on an emailed request with `scripts/delete-account.ts`. Both share `worker/delete-account.ts`. In Settings, Slack never blocks the deletion: each uninstall waits at most 10 s, and the sign-in screen then names the workspaces that didn't confirm it, so the user can remove the app there. Workers Logs record only `account_delete_slack_left` with Slack's error name.

`scripts/delete-account.ts` runs the same disconnect for each of the account's Slack connections before it deletes anything else. The plan it prints lists the workspaces where the account has the last connection: Linklog is uninstalled from those. Shared workspaces keep the app for their other users.

It needs the production values on the operator's machine, as environment variables:

```sh
SLACK_CLIENT_ID=… SLACK_CLIENT_SECRET=… BETTER_AUTH_SECRET=… bun scripts/delete-account.ts <email> --production
```

`BETTER_AUTH_SECRET` decrypts the stored bot tokens. Without these variables, an account with Slack connections is refused before anything is deleted. When Slack fails, or a token can't be decrypted, the script prints a `WARNING Slack:` line that names the workspace, and deletes the account anyway: a deletion request can't wait on Slack. Remove the app from that workspace by hand if it is still installed. Messages from a workspace with no connection are dropped and never stored.

## Testing

- Worker tests: `tests/slack-connect.test.ts`, `tests/slack-events.test.ts`, `tests/slack-disconnect.test.ts`, and the Slack cases in `tests/delete-account.test.ts`, `tests/delete-own-account.test.ts` and `tests/usage-summary.test.ts`.
- The QA Worker (`qa/video/worker-entry.ts`, which `verify-linklog` starts) answers `slack.com` with the fake in `qa/video/fake-slack.ts`. It covers `oauth.v2.access` (single-use `FAKE.<team>.<name>.<user>.<nonce>` codes), `users.conversations`, `conversations.list` and `apps.uninstall`. On `apps.uninstall`, a team id containing `REVOKED` answers `token_revoked`, and one containing `RATELIMITED` answers `ratelimited`. The Worker log line `qa_fake_slack` names each method called.
- `qa/video/slack-events.ts` signs and sends events to a running instance: messages, and `--uninstalled` / `--tokens-revoked` for a workspace.
- `verify-linklog` journeys: `slack-connect.ts`, `slack-messages.ts` and `slack-disconnect.ts`.
