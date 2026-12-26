# The operations web

Whoever runs a Linklog server does it from a private web of its own: the feedback inbox, usage and costs, and alerts. It has its own address and its own sign-in, and nobody needs special rights on a Linklog account. The app keeps only what a person needs: **Send feedback**, their own quotas and Activity. The reasons are in [ADR 0018](adr/0018-the-service-is-run-from-a-web-of-its-own.md).

It is optional and off until all of its configuration is there. Without it the app works as always, and offers no **Send feedback**, because nobody could read it.

## How it works

```
browser ──► Cloudflare Access ──► linklog-ops ──► Service Binding ──► linklog, entrypoint Operations ──► D1
            asks who you are      the pages       no public address   checks again who you are
```

- **`linklog-ops`** (`worker/ops/web.ts`, `wrangler.ops.jsonc`) serves the pages and passes `/api/*` on. Its only permission is the binding: no database, secret or setting. As it is in the repository, it has no address.
- **`Operations`** (`worker/ops/app.ts`) is a second entrypoint of the Linklog Worker, with the operators' API and nothing else. No address on the internet leads to it: only a Worker of the same Cloudflare account that declares the binding can call it. The app's own API has none of these routes.
- **Who gets in** is decided by `Operations`, on every request. It checks the signature, issuer, audience and expiry of the token Access adds (`Cf-Access-Jwt-Assertion`) against your team's public keys, and then that the address in it is in `OPERATOR_EMAILS`. It believes no other header, no cookie and no Linklog session. A mistake in the Access policy, or a missing one, lets nobody in.

| Answer | Means |
| --- | --- |
| 503 "not configured" | Something in the table below is missing or not valid. The log line `ops_config_error` names it. |
| 503 "Could not check who you are" | The team's keys could not be read. It also opens the alert `ops/access_keys`. |
| 401 | There is no token, or it is expired or for something else. |
| 403 | Access let the person in, and they are not in `OPERATOR_EMAILS`. |

### Settings of the Linklog Worker

| Name | Value |
| --- | --- |
| `OPS_URL` | The address of the operations web, such as `https://ops.example.com`. HTTPS, without a path, and not the app's. |
| `OPS_ACCESS_TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com` |
| `OPS_ACCESS_AUD` | The Application Audience (AUD) tag of its Access application |
| `OPERATOR_EMAILS` | Who operates the server, separated by commas |
| `FEEDBACK_INBOX` | `1` once you have opened the inbox. Only then can people send feedback. Without the four above it does nothing. |

A value that is not valid closes everything, as a missing one does. They are optional secrets rather than `vars`, so a public repository doesn't hold them, each takes effect at once, and a deploy keeps them.

## Try it on your computer

Everything here is made up: accounts, sign-in, GitHub, email and Slack. Nothing leaves the computer, except that the browser asks Google for the font, as in the app.

```sh
bun install --frozen-lockfile
bun .agents/skills/verify-linklog/scripts/verify.ts up --ops
```

It prints two addresses.

1. Open the first, the app. Sign in as `demo-b@linklog.test`, password `linklog-demo-b-password`. In the account menu choose **Send feedback** and send one report that is private and one marked as sensitive.
2. Go to `/admin` there: it is only the library.
3. Open the second address, the operations web. It asks for a sign-in of its own, whatever you did in the app. Continue as `guest@linklog.test`: refused. Go to `/cdn-cgi/access/logout`, then continue as `operator@linklog.test`.
4. In **Feedback**, the private report has **Create public issue…**, whose text starts empty and is published only after you tick that you reviewed it. The sensitive one can't be published. The issue goes to a fake GitHub, so its link leads nowhere.
5. Look at **Usage and costs** and **Alerts**, also in a narrow window.
6. Finish with `bun .agents/skills/verify-linklog/scripts/verify.ts down`, which deletes that data.

To develop on it, `bun run dev:ops` adds it to your own local library, on port 3001. That one uses your `.dev.vars`: with a real `FEEDBACK_GITHUB_TOKEN` there, publishing reaches the real repository.

## Turning it on (owner, once)

Do it in this order. The first two steps can be done before this version is deployed: the one before ignores these names, so `/admin` and the alert emails stop for less time.

