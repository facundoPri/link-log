-- Rollback of 0043_payment_checkouts.sql: forgets which payment pages are open. Roll the Worker back first: the current
-- one can't sell a plan without this table. A page still open can be paid after it, and its events reach the account by
-- its reference as before; what is lost is the refusal to open a second one meanwhile.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0043_payment_checkouts.down.sql
DROP TABLE payment_checkouts;
DELETE FROM d1_migrations WHERE name='0043_payment_checkouts.sql';
