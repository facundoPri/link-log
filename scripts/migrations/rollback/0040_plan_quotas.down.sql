-- Rollback of 0040_plan_quotas.sql: drops every account's plan and what each job counted against. Turn the limits off
-- (PLAN_LIMITS unset) and roll the Worker back first: the current one can't save a link without the column.
-- Neither can be rebuilt afterwards. Export user_plans before if any account pays.
--   bunx wrangler d1 execute linklog --local [--persist-to DIR] --file scripts/migrations/rollback/0040_plan_quotas.down.sql
DROP INDEX jobs_quota;
ALTER TABLE jobs DROP COLUMN quota_key;
DROP TABLE user_plans;
DELETE FROM d1_migrations WHERE name='0040_plan_quotas.sql';
