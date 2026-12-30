-- When a renewal fails its plan lasts three more days (ADR 0016). The status alone can't say that it failed: other news of
-- the subscription replaces it, and it can be about an earlier charge. The previous Worker doesn't write here, so a failure
-- it hears of gives no such days: no deployed Worker has payments.
-- Rollback: scripts/migrations/rollback/0048_payment_failures.down.sql.

-- Each charge that failed, in any order.
CREATE TABLE payment_failures (
  subscription_id TEXT NOT NULL REFERENCES payment_subscriptions(id) ON DELETE CASCADE,
  -- Unix milliseconds: the date the provider gives the subscription in that news.
  at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, at)
);
