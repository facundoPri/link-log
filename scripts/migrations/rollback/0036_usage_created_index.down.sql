-- Rollback of 0036_usage_created_index.sql: drops the index it adds, restoring the 0035 schema. The previous Worker
-- never reads it.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0036_usage_created_index.down.sql
DROP INDEX IF EXISTS usage_created;
DELETE FROM d1_migrations WHERE name='0036_usage_created_index.sql';
