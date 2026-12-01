-- Rollback of 0032_slack_imports.sql, restoring the 0031 schema. Deletes every import's progress and checkpoint:
-- Links already imported stay, and a later import of the same channel reads it again from the start, saving
-- Duplicates. Stop running imports first (their Workflow instances), or they fail at their next step.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0032_slack_imports.down.sql
DROP INDEX IF EXISTS slack_imports_user_idx;
DROP TABLE IF EXISTS slack_imports;
DELETE FROM d1_migrations WHERE name='0032_slack_imports.sql';
