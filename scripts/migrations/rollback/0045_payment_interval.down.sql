-- Rollback of 0045_payment_interval.sql: forgets which subscriptions and open pages are yearly. Roll the Worker back
-- first: the current one can't sell a plan without it. The time already paid for stays, whole years included. The previous
-- Worker doesn't know the yearly products: a renewal of one then gives no time and shows as the alert `unknown_product`,
-- and the page of a year left open is given as if it were monthly. Cancel those subscriptions in Creem, and let those
-- pages expire, before this.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0045_payment_interval.down.sql
ALTER TABLE payment_checkouts DROP COLUMN every;
ALTER TABLE payment_subscriptions DROP COLUMN every;
DELETE FROM d1_migrations WHERE name='0045_payment_interval.sql';
