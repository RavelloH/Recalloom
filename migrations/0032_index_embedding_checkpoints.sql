-- Only new publications have a proven embedding input hash; legacy rows stay NULL.
ALTER TABLE search_chunks ADD COLUMN embedding_hash TEXT;
CREATE INDEX search_chunks_embedding_hash ON search_chunks(record_id,embedding_hash);
-- Temporary per-generation values. Keep one vector per exact input, not per occurrence.
CREATE TABLE index_embedding_checkpoints (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  embedding_hash TEXT NOT NULL,
  vector TEXT NOT NULL,
  PRIMARY KEY(record_id,generation,embedding_hash)
);
