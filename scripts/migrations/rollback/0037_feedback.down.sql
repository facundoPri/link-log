-- Rollback of 0037_feedback.sql, restoring the 0036 schema. Deletes every feedback report and the link between a report and
-- its GitHub issue; the issues themselves stay on GitHub. Export the table first if the reports matter.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0037_feedback.down.sql
DROP INDEX IF EXISTS feedback_user_idx;
DROP INDEX IF EXISTS feedback_created_idx;
DROP TABLE IF EXISTS feedback;
DELETE FROM d1_migrations WHERE name='0037_feedback.sql';
