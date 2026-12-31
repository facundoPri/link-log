-- The words of every link's title and content, so that an assistant can search them (docs/mcp.md), written by
-- worker/search-index.ts, and keys that only search. Plain tables, because D1 can't restore the export of a database
-- with a virtual one, such as FTS5. Everything in these two tables can be made again from `links` and R2.
-- The previous Worker keeps working: the triggers keep what is pending right whoever writes the link.
-- Rollback: scripts/migrations/rollback/0049_link_search.down.sql.
CREATE TABLE link_texts (
  link_id TEXT PRIMARY KEY REFERENCES links(id) ON DELETE CASCADE,
  -- The title's words, as in link_words.
  title TEXT NOT NULL DEFAULT '',
  -- 1: `title` is to be written.
  title_pending INTEGER NOT NULL DEFAULT 1,
  -- 0: nothing to do. Otherwise the content is not in link_words yet; it goes up each time indexing it fails.
  pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX link_texts_titles ON link_texts(link_id) WHERE title_pending=1;
CREATE INDEX link_texts_pending ON link_texts(pending) WHERE pending>0;
-- The different words of a link's content, once each, with a space around every one: ' and busqueda the '. In parts,
-- because a row has to fit the 100,000 bytes of the INSERT that brings it back from an export.
CREATE TABLE link_words (
  link_id TEXT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  part INTEGER NOT NULL,
  words TEXT NOT NULL,
  PRIMARY KEY(link_id,part)
);

INSERT INTO link_texts(link_id,pending) SELECT id,content_key IS NOT NULL FROM links;

CREATE TRIGGER search_link_added AFTER INSERT ON links
BEGIN
  INSERT INTO link_texts(link_id,pending) VALUES (NEW.id,NEW.content_key IS NOT NULL);
END;
-- What was replaced stops being found now, not when the new text is indexed.
CREATE TRIGGER search_link_title AFTER UPDATE OF title ON links WHEN NEW.title IS NOT OLD.title
BEGIN
  UPDATE link_texts SET title='',title_pending=1 WHERE link_id=NEW.id;
END;
CREATE TRIGGER search_link_content AFTER UPDATE OF content_key ON links WHEN NEW.content_key IS NOT OLD.content_key
BEGIN
  UPDATE link_texts SET pending=1 WHERE link_id=NEW.id;
  DELETE FROM link_words WHERE link_id=NEW.id;
END;

-- A key that can't save is stored so that a Worker from before permissions, which lets every key it finds save, can't find
-- it: "key" stops being the hash of any secret (worker/api-key-table.ts). It is here so that no way to create one skips it.
CREATE TRIGGER search_key_added AFTER INSERT ON "apikey"
WHEN NEW.permissions IS NOT NULL AND NEW."key" NOT LIKE 'search.%' AND NOT EXISTS (SELECT 1 FROM json_each(NEW.permissions,'$.links') WHERE value='write')
BEGIN
  UPDATE "apikey" SET "key"='search.'||NEW."key" WHERE "id"=NEW."id";
END;
