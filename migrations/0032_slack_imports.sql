-- FAC-323: imports of a Slack channel's past messages. One row per channel a Slack connection imports, kept across
-- runs: a new run resumes from `checkpoint`, the Slack `ts` of the oldest message already handled (NULL: start at
-- the connection's installed_at). `instance_id` is the Workflow instance doing the work; an instance that no longer
-- matches stops. `messages_read` and `links_found` are the progress Settings shows. Only one run per row is
-- `running`. Disconnecting or uninstalling deletes the connection, and with it its imports.
-- A new table only: the previous Worker never reads it.
-- Rollback: scripts/migrations/rollback/0032_slack_imports.down.sql.
CREATE TABLE slack_imports (
  team_id TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running', 'cancelled', 'done', 'failed')),
  reason TEXT,
  messages_read INTEGER NOT NULL DEFAULT 0,
  links_found INTEGER NOT NULL DEFAULT 0,
  checkpoint TEXT,
  instance_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (team_id, slack_user_id, channel_id),
  FOREIGN KEY (team_id, slack_user_id) REFERENCES slack_connections(team_id, slack_user_id) ON DELETE CASCADE
);
CREATE INDEX slack_imports_user_idx ON slack_imports(user_id);
