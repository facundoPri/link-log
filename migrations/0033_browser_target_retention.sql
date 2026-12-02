-- FAC-359: 7 days after a tab was evaluated, the cron blanks its receipt (url, title, capture_meta, answer, model) and
-- its job's verdict, and keeps the rows (see cleanupBrowser). A blanked target has url=''. This partial index lets
-- the sweep find the targets still due without scanning every one that was already forgotten.
-- Rollback: scripts/migrations/rollback/0033_browser_target_retention.down.sql.
CREATE INDEX browser_targets_unforgotten ON browser_targets(created_at) WHERE url<>'';
