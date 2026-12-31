-- Rollback of 0048_payment_failures.sql: forgets which charges failed, and from which day the months go on after a late payment. Roll the Worker back first: the current one can't say
-- what plan an account has without it. No time paid for is lost. An account in the three days after a renewal that failed
-- goes to Free at once.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0048_payment_failures.down.sql
DROP TABLE payment_failures;
ALTER TABLE user_plans DROP COLUMN months_from;
DELETE FROM d1_migrations WHERE name='0048_payment_failures.sql';
