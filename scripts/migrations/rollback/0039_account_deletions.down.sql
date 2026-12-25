-- Rollback of 0039_account_deletions.sql: drops the list of deleted accounts still being swept and the foreign key indexes. Roll the Worker back
-- first: the current one can't delete an account without the table. If the table has rows, the files of those accounts
-- may still be in R2: finish each one before dropping it, with
--   bun scripts/delete-account.ts --user-id <user_id> [--production]
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0039_account_deletions.down.sql
DROP INDEX usage_events_job_fk;
DROP INDEX usage_events_link_fk;
DROP INDEX tag_evaluations_batch_fk;
DROP INDEX tag_evaluations_tag_fk;
DROP INDEX lens_results_batch_fk;
DROP INDEX browser_requests_batch_fk;
DROP TABLE account_deletions;
DELETE FROM d1_migrations WHERE name='0039_account_deletions.sql';