1. **Create the Access application**, before the address exists. In the Cloudflare dashboard: **Zero Trust › Access controls › Applications › Create new application › Self-hosted and private**, with the public hostname you chose for the operations web. Add one **Allow** policy that includes only your own email address. Use no *Bypass* and no *Everyone*. Copy the application's AUD tag.
2. **Tell the Linklog Worker.** Paste each value only into Wrangler's prompt:
   ```sh
   bunx wrangler secret put OPS_URL --env production
   bunx wrangler secret put OPS_ACCESS_TEAM_DOMAIN --env production
   bunx wrangler secret put OPS_ACCESS_AUD --env production
   bunx wrangler secret put OPERATOR_EMAILS --env production
   ```
3. **Deploy the app** with this version. A merge to `main` does it. From then on `/admin` is gone, **Send feedback** is closed until step 6, and alerts are emailed (`ALERT_EMAIL=1`) only if step 2 is done.
4. **Deploy the operations web with its address.** The hostname goes in the command and not in `wrangler.ops.jsonc`, which stays as it is. CI never deploys this Worker: repeat the same command after a change to its pages.
   ```sh
   bun run build && bunx wrangler deploy -c wrangler.ops.jsonc --domain ops.example.com
   ```
5. **Check it.** In a private window the address must ask you to sign in with Access, and then show your email and the three sections. The app must still have nothing at `/api/ops/session` (404 when signed in).
6. **Open the inbox to people.** Only when the Feedback section opens for you:
   ```sh
   bunx wrangler secret put FEEDBACK_INBOX --env production   # 1
   ```

Public issues need `FEEDBACK_GITHUB_REPO` and `FEEDBACK_GITHUB_TOKEN` as well ([README](../README.md#feedback-optional)). `ALERT_EMAIL=1` writes to the addresses in `OPERATOR_EMAILS`. Neither is part of turning this on.

## Turning it off

| To | Do |
| --- | --- |
| Stop taking feedback | `bunx wrangler secret delete FEEDBACK_INBOX --env production`. The form goes away at once and the reports stay. |
| Remove one operator | Put `OPERATOR_EMAILS` again without them. Their next request is refused; an alerts page they had open stops within 40 seconds. Remove them from the Access policy too. |
| Close the operations web | `bunx wrangler secret delete OPERATOR_EMAILS --env production`. It answers 503 to everyone, and feedback closes with it. |
| Remove it | Close it, then `bunx wrangler delete -c wrangler.ops.jsonc`, and delete the Access application. |
| Go back to `/admin` | Revert the change and deploy. No table changed, so reports, notes, issues and alerts are all there. `ADMIN_EMAILS` is what opens `/admin`, so keep that secret until you are sure. Remove `linklog-ops`, which would have nothing to call. |

## Self-hosting

- **You never set `ADMIN_EMAILS`:** nothing changes.
- **You did:** that setting now opens nothing, and the log line `ops_config_error` says so. After the update `/admin` is gone and **Send feedback** is closed until you follow the steps above. Nothing is deleted: what people sent is in D1, in the table `feedback`. `ALERT_EMAIL=1` needs `OPERATOR_EMAILS` and the rest of the table to write to anyone. Slack notices go on without it.
- You need a domain on Cloudflare and Cloudflare Access. There is no other sign-in: the entrypoint only believes keys from `*.cloudflareaccess.com`.
- If your Linklog Worker isn't called `linklog`, change `service` in `wrangler.ops.jsonc`, and in `tests/bundle.test.ts`, which checks that file.

## Testing

- `tests/ops-access.test.ts`: who gets in (tokens signed by others, expired, for another audience, headers written by hand, a Linklog session), missing configuration, and what the app no longer answers. `tests/bundle.test.ts`: neither web ships the other's pages.
- `verify-linklog` journeys, on an instance started with `--ops`: `feedback.ts`, `ops-metrics.ts`, `ops-alerts.ts`, `ops-alert-signals.ts` and `nested-routes.ts`. `feedback-off.ts` runs without it. They use the real binding between two local Workers, and `scripts/local-access.ts` in place of Access.
- Not covered by any of them: the real Cloudflare Access, its sign-in page and session, a deployed Service Binding and the custom domain. Step 5 above is that check.
