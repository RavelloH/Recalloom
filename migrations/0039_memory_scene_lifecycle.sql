-- Scene lifecycle is reversible; unknown legacy archive origin remains NULL.
ALTER TABLE memory_scenes ADD COLUMN archived_from TEXT
 CHECK(archived_from IS NULL OR (status='archived' AND archived_from IN ('active','dormant')));
-- Extend the ID-only tombstone ledger to prevent deleted scenes and checkpoints
-- from being resurrected by older Memory backups.
ALTER TABLE memory_tombstones RENAME TO memory_tombstones_v2;
CREATE TABLE memory_tombstones (
 scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
 kind TEXT NOT NULL CHECK(kind IN ('entry','source','scene')), id TEXT NOT NULL, forgotten_at TEXT NOT NULL,
 PRIMARY KEY(scope_id,kind,id)
);
INSERT INTO memory_tombstones SELECT * FROM memory_tombstones_v2;
DROP TABLE memory_tombstones_v2;
