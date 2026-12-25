-- Rollback of 0041_provider_waiters.sql: drops the line of jobs waiting for a slot and the accounts' turns. Roll the
-- Worker back first: the current one can't take or free a slot without these tables. Then wait until no extraction that
-- started before the rollback is running: its Workflow may still be on the current code, and would fail its link. There
-- is no hurry, because the previous Worker ignores both tables. It polls for its slot, and a Workflow that was waiting
-- for its event starts polling when that wait ends, within 4 minutes.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0041_provider_waiters.down.sql
DROP TABLE provider_turns;
DROP TABLE provider_waiters;
DELETE FROM d1_migrations WHERE name='0041_provider_waiters.sql';
