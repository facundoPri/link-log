-- When a renewal fails its plan lasts three more days (ADR 0016). The status alone can't say that it failed: other news of
-- the subscription replaces it, and it can be about an earlier charge.
-- Rollback: scripts/migrations/rollback/0048_payment_failed_at.down.sql.

-- Unix milliseconds: the date of the newest news that a charge of it failed. 0: none did. The previous Worker leaves it as it is.
ALTER TABLE payment_subscriptions ADD COLUMN failed_at INTEGER NOT NULL DEFAULT 0;
UPDATE payment_subscriptions SET failed_at=status_at WHERE status IN ('past_due','unpaid');
