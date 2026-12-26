-- Rollback of 0046_payment_next_interval.sql: forgets which subscriptions change how often they are paid. Roll the Worker
-- back first: the current one can't write an event down without it. No time paid for is lost. A change asked for before this
-- still happens at the provider, and the previous Worker shows it once the renewal is paid.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0046_payment_next_interval.down.sql
ALTER TABLE payment_subscriptions DROP COLUMN asked_at;
ALTER TABLE payment_subscriptions DROP COLUMN asked_every;
ALTER TABLE payment_subscriptions DROP COLUMN next_every;
DELETE FROM d1_migrations WHERE name='0046_payment_next_interval.sql';
