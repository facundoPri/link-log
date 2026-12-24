-- FAC-639: the private feedback inbox (ADR 0007). One row is one report a signed-in user sent; `id` is the client's UUID, so
-- sending it again stores nothing new. `context` is JSON with only the keys the server knows. `sensitive_by` says who
-- marked the report as never to be published (NULL: nobody).
-- The public issue, when there is one: `issue_title` and `issue_body` are the exact text its author or an admin agreed to
-- publish (`issue_by`), never the private message. `issue_ref` is a random reference written in the issue, so an attempt
-- whose answer was lost can be looked up instead of repeated, in the repository it was sent to (`issue_repo`). `issue_state` NULL means nobody asked to publish it.
-- Deleting the user deletes their reports; an issue already public stays on GitHub.
-- A new table only: the previous Worker never reads it.
-- Rollback: scripts/migrations/rollback/0037_feedback.down.sql.
CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('bug','idea','other')),
  message TEXT NOT NULL,
  can_contact INTEGER NOT NULL DEFAULT 0,
  context TEXT NOT NULL DEFAULT '{}',
  sensitive_by TEXT CHECK (sensitive_by IN ('author','admin')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','triaged','planned','closed')),
  admin_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  issue_ref TEXT NOT NULL,
  issue_state TEXT CHECK (issue_state IN ('sending','published','failed','unknown')),
  issue_by TEXT CHECK (issue_by IN ('author','admin')),
  issue_title TEXT,
  issue_body TEXT,
  issue_repo TEXT,
  issue_error TEXT,
  issue_attempted_at INTEGER,
  issue_number INTEGER,
  issue_url TEXT
);
CREATE INDEX feedback_created_idx ON feedback(created_at, id);
CREATE INDEX feedback_user_idx ON feedback(user_id);
