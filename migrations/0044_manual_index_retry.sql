-- An explicit retry keeps running while ordinary queue consumption is paused.
ALTER TABLE index_jobs ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
