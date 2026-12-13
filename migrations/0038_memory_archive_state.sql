-- Keep the old withdrawn projection for all existing recall/identity filters.
-- archived_from holds the independent assertion status, never rewritten by archiving.
ALTER TABLE memory_entries ADD COLUMN archived_from TEXT
 CHECK(archived_from IS NULL OR (status='withdrawn' AND archived_from IN ('active','retired','disputed')));
-- Recover legacy withdrawals only from the current assertion and immutable revision.
-- Ambiguous rows stay NULL and require review, rather than silently becoming active.
UPDATE memory_entries AS e SET archived_from=(
 SELECT CASE
 WHEN a.disposition='disputed' THEN 'disputed'
 WHEN a.disposition='current' AND json_extract(r.snapshot_json,'$.status')='active' THEN 'active'
 WHEN a.disposition IN ('valid_history','retired_unknown') AND json_extract(r.snapshot_json,'$.status')='retired' THEN 'retired'
 ELSE NULL END
 FROM memory_assertions a JOIN memory_revisions r
 ON r.scope_id=a.scope_id AND r.entry_id=a.entry_id AND r.semantic_revision=a.semantic_revision
 WHERE a.scope_id=e.scope_id AND a.entry_id=e.id AND a.semantic_revision=e.semantic_revision
) WHERE e.status='withdrawn';
