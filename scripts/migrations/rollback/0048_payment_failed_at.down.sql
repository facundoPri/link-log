-- Rollback of 0048_payment_failed_at.sql: forgets when a charge failed. Roll the Worker back first: the current one can't say
-- what plan an account has without it. No time paid for is lost. An account in the three days after a renewal that failed
-- goes to Free at once.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0048_payment_failed_at.down.sql
ALTER TABLE payment_subscriptions DROP COLUMN failed_at;
DELETE FROM d1_migrations WHERE name='0048_payment_failed_at.sql';
