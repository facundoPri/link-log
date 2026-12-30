-- Back to the schema of 0048 (or 0047). Only the search text is lost: titles are in `links` and content in R2, so
-- applying 0049 again rebuilds it. Deploy a Worker without /api/mcp first: its search needs these tables.
-- A Worker from before key permissions lets every key save, so the ones that only search are revoked. After rolling back
-- only the Worker, run this one statement by itself.
UPDATE "apikey" SET enabled=0 WHERE permissions IS NOT NULL AND permissions NOT LIKE '%"write"%';
DROP TRIGGER search_link_added;
DROP TRIGGER search_link_title;
DROP TRIGGER search_link_content;
DROP TRIGGER search_link_removed;
DROP TABLE link_search;
DROP TABLE link_texts;
DELETE FROM d1_migrations WHERE name='0049_link_search.sql';
