-- FAC-167: the jobs waiting for a provider slot, in the order they arrived. Whoever frees a slot gives it to the first
-- of them (a row in provider_leases) and wakes its Workflow, which then takes its row out of here. So a job with a row
-- in both tables was given a slot and has not started to use it yet.
-- The previous Worker ignores this table and keeps polling provider_leases, which both count the same way.
-- Rollback: scripts/migrations/rollback/0040_provider_waiters.down.sql.
CREATE TABLE provider_waiters (
  seq INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
  pool TEXT NOT NULL
);
