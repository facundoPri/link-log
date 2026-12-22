CREATE TABLE content_versions (
  link_id TEXT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content_key TEXT NOT NULL,
  source TEXT,
  saved_at TEXT,
  PRIMARY KEY (link_id, version)
);

CREATE TRIGGER archive_link_content AFTER UPDATE OF content_version ON links
WHEN OLD.content_key IS NOT NULL AND NEW.content_version > OLD.content_version
BEGIN
  INSERT INTO content_versions(link_id, version, content_key, source, saved_at)
  VALUES (OLD.id, OLD.content_version, OLD.content_key, OLD.content_source, OLD.content_updated_at);
END;
