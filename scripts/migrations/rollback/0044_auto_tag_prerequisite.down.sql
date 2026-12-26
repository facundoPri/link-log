-- Roll the Worker back first. The job outcomes survive but the extraction dependencies cannot be rebuilt.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0044_auto_tag_prerequisite.down.sql
ALTER TABLE jobs DROP COLUMN prerequisite_job_id;
DELETE FROM d1_migrations WHERE name='0044_auto_tag_prerequisite.sql';
