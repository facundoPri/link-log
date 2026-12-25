-- FAC-176, part 2: what the payment provider says an account subscribed to (ADR 0016). Nothing reads or writes these
-- tables while payments are off, except the deletion of an account, which reads payment_subscriptions.
-- 0041 belongs to FAC-167. The previous Worker keeps working: it knows none of these tables.
-- Only the provider's ids are kept: never a card, an address, an email or an amount.
-- Rollback: scripts/migrations/rollback/0042_payments.down.sql.

-- The reference an account's checkouts carry, by which the provider's events find it.
CREATE TABLE payment_accounts (
  user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  -- Random, so nobody can name someone else's account in a checkout of their own.
  ref TEXT NOT NULL UNIQUE
);

CREATE TABLE payment_subscriptions (
  -- The provider's id.
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  -- NULL: nothing in good standing has named one yet, or its product is not one of the plans.
  plan TEXT,
  -- Unix milliseconds: when `plan` was true at the provider. Older news doesn't change it.
  plan_at INTEGER NOT NULL,
  -- The provider's word. It never decides what the account may use: payment_periods does.
  status TEXT NOT NULL,
  -- Unix milliseconds: when `status` was true at the provider.
  status_at INTEGER NOT NULL
);
CREATE INDEX payment_subscriptions_user ON payment_subscriptions(user_id);

-- Every period paid. `user_plans` is worked out from all of them, so the order they arrive in doesn't matter.
CREATE TABLE payment_periods (
  subscription_id TEXT NOT NULL REFERENCES payment_subscriptions(id) ON DELETE CASCADE,
  -- Unix milliseconds.
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, starts_at, ends_at)
);

-- Each event applied, once. Refunds and disputes are only written here until there is a policy for them.
CREATE TABLE payment_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL,
  type TEXT NOT NULL,
  -- Unix milliseconds, by the provider's clock.
  created_at INTEGER NOT NULL
);
CREATE INDEX payment_events_user ON payment_events(user_id);

-- Subscriptions of deleted accounts, to cancel at the provider: they would go on charging. Written in the transaction
-- that deletes the account, so it has no foreign key. Only the provider's random id, gone half a year after it is cancelled.
CREATE TABLE payment_cancellations (
  subscription_id TEXT PRIMARY KEY,
  -- Unix milliseconds.
  requested_at INTEGER NOT NULL,
  -- The last attempt. The ones waiting longest go first, so any that always fail don't hold up the rest.
  tried_at INTEGER,
  cancelled_at INTEGER
);

-- The references of deleted accounts. A checkout can be paid after its account was deleted, and only this tells that
-- payment from one that nothing explains. Random, and nothing here says whose it was. The provider still has it beside the buyer.
CREATE TABLE payment_deleted_refs (ref TEXT PRIMARY KEY);
