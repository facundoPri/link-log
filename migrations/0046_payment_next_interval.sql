-- FAC-176, part 6: how often a subscription is paid from its next payment on, when that changes (ADR 0016): 'month' or
-- 'year', or NULL when it renews as it is (`every`). It says what will happen and gives no time: `payment_periods` does.
-- It comes with `status`, from the same event and of the same date (`status_at`). The previous Worker leaves it as it was.
-- Rollback: scripts/migrations/rollback/0046_payment_next_interval.down.sql.
ALTER TABLE payment_subscriptions ADD COLUMN next_every TEXT;
