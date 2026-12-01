-- Rollback of 0031_slack_connections.sql, restoring the 0030 schema. Deletes every Slack connection and its sealed
-- bot token: after re-applying the migration each user adds Linklog to Slack again and picks their channels. The
-- Slack app stays installed in those workspaces until someone removes it there.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0031_slack_connections.down.sql
DROP INDEX IF EXISTS slack_connections_user_idx;
DROP TABLE IF EXISTS slack_connections;
DELETE FROM d1_migrations WHERE name='0031_slack_connections.sql';
