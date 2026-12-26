-- FAC-176, part 6: how often a subscription is paid from its next payment on, when that changes (ADR 0016). It says what
-- will happen and gives no time: `payment_periods` does. The previous Worker leaves these columns as they are, so if it
-- takes the event of a change, the page says the old interval until the next event. Nothing paid for depends on them.
-- Rollback: scripts/migrations/rollback/0046_payment_next_interval.down.sql.

-- 'month' or 'year', or NULL when it renews as it is (`every`). From the same event and of the same date as `status`.
ALTER TABLE payment_subscriptions ADD COLUMN next_every TEXT;
-- The last interval the user asked for, and when. It isn't confirmed until there is news (`status_at`) at least as new.
ALTER TABLE payment_subscriptions ADD COLUMN asked_every TEXT;
ALTER TABLE payment_subscriptions ADD COLUMN asked_at INTEGER;
