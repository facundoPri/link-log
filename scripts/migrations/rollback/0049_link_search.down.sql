-- Back to the schema of 0048 (or 0047). Only the words to search are lost: titles are in `links` and content in R2, so
-- applying 0049 again makes them again. Deploy a Worker without /api/mcp first: its search needs these tables.
-- A key that only searches stays, unknown to that Worker (see search_key_added), and works again after applying 0049.
DROP TRIGGER search_key_added;
DROP TRIGGER search_link_added;
DROP TRIGGER search_link_title;
DROP TRIGGER search_link_content;
DROP TABLE link_words;
DROP TABLE link_texts;
DELETE FROM d1_migrations WHERE name='0049_link_search.sql';
