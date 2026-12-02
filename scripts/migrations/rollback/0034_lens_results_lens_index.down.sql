-- Rollback of 0034_lens_results_lens_index.sql: drops the index it adds, restoring the 0033 schema. The previous
-- Worker never reads it; queries just stop using it.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0034_lens_results_lens_index.down.sql
DROP INDEX IF EXISTS lens_results_lens;
DELETE FROM d1_migrations WHERE name='0034_lens_results_lens_index.sql';
