-- Derived lineage is a projection of immutable first revisions, not another source of truth.
-- A forgotten original may leave an ID-only pointer in a surviving derived entry.
CREATE TABLE memory_derivations (
 scope_id TEXT NOT NULL, derived_id TEXT NOT NULL, original_id TEXT NOT NULL,
 original_revision INTEGER NOT NULL CHECK(original_revision>0),
 PRIMARY KEY(scope_id,derived_id,original_id,original_revision),
 FOREIGN KEY(scope_id,derived_id) REFERENCES memory_entries(scope_id,id) ON DELETE CASCADE
);
CREATE INDEX memory_derivations_original ON memory_derivations(scope_id,original_id,derived_id,original_revision);
INSERT OR IGNORE INTO memory_derivations
 SELECT r.scope_id,r.entry_id,json_extract(j.value,'$.id'),json_extract(j.value,'$.semanticRevision')
 FROM memory_revisions r JOIN memory_entries e ON e.scope_id=r.scope_id AND e.id=r.entry_id
 CROSS JOIN json_each(CASE WHEN json_type(r.snapshot_json,'$.derivedFrom')='array' THEN json_extract(r.snapshot_json,'$.derivedFrom') ELSE '[]' END) j
 WHERE r.semantic_revision=1 AND e.origin='derived' AND j.type='object'
 AND json_type(j.value,'$.id')='text' AND length(json_extract(j.value,'$.id'))=36
 AND lower(json_extract(j.value,'$.id')) NOT GLOB '*[^0-9a-f-]*'
 AND json_extract(j.value,'$.id')<>r.entry_id
 AND json_type(j.value,'$.semanticRevision')='integer' AND json_extract(j.value,'$.semanticRevision')>0;
CREATE TRIGGER memory_derivations_insert AFTER INSERT ON memory_revisions
 WHEN NEW.semantic_revision=1 AND json_type(NEW.snapshot_json,'$.derivedFrom')='array'
 AND EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=NEW.scope_id AND id=NEW.entry_id AND origin='derived')
 BEGIN
 INSERT OR IGNORE INTO memory_derivations
 SELECT NEW.scope_id,NEW.entry_id,json_extract(j.value,'$.id'),json_extract(j.value,'$.semanticRevision')
 FROM json_each(json_extract(NEW.snapshot_json,'$.derivedFrom')) j
 WHERE j.type='object' AND json_type(j.value,'$.id')='text' AND length(json_extract(j.value,'$.id'))=36
 AND lower(json_extract(j.value,'$.id')) NOT GLOB '*[^0-9a-f-]*'
 AND json_extract(j.value,'$.id')<>NEW.entry_id
 AND json_type(j.value,'$.semanticRevision')='integer' AND json_extract(j.value,'$.semanticRevision')>0;
 END;
-- Exact evidence matching can use hashes; never scan source bodies on an ordinary query.
CREATE INDEX memory_sources_confirmation ON memory_sources(scope_id,content_sha256,actor_id,recorded_at DESC,id)
 WHERE basis IN ('user-stated','user-corrected');
