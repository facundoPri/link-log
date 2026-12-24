-- Rollback of 0038_alerts.sql: drops the alerts and their history. Roll the Worker back first: the current one only
-- logs `alert_record_failed` without the table, but the admin's Alerts page stops working.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0038_alerts.down.sql
DROP TABLE alerts;
DELETE FROM d1_migrations WHERE name='0038_alerts.sql';
