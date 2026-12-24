# A failure is open until later work on the same link ends well, and that is computed on read

Activity lists what failed and is still worth looking at, across batches. A failed job is an open failure while it belongs to the newest batch that ran the same action (kind and lens) on the same link, or on the same page (URL) open in a tab, cancelled jobs aside, and something is left to do about it: an extraction, while its link is in the library's Needs attention; a lens, while the lens exists; an open tab's job, for the 7 days its record is kept. A retry that succeeds, a dismissed link and a deleted one close the failure without anyone marking it.

`GET /api/open-failures` works this out from the caller's jobs on every read, and nothing is stored. It looks at the user's 500 newest batches and answers at most 30 with open failures, so its cost does not grow with the account. A failure older than that leaves Activity, but its link stays in Needs attention when its content or preview is missing. Decided by the owner in FAC-647 and built in FAC-648 (2026-12).

## Considered Options

- **Show each batch's own `failed` count.** It never goes down: a run whose links were all retried and tagged would ask for attention forever.
- **A `resolved` flag on the job.** Every path that repairs a link (retry, a new batch, the link panel, use the preview, dismiss, delete) would have to set it, and one that forgot would leave a failure open or hide a real one.
- **Tell two tabs with the same page apart.** A tab's identity ends with the browser session and its evaluation changes with every reload, so a failure would stay open for days after the page was evaluated again. The Browser view still shows each tab's own result.
- **A button to dismiss a failure in Activity.** It adds state for something that running the work again, or dismissing the link, already says.
