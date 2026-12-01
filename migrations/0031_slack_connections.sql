-- FAC-321: Slack connections (ADR 0004). One row is one Slack identity (a workspace plus a Slack user) linked to
-- one Linklog user. Messages that Slack user posts in `channels` (a JSON array of channel ids) land in that
-- user's library. `bot_token` is the workspace's bot token sealed with symmetricEncrypt (better-auth/crypto, key
-- BETTER_AUTH_SECRET), never plaintext. `installed_at` is the Worker clock in Unix milliseconds, set on every
-- callback: uninstall events and disconnects compare against it. Deleting the user deletes its connections.
-- A new table only: the previous Worker never reads it.
-- Rollback: scripts/migrations/rollback/0031_slack_connections.down.sql.
CREATE TABLE slack_connections (
  team_id TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  team_name TEXT NOT NULL,
  bot_token TEXT NOT NULL,
  bot_user_id TEXT NOT NULL,
  channels TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  installed_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, slack_user_id)
);
CREATE INDEX slack_connections_user_idx ON slack_connections(user_id);
