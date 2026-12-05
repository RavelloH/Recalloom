-- Queue messages are hints; the index_jobs table remains authoritative.
CREATE TABLE index_wake (
  id INTEGER PRIMARY KEY CHECK(id=1),
  token TEXT,
  state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','queued','running')),
  expires_at TEXT
);
INSERT INTO index_wake(id) VALUES(1);
