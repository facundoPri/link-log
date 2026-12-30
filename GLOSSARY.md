# Linklog

Linklog saves the links a user collects, extracts what each one says, and organizes them in the user's library.

## Library

**Library**:
Everything one user has saved: links, tags, lenses and results, and batches. The page reads it in two parts: the library read holds the tags, the lenses and the 30 newest batches, and the links come a page at a time for each filter (a lens view reads its ids and verdicts, then the rows by id). It lists only those 30 batches, so a client waiting for a batch must settle without it once the batch is no longer listed.
_Avoid_: Collection, workspace

**Link**:
A URL saved once in one user's library, with its preview and content.
_Avoid_: Bookmark, entry, item

**Link details**:
What only the link panel shows about a link: its tag evaluations, full lens results, media, hidden related links, content details and original metadata. The list's rows leave them out, and the panel reads them when it opens.

**Preview**:
The title, description, image and favicon read from a link's page.
_Avoid_: Metadata

**Content**:
The full text of a link, as markdown, that tags and lenses evaluate.
_Avoid_: Body, scrape

**Extraction**:
Fetching a link's preview and then its content.
_Avoid_: Processing, scraping

**Duplicate**:
A URL submitted again for a link the user already has. It refreshes the link's recency and is never extracted or charged again.
_Avoid_: Re-upload, resubmission

## Work

**Batch**:
One action a user starts over a set of links, such as applying a lens to 240 links. It is made of jobs.
_Avoid_: Run, queue batch

**Job**:
One batch's action on one link. A link runs one job at a time.
_Avoid_: Task, request

**Browser slot**:
One of the two places where a link's page can be opened in Browser Rendering. A job is given one before it opens the page and frees it when it ends.
_Avoid_: Lease, permit

**Line**:
The jobs waiting for a Browser slot. Accounts take turns, and an account's jobs go in the order they were created. See [ADR 0015](docs/adr/0015-browser-slots-are-handed-over-and-accounts-take-turns.md).
_Avoid_: Queue (the Cloudflare queue that starts jobs), waiting list

**Open failure**:
A failed job that no later batch of the same action on the same link has made up for, and that still has something to do about it. A cancelled job is never one. See [ADR 0009](docs/adr/0009-open-failures-are-computed-on-read.md).
_Avoid_: Error, unresolved job

## Plans

**Plan**:
What an account may use: Free, Plus or Pro. It limits what is used each month and how many links and tags the account keeps. An account with no paid plan in force is on Free.
_Avoid_: Tier, subscription (what the payment provider has)

**Unit**:
What a monthly limit counts: one new link saved, one link auto-tagged, or one lens evaluated on a link or an open tab. A tab Autogroup asks about is a lens evaluation too. A link counts even if its extraction fails or it is deleted later. An auto-tag or a lens evaluation counts from when it is asked for, and stops counting if it fails or is cancelled.
_Avoid_: Credit, token, run (Usage's runs include failed ones)

**Plan month**:
The month a plan's limits count in: the UTC calendar month on Free, or from the day a paid plan started to the same day of the next month. Nothing carries over.
_Avoid_: Billing period (what a payment covers, which may be longer)

**Subscription**:
What the payment provider charges for every month or every year on an account's behalf. Its paid periods give the account its plan. Its status (active, past due, cancelled) does not, except for the grace period. See [ADR 0016](docs/adr/0016-a-plan-lasts-as-long-as-what-was-paid.md).
_Avoid_: Plan (what the account may use), membership

**Grace period**:
The 72 hours a paid plan and its limits last after the end of the last period paid when its renewal failed. It is not time paid, and nobody gets it for a first payment, after cancelling, or when they chose to pay by hand.
_Avoid_: Trial, extension

## Programmatic access

**API key**:
A named, user-owned secret that lets a script or an assistant save URLs to that user's library, search it, or both, as its owner picked when creating it. What it may do never changes. Its secret starts with `lk_`, or `lks_` if it only searches. See [ADR 0019](docs/adr/0019-a-key-does-only-what-it-was-created-for.md).
_Avoid_: Token, API token, credential

**Revoked API key**:
An API key that no longer authenticates but stays listed, and can be enabled again or deleted.
_Avoid_: Disabled key

**Deleted API key**:
An API key removed for good. Its Links stay, and Usage keeps counting them under the name of the key's newest submission, marked as deleted.
_Avoid_: Revoked key

**Slack connection**:
One Slack identity (a workspace and a Slack user in it) linked to one Linklog user by adding the Linklog Slack app, with the channels whose messages count. A message lands only in the library of its author's Slack connection.
_Avoid_: Slack integration, Slack account, installation

## Feedback

**Report**:
A bug, an idea or a comment a user sends to the server's operators. It is private, and stays private when a public issue is made about it.
_Avoid_: Ticket, feedback item

**Inbox**:
Every report on the server, read and triaged only by operators.
_Avoid_: Queue, backlog

**Public issue**:
The one GitHub issue a report can have, made only of text its author or an operator agreed to publish.
_Avoid_: Ticket, public report

**Sensitive report**:
A report that can never have a public issue. Its author's mark is final; an operator can undo only an operator's.

## Browser

**Sleeping tab**:
An open browser tab whose page Linklog cannot read until Chrome loads or wakes it again. The reason is a detail, not a separate concept: unloaded to save memory or restored but never loaded (the page is not in memory), or frozen (the page is in memory but its tasks are suspended).
_Avoid_: Hibernated tab, discarded tab, unloaded tab

**Consent**:
The user's **Accept and connect** on the extension's Connect page, after its disclosure. Until then the extension reads no tab, URL, title or group, and Linklog's Browser view shows "Not connected yet" (ADR 0005). Granting page content is a separate, later step.
_Avoid_: Opt-in, permission (Chrome's permissions are a different thing)

## Operations

**Operator**:
A person who runs this Linklog server from its operations web, let in by Cloudflare Access and named in the server's `OPERATOR_EMAILS` (ADR 0018). Only an Operator sees provider costs and tokens (ADR 0006). It is not a kind of Linklog account: an Operator needs none, and one who has it is a user like any other.
_Avoid_: Admin (only the value stored in the database still says so), Owner (the user a Link belongs to), superuser

**Operations web**:
The private web, apart from the app, with the Inbox, usage and costs, and the Alerts.
_Avoid_: Admin panel, back office, `/admin`

**Alert**:
A fault, unusual cost or nearly spent limit of the service, grouped by what it is about and why, that operators see on the operations web. It is open until an operator resolves it or, when recovery can be told from what the service records, until it recovers. If it comes back, the same alert opens again as a new episode. A site that blocks us or a page that no longer exists is not a fault.
_Avoid_: Incident, notification, error log
