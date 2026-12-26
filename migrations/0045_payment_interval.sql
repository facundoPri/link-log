-- FAC-176, part 5: whether an account pays by the month or by the year, for what it subscribed to and for the payment page
-- it has open (ADR 0016). It decides nothing about time: `payment_periods` still says what was paid for.
-- 'month' or 'year'. Everything sold until now is monthly, and so is what the previous Worker writes, which sells nothing else.
-- Rollback: scripts/migrations/rollback/0045_payment_interval.down.sql.

-- It comes with `plan`, from the same event and of the same date (`plan_at`). It means nothing while `plan` is NULL.
ALTER TABLE payment_subscriptions ADD COLUMN every TEXT NOT NULL DEFAULT 'month';
ALTER TABLE payment_checkouts ADD COLUMN every TEXT NOT NULL DEFAULT 'month';
