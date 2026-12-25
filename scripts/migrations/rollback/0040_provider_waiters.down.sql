-- Rollback of 0040_provider_waiters.sql: drops the line of jobs waiting for a slot. Roll the Worker back first: the
-- current one can't take or free a slot without the table. The previous one polls for its slot again; a Workflow that
-- was waiting for its event starts polling when that wait ends, within 15 minutes.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0040_provider_waiters.down.sql
DROP TABLE provider_waiters;
DELETE FROM d1_migrations WHERE name='0040_provider_waiters.sql';
