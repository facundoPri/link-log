-- FAC-629: accounts whose rows are gone but whose files may not be. The row is written in the same transaction that
-- deletes the user, so an R2 failure or an object stored by work still in flight is always swept by the cron
-- (worker/delete-account.ts), which drops the row about an hour later. Only the deleted account's random id: no email,
-- no name. No foreign key, because the user it names no longer exists.
CREATE TABLE account_deletions (
  user_id TEXT PRIMARY KEY,
  -- Unix milliseconds.
  deleted_at INTEGER NOT NULL
);

-- Deleting a user cascades to every link, batch, job and tag, and for each one SQLite looks up the rows that point at
-- it. Without an index that is a scan of everyone's rows per deleted row, enough to pass D1's time limit.
CREATE INDEX usage_events_job_fk ON usage_events(job_id);
CREATE INDEX usage_events_link_fk ON usage_events(link_id);
CREATE INDEX tag_evaluations_batch_fk ON tag_evaluations(batch_id);
CREATE INDEX tag_evaluations_tag_fk ON tag_evaluations(tag_id);
CREATE INDEX lens_results_batch_fk ON lens_results(batch_id);
CREATE INDEX browser_requests_batch_fk ON browser_requests(batch_id);
