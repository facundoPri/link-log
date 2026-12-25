-- FAC-167: the jobs waiting for a provider slot, and whose turn it is (ADR 0015). Whoever frees a slot gives it to the
-- next job (a row in provider_leases) and wakes its Workflow, which then takes its row out of here. So a job with a row
-- in both tables was given a slot and has not started to use it yet.
-- `seq` and `turn` come from one counter: an account that joins the line and one that gets a slot both go last.
-- `arrival` orders the jobs of one account: the rowid of the job, so its links go in the order they were saved.
-- The previous Worker ignores these tables and keeps polling provider_leases, which both count the same way.
-- Rollback: scripts/migrations/rollback/0041_provider_waiters.down.sql.
CREATE TABLE provider_waiters (
  seq INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  pool TEXT NOT NULL,
  arrival INTEGER NOT NULL
);
CREATE INDEX provider_waiters_user_idx ON provider_waiters(user_id,pool,arrival);
-- When each account in line was last given a slot. The cron drops the rows of the accounts that left the line.
CREATE TABLE provider_turns (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  pool TEXT NOT NULL,
  turn INTEGER NOT NULL,
  PRIMARY KEY(user_id,pool)
);
