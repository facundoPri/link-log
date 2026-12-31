-- A payment given back whole stops counting as time paid (ADR 0016). The previous Worker keeps working: it writes neither of
-- these, so a refund it hears of does nothing, as until now. No deployed Worker has payments.
-- Rollback: scripts/migrations/rollback/0050_payment_refunds.down.sql.

-- Each payment by the provider's id, to know which one a refund gives back. The refund can be told before its payment, or
-- before anything else of its subscription, so it only references the account. Never an amount.
CREATE TABLE payment_charges (
  -- `unnamed:<subscription>:<period>`: the provider didn't say it.
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL,
  -- Unix milliseconds: the period it paid for, as in `payment_periods`. NULL: only its refund was told, without one.
  starts_at INTEGER,
  ends_at INTEGER,
  -- Unix milliseconds, by the provider's clock: when all of it was given back.
  refunded_at INTEGER
);
CREATE INDEX payment_charges_user ON payment_charges(user_id);
CREATE INDEX payment_charges_subscription ON payment_charges(subscription_id);

-- 1: everything paid for it was given back, and no other payment of the subscription reaches as far. It gives no time, but it was charged:
-- the provider still counts it.
ALTER TABLE payment_periods ADD COLUMN returned INTEGER NOT NULL DEFAULT 0;
