# An account is deleted at once, by its own user

A signed-in user deletes their own account in Settings by typing its email. The rows, sessions and API keys go in that request, and the files right after it; nobody can undo it. The same email can sign up again and starts with an empty account. Slack is asked to uninstall Linklog from the workspaces where the account had the last connection, but a refusal never stops the deletion: the user is told which workspaces may still have the app. The account's random id stays in `account_deletions` for about an hour, so the cron can remove files that failed to delete or were stored meanwhile. Proposed in FAC-629 (2026-12); the owner accepts it by merging.

## Considered Options

- **A grace period with a way back.** It would keep the data of someone who asked for it to be gone, and every read, job and sign-in would have to know about accounts waiting to be deleted.
- **Asking for the password again.** Accounts that sign in with a link by email have none. Typing the email prevents a mistake, not someone using an open session, who can already read and delete everything in the library.
- **Stopping when Slack refuses.** A workspace that is rate limited or already gone would keep the user from leaving. A workspace admin can still remove the app in Slack.
- **Better Auth's `/delete-user`.** It deletes only the rows, so it stays disabled.
