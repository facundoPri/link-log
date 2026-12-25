-- FAC-176: the plan of an account and what counts against its monthly limits (ADR 0013). Nothing reads or writes either
-- until PLAN_LIMITS=1.
-- The previous Worker keeps working: it leaves quota_key NULL, which counts as nothing.
-- Rollback: scripts/migrations/rollback/0040_plan_quotas.down.sql.

-- No row is the Free plan. Only the payments work writes here (docs/plans-and-quotas.md has what it must write).
CREATE TABLE user_plans (
  user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  -- A key of PLANS in worker/plans.ts. One this Worker doesn't know counts as Free.
  plan TEXT NOT NULL,
  -- Unix milliseconds. The monthly limits start over on this day and time of each month.
  started_at INTEGER NOT NULL,
  -- Unix milliseconds. From then on the account is Free. NULL: no end is known.
  ends_at INTEGER
);

-- The month and limit a job counts in, `<user id>:<meter>:<start of the month>`. NULL: it counts in none.
ALTER TABLE jobs ADD COLUMN quota_key TEXT;
CREATE INDEX jobs_quota ON jobs(quota_key) WHERE quota_key IS NOT NULL;
