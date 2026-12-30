-- Full-text search over a link's title and content, for assistants (docs/mcp.md). The content itself stays in R2: this
-- holds its text only so it can be searched, written by worker/search-index.ts.
-- The previous Worker keeps working: the triggers keep the titles and `pending` right whoever writes the link.
-- `wrangler d1 export` can't dump a database with a virtual table; Time Travel is not affected.
-- Rollback: scripts/migrations/rollback/0049_link_search.down.sql.
CREATE TABLE link_texts (
  -- The rowid of the link's row in link_search, which can't have a foreign key.
  id INTEGER PRIMARY KEY,
  link_id TEXT NOT NULL UNIQUE REFERENCES links(id) ON DELETE CASCADE,
  -- 0: nothing to do. Otherwise the link's content is not in link_search yet; it goes up each time indexing it fails.
  pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX link_texts_pending ON link_texts(pending) WHERE pending>0;
CREATE VIRTUAL TABLE link_search USING fts5(title, content, tokenize='unicode61 remove_diacritics 2');

INSERT INTO link_texts(link_id,pending) SELECT id,content_key IS NOT NULL FROM links;
INSERT INTO link_search(rowid,title,content) SELECT t.id,l.title,'' FROM link_texts t JOIN links l ON l.id=t.link_id;

CREATE TRIGGER search_link_added AFTER INSERT ON links
BEGIN
  INSERT INTO link_texts(link_id,pending) VALUES (NEW.id,NEW.content_key IS NOT NULL);
  INSERT INTO link_search(rowid,title,content) SELECT id,NEW.title,'' FROM link_texts WHERE link_id=NEW.id;
END;
CREATE TRIGGER search_link_title AFTER UPDATE OF title ON links WHEN NEW.title IS NOT OLD.title
BEGIN
  UPDATE link_search SET title=NEW.title WHERE rowid=(SELECT id FROM link_texts WHERE link_id=NEW.id);
END;
CREATE TRIGGER search_link_content AFTER UPDATE OF content_key ON links WHEN NEW.content_key IS NOT OLD.content_key
BEGIN
  UPDATE link_texts SET pending=1 WHERE link_id=NEW.id;
  -- What was replaced stops being found now, not when the new text is indexed.
  UPDATE link_search SET content='' WHERE rowid=(SELECT id FROM link_texts WHERE link_id=NEW.id) AND content<>'';
END;
CREATE TRIGGER search_link_removed AFTER DELETE ON link_texts
BEGIN
  DELETE FROM link_search WHERE rowid=OLD.id;
END;
