# Feedback is stored privately first, and only agreed text becomes a public issue

A report a user sends from Settings › Send feedback (`/settings/feedback`) is stored in D1 before anything else happens, and only operators read it, on the operations web ([ADR 0018](0018-the-service-is-run-from-a-web-of-its-own.md)). The repository is public, so a GitHub issue is a second, separate step with its own text: the author writes, reviews and agrees to it, or an operator writes and reviews one. The private message, the account, the context and the operator's note never go to GitHub, and the server refuses public text with an email address or a Linklog API key. The form never copies the message into the public text by itself. A report its author marked as sensitive can never be published.

If GitHub fails, the report stays with the reason and an operator tries again. GitHub has no idempotency key, so each issue carries a random reference. An attempt whose answer got lost is looked up by that reference, in the repository it was sent to, and repeated only after two minutes without finding it. Two issues for one report would need GitHub to list the first one later than that, or somebody to have erased its reference.

Both parts are optional for a self-hosted server. Without an operations web that is set up and in use (`FEEDBACK_INBOX=1`) nobody could read a report, so the section and the routes don't exist. Without `FEEDBACK_GITHUB_REPO` and `FEEDBACK_GITHUB_TOKEN` every report is private. Decided by the owner in FAC-639 (2026-12).

## Considered Options

- **Open the issue directly from the user's text.** A public repository would publish whatever people paste, and a GitHub failure would lose the report.
- **Let users file issues on GitHub themselves.** It needs a GitHub account and leaves private or sensitive reports without a place.
- **Retry failed issues from the cron.** An operator looks at the report anyway, and an automatic retry could publish something they had just decided to keep private.

## Consequences

- Reports are kept until their account is deleted. A retention period is still open.
- Deleting an account deletes its reports, not the issues already public. The review step and the privacy policy say so.
- Issues are opened as the owner of the token, not as the author.
