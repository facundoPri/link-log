-- The extraction an auto-tag waited for, including one shared with another selection.
-- Historical jobs and independent extractions have no recorded dependency.
ALTER TABLE jobs ADD COLUMN prerequisite_job_id TEXT;
