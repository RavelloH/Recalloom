-- Persist stable generation-local vector IDs and the accepted/verified watermarks.
CREATE TABLE index_upload_checkpoints (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  plan_id TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  total INTEGER NOT NULL,
  uploaded INTEGER NOT NULL DEFAULT 0,
  verified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(record_id,generation)
);
