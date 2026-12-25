-- FAC-629: accounts whose rows are gone but whose files may not be. The row is written in the same transaction that
-- deletes the user, so an R2 failure or an object stored by work still in flight is always swept by the cron
-- (worker/delete-account.ts), which drops the row about an hour later. Only the deleted account's random id: no email,
-- no name. No foreign key, because the user it names no longer exists.
CREATE TABLE account_deletions (
  user_id TEXT PRIMARY KEY,
  -- Unix milliseconds.
  deleted_at INTEGER NOT NULL
);
