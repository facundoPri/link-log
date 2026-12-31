-- Rollback of 0050_payment_refunds.sql: forgets which payments were given back. Roll the Worker back first: the current one
-- can't say what an account paid for without it. An account on Free after a refund stays on Free until the next event of its
-- subscriptions, which would then give it the period again: end those by hand in `payment_periods` first if there are any.
-- The cancellations still to be made after a refund stay in `payment_cancellations`, and the previous Worker makes them without asking first.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0050_payment_refunds.down.sql
DROP TABLE payment_charges;
ALTER TABLE payment_periods DROP COLUMN returned;
DELETE FROM d1_migrations WHERE name='0050_payment_refunds.sql';
