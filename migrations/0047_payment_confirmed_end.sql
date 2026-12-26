-- FAC-176, part 7: someone who moves between paying by the month and by the year pays for the other one by hand, once what
-- they paid for ends (ADR 0016). The provider is only asked not to renew. The previous Worker doesn't read or write this column.
-- Rollback: scripts/migrations/rollback/0047_payment_confirmed_end.down.sql.
--
-- Of 0046, `asked_every` is now how the user chose to pay from that end on, and `asked_at` when they first did. `next_every`
-- isn't used any more. It stays because the previous Worker still names it, and a later migration can drop it.

-- The end of the last period paid that the provider was asked about, once it said that the subscription is cancelled and
-- that no later period was charged. 0: it never had one. While it isn't the end known here, nothing else can be bought.
ALTER TABLE payment_subscriptions ADD COLUMN confirmed_end INTEGER;
