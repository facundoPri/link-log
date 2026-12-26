-- Rollback of 0047_payment_confirmed_end.sql: forgets which subscriptions the provider confirmed as over, and which time was given by hand (it stays). Roll the Worker
-- back first: the current one can't say what an account may buy without it. No time paid for is lost. The choices
-- made go too: the previous Worker would show them as changes that the provider makes by itself. Their plans still end, and it
-- sells again without asking the provider.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0047_payment_confirmed_end.down.sql
UPDATE payment_subscriptions SET asked_every=NULL,asked_at=NULL WHERE asked_at IS NOT NULL;
ALTER TABLE payment_periods DROP COLUMN granted;
ALTER TABLE payment_subscriptions DROP COLUMN confirmed_end;
DELETE FROM d1_migrations WHERE name='0047_payment_confirmed_end.sql';
