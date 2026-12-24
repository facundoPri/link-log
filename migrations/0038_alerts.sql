-- FAC-642: grouped error alerts for the admin panel. One row per group (kind, subject and cause), which an admin or a
-- recovery resolves and the next occurrence reopens as a new episode, so the table grows with the distinct faults and
-- never with how often they happen. Only labels from the code go in: no URL, title, email, user id or raw error.
CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  cause TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  resolution TEXT CHECK (resolution IN ('admin', 'recovered')),
  episode INTEGER NOT NULL DEFAULT 1,
  count INTEGER NOT NULL DEFAULT 1,
  job_id TEXT,
  first_seen_at TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  -- The feed's cursor: every change takes the next number, so a reader asks for what is after the last one it saw.
  seq INTEGER NOT NULL,
  -- Per optional destination: the last episode it was told about, and when a run took the next one to send it.
  email_episode INTEGER NOT NULL DEFAULT 0,
  email_claimed_at INTEGER NOT NULL DEFAULT 0,
  slack_episode INTEGER NOT NULL DEFAULT 0,
  slack_claimed_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX alerts_seq ON alerts(seq);
