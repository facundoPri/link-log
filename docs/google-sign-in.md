# Continue with Google

People can sign up and sign in with Google, and connect Google to the account they already have. It is off until the server has both values below: the page doesn't show it and its routes answer 404. The rule for existing accounts is [ADR 0014](adr/0014-google-opens-only-the-account-it-was-connected-to.md).

## How it works

- **New address.** The account is created and signed in, with the address already verified. The session is the same as any other: 7 days, same cookie, same sign-out.
- **Address that has an account.** Nothing is signed in or connected. The sign-in screen says to use the password or an email link, and signing in from there leads to Settings › Account.
- **Settings › Account › Connect Google.** With a sign-in from the last 10 minutes it asks to confirm and goes to Google. With an older one it first asks for the password, or emails a link that comes back to Settings. The Google account must use the same verified address and must not be connected to someone else. The browser that comes back from Google must still be signed in to the account that asked.
- **Disconnect Google.** Same recent sign-in. The password, if there is one, and email links keep working.
- **What is kept.** Google's id for the account, in Better Auth's `account` table. The scopes are `openid` and `email`. Tokens, name and picture are never stored. Deleting the account deletes the row and any connection under way.

### What still opens the account

| | After Disconnect Google | After resetting the password |
| --- | --- | --- |
| Google | No, until it is connected again | **Yes**, until it is disconnected in Settings |
| Password | Yes, if there is one | Only the new one |
| Email link | Yes | Yes |
| Sessions already open, also those Google opened | Yes, until they expire or sign out | No, they all end |
| API keys | Yes | Yes |

Google can be disconnected even when nothing else is connected, because an email link always opens the account.

**To take away someone else's access**, in this order:

1. Settings › Account › **Disconnect Google**. Resetting the password doesn't do it.
2. Sign out, and reset the password from the sign-in screen. That ends every open session, theirs included.
3. Sign in with the new password. Check that Google is still disconnected, and in Settings › API keys delete the ones you didn't create. Until step 2 their session could connect Google again or create another key.

This matters most when the account was made with Google by someone else: an address can lose its inbox while Google still counts it as verified for its old holder. The inbox's owner gets in with an email link and then does the three steps.

`tests/google-sign-in.test.ts` tries all of this ("what still opens the account" and "Disconnect Google").

There is no migration: `account` and `verification` exist since `0012_auth.sql`.

| Route | Answer |
| --- | --- |
| `GET /api/sign-in-methods` | `{"google": true}` or `false`. Public. |
| `POST /api/auth/sign-in/social`, `POST /api/auth/link-social` | The address of Google's page. `link-social` answers 403 `SESSION_NOT_FRESH` for an old session. |
| `GET /api/auth/callback/google` | 302 to `/`, or to `/?via=google&error=<code>`. When connecting, to `/settings/account` with `google=connected`, or `via=google&error=<code>`. |
| `GET /api/auth/list-accounts`, `POST /api/auth/unlink-account` | What Settings shows and disconnects. |

## Turning it on (owner, once)

Nobody needs to see the secret but you: paste it only into Wrangler's prompt.

1. In [Google Cloud Console](https://console.cloud.google.com), create or choose a project, and open **Google Auth Platform**.
2. **Branding**: app name "Linklog", your support email, home page `https://linklog.facundopri.com`, privacy policy `https://linklog.facundopri.com/privacy`, authorized domain `facundopri.com`. A logo is optional and makes Google review the brand.
3. **Audience**: External, and publish the app. In testing, only the users you list can sign in.
4. **Data access**: `openid` and `.../auth/userinfo.email`. Nothing else.
5. **Clients › Create client › Web application**, with this redirect URI and no other:
   ```
   https://linklog.facundopri.com/api/auth/callback/google
   ```
6. Read the privacy policy's Google paragraphs once more, then set both values. Each `secret put` takes effect at once, without a deploy, and the button appears after the second:
   ```sh
   bunx wrangler secret put GOOGLE_CLIENT_ID --env production
   bunx wrangler secret put GOOGLE_CLIENT_SECRET --env production
   ```
7. Check it: a private window shows **Continue with Google**. Sign up with a Google account that has no Linklog account. Then try yours: it must be refused, and connect from Settings.

For local development, create a second client with the redirect URI `http://127.0.0.1:3000/api/auth/callback/google` and put both values in `.dev.vars`. Pull request previews have a new host each time and Google accepts no wildcards, so leave Google off there.

## Turning it off

```sh
bunx wrangler secret delete GOOGLE_CLIENT_SECRET --env production
```

The button and the routes go away at once. Open sessions stay. Whoever used only Google signs in with an email link to the same address and finds their library. The rows stay, so turning it on again with the same Google project restores it. Reverting the code is safe too, because it changes no table.

To rotate the secret, add a new one to the client in the console, `secret put` it, and then delete the old one.

## Testing

- `tests/google-sign-in.test.ts` (Worker) and `tests/google-ui.test.tsx` (what the screens say).
- `verify-linklog` journeys `google-sign-in.ts` and `google-off.ts`. The QA Worker answers Google's token endpoint with `qa/video/fake-google.ts`, and `scripts/google.ts` answers the account page and blocks every other host. Nothing reaches Google.
- Not covered by any of them: the real Google page and a real client. Step 7 above is that check.
