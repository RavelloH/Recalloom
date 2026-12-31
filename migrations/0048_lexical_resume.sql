-- Keep the existing lexical projection and FTS index. Older pending jobs
-- recover their boundary once; new batches advance these coordinates atomically
-- with next_ordinal. A replacement generation invalidates the old checkpoint.
ALTER TABLE search_lexical_jobs ADD COLUMN resume_generation TEXT;
ALTER TABLE search_lexical_jobs ADD COLUMN resume_codepoint INTEGER NOT NULL DEFAULT 0;
ALTER TABLE search_lexical_jobs ADD COLUMN resume_utf16 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE search_lexical_jobs ADD COLUMN resume_tail INTEGER NOT NULL DEFAULT 0;

-- Exact name navigation can probe metadata without scanning record bodies.
CREATE INDEX search_lexical_navigation_name ON records(lower(name),id) WHERE status<>'archived';
