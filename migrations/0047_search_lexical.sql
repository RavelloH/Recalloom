-- Each record has one in-flight projection and one published generation.
-- Existing records are enrolled separately in bounded keyset pages.
CREATE TABLE search_lexical_jobs (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  name TEXT NOT NULL,
  generation TEXT NOT NULL UNIQUE,
  projection INTEGER NOT NULL DEFAULT 1,
  next_ordinal INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT NOT NULL DEFAULT '',
  error TEXT
);

CREATE INDEX search_lexical_ready ON search_lexical_jobs(retry_at, record_id) WHERE attempts < 5;

CREATE TABLE search_lexical_publications (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  name TEXT NOT NULL,
  generation TEXT NOT NULL UNIQUE,
  projection INTEGER NOT NULL
);

-- FTS shadow rows are retired in bounded transactions. Record deletion
-- first removes the authoritative pointer through the foreign key above.
CREATE TABLE search_lexical_chunks (
  id INTEGER PRIMARY KEY,
  record_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  source_start INTEGER NOT NULL,
  source_end INTEGER NOT NULL,
  UNIQUE(generation, ordinal)
);

CREATE VIRTUAL TABLE search_lexical_fts USING fts5(
  title, body, tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE search_lexical_retired (generation TEXT PRIMARY KEY);

CREATE TRIGGER search_lexical_retire_job AFTER DELETE ON search_lexical_jobs
WHEN NOT EXISTS (SELECT 1 FROM search_lexical_publications p WHERE p.generation=OLD.generation)
BEGIN
  INSERT OR IGNORE INTO search_lexical_retired(generation) VALUES(OLD.generation);
END;
CREATE TRIGGER search_lexical_replace_job AFTER UPDATE OF generation ON search_lexical_jobs
WHEN NEW.generation<>OLD.generation
BEGIN
  INSERT OR IGNORE INTO search_lexical_retired(generation) VALUES(OLD.generation);
END;
CREATE TRIGGER search_lexical_retire_publication AFTER DELETE ON search_lexical_publications
BEGIN
  INSERT OR IGNORE INTO search_lexical_retired(generation) VALUES(OLD.generation);
END;
CREATE TRIGGER search_lexical_replace_publication AFTER UPDATE OF generation ON search_lexical_publications
WHEN NEW.generation<>OLD.generation
BEGIN
  INSERT OR IGNORE INTO search_lexical_retired(generation) VALUES(OLD.generation);
END;

CREATE TABLE search_lexical_backfill (
  id INTEGER PRIMARY KEY CHECK(id=1),
  cursor TEXT NOT NULL DEFAULT '',
  complete INTEGER NOT NULL DEFAULT 0 CHECK(complete IN (0,1)),
  rebuild INTEGER NOT NULL DEFAULT 0 CHECK(rebuild IN (0,1))
);
INSERT INTO search_lexical_backfill(id) VALUES(1);

CREATE TRIGGER search_lexical_insert AFTER INSERT ON record_contents
BEGIN
  INSERT INTO search_lexical_jobs(record_id,revision,name,generation)
    SELECT id,NEW.revision,name,lower(hex(randomblob(16))) FROM records
    WHERE id=NEW.record_id AND status<>'archived';
END;

CREATE TRIGGER search_lexical_edit AFTER UPDATE OF revision ON record_contents
WHEN NEW.revision<>OLD.revision
BEGIN
  INSERT INTO search_lexical_jobs(record_id,revision,name,generation)
    SELECT id,NEW.revision,name,lower(hex(randomblob(16))) FROM records
    WHERE id=NEW.record_id AND status<>'archived'
    ON CONFLICT(record_id) DO UPDATE SET revision=excluded.revision,name=excluded.name,
      generation=excluded.generation,projection=excluded.projection,next_ordinal=0,attempts=0,retry_at='',error=NULL;
END;

CREATE TRIGGER search_lexical_metadata AFTER UPDATE OF name,status ON records
WHEN NEW.name<>OLD.name OR (NEW.status='archived')<>(OLD.status='archived')
BEGIN
  DELETE FROM search_lexical_jobs WHERE record_id=NEW.id AND (
    NEW.status='archived' OR EXISTS (
      SELECT 1 FROM search_lexical_publications p JOIN record_contents c ON c.record_id=p.record_id
      WHERE p.record_id=NEW.id AND p.revision=c.revision AND p.name=NEW.name AND p.projection=1
    )
  );
  INSERT INTO search_lexical_jobs(record_id,revision,name,generation)
    SELECT NEW.id,revision,NEW.name,lower(hex(randomblob(16))) FROM record_contents
    WHERE record_id=NEW.id AND NEW.status<>'archived' AND NOT EXISTS (
      SELECT 1 FROM search_lexical_publications p WHERE p.record_id=NEW.id
        AND p.revision=record_contents.revision AND p.name=NEW.name AND p.projection=1
    )
    ON CONFLICT(record_id) DO UPDATE SET revision=excluded.revision,name=excluded.name,
      generation=excluded.generation,projection=excluded.projection,next_ordinal=0,attempts=0,retry_at='',error=NULL;
END;
