-- Nullable offsets distinguish legacy chunks from new complete projections.
ALTER TABLE search_chunks ADD COLUMN source_start INTEGER;
ALTER TABLE search_chunks ADD COLUMN source_end INTEGER;
