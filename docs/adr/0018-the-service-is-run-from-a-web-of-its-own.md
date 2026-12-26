# The service is run from a web of its own

The feedback inbox, usage and costs, and alerts leave the app for a private web with its own address, Worker and sign-in ([docs/operations-web.md](../operations-web.md)). The people who run the server are **operators**, named in `OPERATOR_EMAILS`, and no Linklog account has rights over the service. The owner chose it in FAC-177 (2026-12-26) over an admin area inside the app: a person sends feedback from their profile, and running the app happens somewhere else.

It is the same code and the same data. A second Worker, `linklog-ops`, holds only the pages and a Service Binding to a named entrypoint of the Linklog Worker, `Operations`, which has the operators' API. So the second Worker can't read the database, and the app's public API can't reach an operator's route by mistake: they are not there.

`Operations` verifies the Cloudflare Access token itself, on every request, and then looks for its address in `OPERATOR_EMAILS`. The pages' Worker is not trusted to say who is asking, nor is the address header Access sends, which anyone who reached the Worker another way could write. Having two lists, Access's policy and ours, means that a mistake in one lets nobody in.

Everything is closed until it is configured. Sending feedback also needs `FEEDBACK_INBOX=1`, set after the inbox has been opened: the server can check that the configuration is complete, not that somebody can get in, and a report nobody can read is worse than no form.

## Considered Options

- **`/admin` in the app, behind an email list** (ADR 0006 before this). It gave a user's session power over the service: a stolen session or a script in the app would have reached everybody's reports and costs.
- **A second web with its own database binding.** Simpler to deploy, but it would repeat the rules about what is private, and one more Worker could read every table.
- **`ctx.access`, the identity Workers gives when Access protects them.** Cloudflare documents that it doesn't reach a Worker called through a Service Binding, nor one with static assets, and both are the case here.
- **A Linklog sign-in for operators.** One more password and session to protect, for one or two people. Access already has them.

## Consequences

- A server that used `ADMIN_EMAILS` loses `/admin` and stops taking feedback until its operations web is set up. The variable opens nothing, the logs say so, and nothing is deleted.
- Operating from the web needs a domain on Cloudflare and Cloudflare Access. Without them the app works, without feedback.
- `linklog-ops` is deployed by hand, after the app when the API between them changes.
- The database still says `admin` where an operator did something (`issue_by`, `sensitive_by`, `resolution`). Renaming it would need a migration and gain nothing.
