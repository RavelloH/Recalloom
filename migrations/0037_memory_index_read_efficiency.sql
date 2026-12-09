-- Separate retry/lease minima and ordered garbage lookup.
CREATE INDEX memory_index_jobs_lease_due ON memory_index_jobs(state,lease_expires_at);
CREATE INDEX memory_vector_garbage_due ON memory_vector_garbage(COALESCE(next_retry_at,''));
