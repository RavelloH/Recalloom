-- When a job last left 'done', so queue age survives retries and repeated edits.
ALTER TABLE index_jobs ADD COLUMN queued_at TEXT;
UPDATE index_jobs SET queued_at=COALESCE(updated_at,created_at) WHERE state<>'done';
CREATE TRIGGER index_jobs_queued_insert AFTER INSERT ON index_jobs WHEN NEW.queued_at IS NULL
BEGIN
 UPDATE index_jobs SET queued_at=NEW.created_at WHERE id=NEW.id;
END;
CREATE TRIGGER index_jobs_queued_again AFTER UPDATE OF state ON index_jobs WHEN OLD.state='done' AND NEW.state<>'done'
BEGIN
 UPDATE index_jobs SET queued_at=COALESCE(NEW.updated_at,NEW.created_at) WHERE id=NEW.id;
END;
