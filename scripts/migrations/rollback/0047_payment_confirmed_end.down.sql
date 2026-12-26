-- Rollback of 0047_payment_confirmed_end.sql: forgets which subscriptions the provider confirmed as over, and which time was given by hand (it stays). Roll the Worker
-- back first: the current one can't say what an account may buy without it. No time paid for is lost. The previous Worker
-- shows nothing of a choice already made on a subscription that won't renew, and sells again without asking the provider.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0047_payment_confirmed_end.down.sql
ALTER TABLE payment_periods DROP COLUMN granted;
ALTER TABLE payment_subscriptions DROP COLUMN confirmed_end;
DELETE FROM d1_migrations WHERE name='0047_payment_confirmed_end.sql';
