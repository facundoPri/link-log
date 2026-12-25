-- Rollback of 0042_payments.sql: drops what is known of every subscription. Roll the Worker back first: the current one
-- can't delete an account without these tables. `user_plans` stays, and each paid plan ends on its own at `ends_at`.
-- The provider goes on charging: cancel the subscriptions there first, and those still waiting here:
--   SELECT id FROM payment_subscriptions WHERE status<>'canceled'
--   UNION SELECT subscription_id FROM payment_cancellations WHERE cancelled_at IS NULL;
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0042_payments.down.sql
DROP TABLE payment_deleted_refs;
DROP TABLE payment_cancellations;
DROP TABLE payment_events;
DROP TABLE payment_periods;
DROP TABLE payment_subscriptions;
DROP TABLE payment_accounts;
DELETE FROM d1_migrations WHERE name='0042_payments.sql';
