-- When a renewal fails its plan lasts three more days (ADR 0016). The status alone can't say that it failed: other news of
-- the subscription replaces it, and it can be about an earlier charge. The previous Worker writes neither of these: a failure
-- it hears of gives no such days, and the months it works out start over after any gap. No deployed Worker has payments.
-- Rollback: scripts/migrations/rollback/0048_payment_failures.down.sql.

-- Each charge that failed, in any order.
CREATE TABLE payment_failures (
  subscription_id TEXT NOT NULL REFERENCES payment_subscriptions(id) ON DELETE CASCADE,
  -- Unix milliseconds: the date the provider gives the subscription in that news.
  at INTEGER NOT NULL,
  -- What that news says it charges for, as in `payment_subscriptions`. '': nothing Linklog sells.
  plan TEXT NOT NULL,
  every TEXT NOT NULL,
  PRIMARY KEY (subscription_id, at, plan, every)
);

-- Unix milliseconds. The day the monthly limits start over when it isn't `started_at`'s: a renewal paid a little late starts
-- another stretch, and not another month. It says nothing of whether the plan is in force.
ALTER TABLE user_plans ADD COLUMN months_from INTEGER;
