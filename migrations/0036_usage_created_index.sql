-- FAC-638: the admin usage report (GET /api/admin/usage) reads every user's calls between two days. usage_owner_created
-- starts with the user, so without this index each report scans the whole table.
-- Rollback: scripts/migrations/rollback/0036_usage_created_index.down.sql.
CREATE INDEX usage_created ON usage_events(created_at);
