-- FAC-600: the sidebar counts (GET /api/counts) group lens_results by lens. Its primary key starts with link_id, so
-- without this index every lens count and every lens delete scans all of the owner's results.
-- Rollback: scripts/migrations/rollback/0034_lens_results_lens_index.down.sql.
CREATE INDEX lens_results_lens ON lens_results(lens_id);
