-- FAC-176, part 4: the payment page each account has open at the provider, so that trying again never opens a second one
-- that could also be paid (ADR 0016). Nothing reads or writes it while payments are off.
-- The previous Worker keeps working: it doesn't know this table.
-- Rollback: scripts/migrations/rollback/0043_payment_checkouts.down.sql.

-- One per account. It goes when the provider says that it expired, or when what it sold is in payment_periods.
CREATE TABLE payment_checkouts (
  user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  -- The provider's id.
  checkout_id TEXT NOT NULL UNIQUE,
  -- The page itself: the provider doesn't promise to say it again.
  url TEXT NOT NULL,
  plan TEXT NOT NULL,
  -- The provider's last word: pending (it can be paid), processing or completed.
  status TEXT NOT NULL,
  -- Unix milliseconds: since when Linklog knows that status.
  status_at INTEGER NOT NULL,
  -- The provider's id of what it sold, once completed.
  subscription_id TEXT
);
