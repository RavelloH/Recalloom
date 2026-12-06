-- Additive: staging has already applied 0035. Old published manifests
-- lack read confirmation; revalidate via a new generation, without deleting them.
CREATE TABLE memory_index_checkpoints (
 scope_id TEXT NOT NULL, entry_id TEXT NOT NULL, generation INTEGER NOT NULL,
 projection_hash TEXT NOT NULL, vector_ids TEXT NOT NULL CHECK(json_valid(vector_ids)),
 embeddings TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(embeddings)),
 uploaded INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(scope_id,entry_id,generation),
 FOREIGN KEY(scope_id,entry_id) REFERENCES memory_index_jobs(scope_id,entry_id) ON DELETE CASCADE
);
UPDATE memory_index_jobs SET generation=generation+1,state='pending',published_hash=NULL,
 attempts=0,next_retry_at=NULL,last_error=NULL,lease_token=NULL,lease_expires_at=NULL;
