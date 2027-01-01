-- A part of a payment given back, or one of two for the same time, leaves the plan as it is and is shown (ADR 0016). Only adds: the
-- previous Worker writes neither, and never told of a part. No deployed Worker has payments.
-- Rollback: scripts/migrations/rollback/0051_payment_partial_refunds.down.sql.

-- Unix milliseconds, by the provider's clock: when the last part of it was given back. Never how much.
ALTER TABLE payment_charges ADD COLUMN part_at INTEGER;
-- Unix milliseconds: when a refund, or the provider when asked, first named it with no event of the payment here. NULL once that comes.
ALTER TABLE payment_charges ADD COLUMN found_at INTEGER;
