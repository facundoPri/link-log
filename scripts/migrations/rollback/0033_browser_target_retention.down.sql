-- Rollback of 0033_browser_target_retention.sql: drops the index it adds, restoring the 0032 schema. The previous
-- Worker never reads it. Receipts the cron already blanked stay blank; Activity names those jobs by their URL or
-- title, which are gone, so the previous Worker shows them with an empty title.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0033_browser_target_retention.down.sql
DROP INDEX IF EXISTS browser_targets_unforgotten;
DELETE FROM d1_migrations WHERE name='0033_browser_target_retention.sql';
