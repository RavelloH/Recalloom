-- Semantic neighbours computed from existing vectors, so the graph reads D1 only.
CREATE TABLE record_neighbors (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  related_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  score REAL NOT NULL,
  PRIMARY KEY(record_id,related_id)
);
CREATE INDEX record_neighbors_related ON record_neighbors(related_id);

-- chunk_id is the first chunk the neighbours were computed from; a reindex changes it.
CREATE TABLE record_neighbor_state (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  chunk_id TEXT NOT NULL,
  computed_at TEXT NOT NULL
);
