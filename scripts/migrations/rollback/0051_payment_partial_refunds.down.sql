-- Rollback of 0051_payment_partial_refunds.sql: forgets the parts of a payment given back, and which payments only the provider's list
-- named. Those payments stay, so what they keep paid stays too. Roll the Worker back first.
-- Before that, where payments are on: the previous Worker cancels what is in `payment_cancellations` without looking at the other payments.
-- Those of a refund are the rows with `cancelled_at IS NULL` of a subscription in `payment_subscriptions`. Look at each in the provider and delete its row if another payment covers it. No deployed Worker has payments.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0051_payment_partial_refunds.down.sql
ALTER TABLE payment_charges DROP COLUMN found_at;
ALTER TABLE payment_charges DROP COLUMN part_at;
DELETE FROM d1_migrations WHERE name='0051_payment_partial_refunds.sql';
