-- Owner-controlled pauses for background automation.
CREATE TABLE background_controls (
  id INTEGER PRIMARY KEY CHECK(id=1),
  auto_tagging INTEGER NOT NULL DEFAULT 1 CHECK(auto_tagging IN (0,1)),
  index_paused INTEGER NOT NULL DEFAULT 0 CHECK(index_paused IN (0,1))
);
INSERT INTO background_controls(id) VALUES(1);
