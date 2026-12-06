-- Memory is independent of Knowledge records and is not exposed by existing APIs.
CREATE TABLE memory_scopes (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1 CHECK(epoch>=1),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','withdrawn')),
  created_at TEXT NOT NULL
);
INSERT INTO memory_scopes(id,owner_id,created_at) VALUES('owner','owner',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
CREATE TABLE memory_entries (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('fact','episode','decision','preference','constraint','experience','intention')),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  subject_id TEXT, attribute_key TEXT, qualifier_key TEXT, identity_key TEXT,
  cardinality TEXT NOT NULL CHECK(cardinality IN ('single','multi','none')),
  origin TEXT NOT NULL DEFAULT 'source' CHECK(origin IN ('source','derived')),
  status TEXT NOT NULL CHECK(status IN ('active','retired','disputed','withdrawn')),
  freshness TEXT NOT NULL CHECK(freshness IN ('verified','unverified','needs_review')),
  core_policy TEXT NOT NULL DEFAULT 'none' CHECK(core_policy IN ('none','relevant','pinned')),
  -- Orthogonal to type: the constraint recall channel selects by force, never by type.
  normative_force TEXT NOT NULL DEFAULT 'none' CHECK(normative_force IN ('must_not','must','should','prefer','none')),
  applies_scope TEXT NOT NULL DEFAULT 'global' CHECK(applies_scope IN ('global','scenes')),
  body_revision INTEGER NOT NULL CHECK(body_revision>=1),
  semantic_revision INTEGER NOT NULL CHECK(semantic_revision>=1),
  state_revision INTEGER NOT NULL CHECK(state_revision>=semantic_revision),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_verified_at TEXT,
  PRIMARY KEY(scope_id,id),
  CHECK(identity_key IS NULL OR (cardinality='single' AND subject_id IS NOT NULL AND attribute_key IS NOT NULL))
);
CREATE UNIQUE INDEX memory_active_identity ON memory_entries(scope_id,identity_key) WHERE status='active' AND identity_key IS NOT NULL;
CREATE INDEX memory_entries_status ON memory_entries(scope_id,status,updated_at,id);
CREATE INDEX memory_entries_subject ON memory_entries(scope_id,subject_id,attribute_key,status);
CREATE INDEX memory_entries_force ON memory_entries(scope_id,normative_force,status) WHERE normative_force<>'none';
-- Per-client authorization. Revoking one OAuth grant fences only that grant's
-- in-flight writes; scope epoch is reserved for scope-wide events.
CREATE TABLE memory_grants (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  grant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  capabilities TEXT NOT NULL CHECK(json_valid(capabilities)),
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, revoked_at TEXT,
  PRIMARY KEY(scope_id,grant_id)
);
-- Server-side identity key normalization: alias -> canonical per scope and key kind.
CREATE TABLE memory_key_aliases (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('subject','attribute','qualifier')),
  alias TEXT NOT NULL, canonical TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,kind,alias), CHECK(alias<>canonical)
);
-- Forgotten identities. Holds no forgotten content; blocks replay and import resurrection.
CREATE TABLE memory_tombstones (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('entry','source')), id TEXT NOT NULL, forgotten_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,kind,id)
);
-- State-only audit (withdraw, restore, forget). Never stores titles or bodies.
CREATE TABLE memory_events (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('withdraw','restore','forget')),
  actor_id TEXT NOT NULL, reason TEXT NOT NULL CHECK(length(reason)<=500), recorded_at TEXT NOT NULL
);
CREATE INDEX memory_events_entry ON memory_events(scope_id,entry_id,seq);
-- One immutable row per semantic revision, holding that revision's full body.
-- Memory bodies are short and rarely rewritten, so no text-version deltas are kept:
-- recall reads only the current revision; history and point-in-time reads are direct.
CREATE TABLE memory_revisions (
  scope_id TEXT NOT NULL, entry_id TEXT NOT NULL, semantic_revision INTEGER NOT NULL CHECK(semantic_revision>=1),
  body_revision INTEGER NOT NULL CHECK(body_revision>=1),
  content TEXT NOT NULL CHECK(length(content)>0 AND length(CAST(content AS BLOB))<=16384),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
  change_kind TEXT NOT NULL CHECK(change_kind IN ('create','correct','supersede','refine','invalidate')),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), actor_id TEXT NOT NULL,
  reason TEXT NOT NULL, mutation_id TEXT NOT NULL, recorded_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,entry_id,semantic_revision),
  FOREIGN KEY(scope_id,entry_id) REFERENCES memory_entries(scope_id,id) ON DELETE CASCADE
);
CREATE TABLE memory_assertions (
  scope_id TEXT NOT NULL, entry_id TEXT NOT NULL, semantic_revision INTEGER NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('current','valid_history','corrected_error','refined','retired_unknown','disputed','withdrawn')),
  start_kind TEXT NOT NULL CHECK(start_kind IN ('known','unknown','unbounded')),
  valid_from TEXT, end_kind TEXT NOT NULL CHECK(end_kind IN ('known','unknown','unbounded')),
  valid_until TEXT, time_json TEXT NOT NULL CHECK(json_valid(time_json)),
  PRIMARY KEY(scope_id,entry_id,semantic_revision),
  FOREIGN KEY(scope_id,entry_id,semantic_revision) REFERENCES memory_revisions(scope_id,entry_id,semantic_revision) ON DELETE CASCADE,
  CHECK((start_kind='known' AND valid_from IS NOT NULL) OR (start_kind<>'known' AND valid_from IS NULL)),
  CHECK((end_kind='known' AND valid_until IS NOT NULL) OR (end_kind<>'known' AND valid_until IS NULL)),
  CHECK(valid_from IS NULL OR valid_until IS NULL OR valid_from<valid_until)
);
CREATE INDEX memory_assertions_time ON memory_assertions(scope_id,disposition,valid_from,valid_until);
CREATE TABLE memory_sources (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  id TEXT NOT NULL, actor_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('manual','interaction','observation')),
  basis TEXT NOT NULL CHECK(basis IN ('user-stated','user-corrected','observed','assistant-reported','external-reported','inferred')),
  content TEXT NOT NULL CHECK(length(CAST(content AS BLOB))<=16384),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
  observed_at TEXT, recorded_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,id)
);
CREATE TABLE memory_evidence (
  scope_id TEXT NOT NULL, entry_id TEXT NOT NULL, semantic_revision INTEGER NOT NULL,
  source_id TEXT NOT NULL, recorded_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,entry_id,semantic_revision,source_id),
  FOREIGN KEY(scope_id,entry_id,semantic_revision) REFERENCES memory_revisions(scope_id,entry_id,semantic_revision) ON DELETE CASCADE,
  FOREIGN KEY(scope_id,source_id) REFERENCES memory_sources(scope_id,id) ON DELETE RESTRICT
);
CREATE INDEX memory_evidence_source ON memory_evidence(scope_id,source_id);
CREATE TABLE memory_mutations (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  mutation_id TEXT NOT NULL, actor_id TEXT NOT NULL, payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)), committed_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,mutation_id)
);
-- Inserting 0 deliberately aborts the whole D1 batch on a failed CAS.
CREATE TABLE memory_write_guard(id INTEGER PRIMARY KEY CONSTRAINT memory_write_conflict CHECK(id=1));
CREATE TABLE memory_history_guard(id INTEGER PRIMARY KEY CONSTRAINT memory_history_conflict CHECK(id=1));
-- Memory vector index outbox. Registered inside the same D1 batch as the mutation, so
-- committed text is readable at once and indexing catches up asynchronously. Separate
-- from Knowledge index tables (whose checkpoints reference records). D1 stays the
-- authority: recall re-validates every vector hit against current entry state.
CREATE TABLE memory_index_jobs (
  scope_id TEXT NOT NULL, entry_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','running','retry','done','failed')),
  generation INTEGER NOT NULL CHECK(generation>=1),
  published_generation INTEGER, published_hash TEXT,
  vector_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(vector_ids)),
  attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, lease_token TEXT, lease_expires_at TEXT,
  last_error TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,entry_id),
  FOREIGN KEY(scope_id,entry_id) REFERENCES memory_entries(scope_id,id) ON DELETE CASCADE
);
CREATE INDEX memory_index_jobs_due ON memory_index_jobs(state,next_retry_at,lease_expires_at);
-- Vector IDs awaiting deletion (superseded generations, forgotten entries). Holds no text.
CREATE TABLE memory_vector_garbage (
  vector_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT
);
-- Host conversation containers (Hermes sessions). A session is only a source container;
-- it never implies a scene. Sequence numbers come from the host's durable ledger.
CREATE TABLE memory_sessions (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  id TEXT NOT NULL, actor_id TEXT NOT NULL, parent_id TEXT,
  captured_seq INTEGER NOT NULL DEFAULT 0, processed_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,id), CHECK(processed_seq<=captured_seq)
);
-- Interaction sources gain a host position and a processing state. Existing manual
-- sources keep NULLs. Unprocessed interactions are never cleaned up.
ALTER TABLE memory_sources ADD COLUMN session_id TEXT;
ALTER TABLE memory_sources ADD COLUMN seq INTEGER;
ALTER TABLE memory_sources ADD COLUMN time_zone TEXT;
ALTER TABLE memory_sources ADD COLUMN processed_at TEXT;
CREATE UNIQUE INDEX memory_sources_position ON memory_sources(scope_id,session_id,seq) WHERE session_id IS NOT NULL;
CREATE INDEX memory_sources_pending ON memory_sources(scope_id,session_id,processed_at,seq);
-- A candidate set binds one Curator call to: grant, sources, and the exact entries and
-- revisions shown to the model under short handles. Commit accepts only these.
CREATE TABLE memory_candidate_sets (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  id TEXT NOT NULL, actor_id TEXT NOT NULL, grant_id TEXT, session_id TEXT NOT NULL,
  source_ids TEXT NOT NULL CHECK(json_valid(source_ids)),
  handles TEXT NOT NULL CHECK(json_valid(handles)),
  prompt_version TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, committed_mutation TEXT,
  PRIMARY KEY(scope_id,id)
);
-- Evidence the Curator could not safely apply. Re-offered with later batches; after the
-- retry limit or age it is dropped (kept as evidence, no longer offered). No human queue.
CREATE TABLE memory_deferred (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  id TEXT NOT NULL, session_id TEXT, source_ids TEXT NOT NULL CHECK(json_valid(source_ids)),
  reason TEXT NOT NULL CHECK(length(reason)<=500), state TEXT NOT NULL CHECK(state IN ('open','resolved','dropped')),
  offered INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,id)
);
CREATE INDEX memory_deferred_open ON memory_deferred(scope_id,session_id,state,created_at);
-- Scenes organize memories across sessions and projects (many-to-many). A goal is a scene
-- kind with its own lifecycle; scene status and goal status are independent.
CREATE TABLE memory_scenes (
  scope_id TEXT NOT NULL REFERENCES memory_scopes(id) ON DELETE RESTRICT,
  id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('persistent','goal')),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120), description TEXT NOT NULL DEFAULT '' CHECK(length(description)<=1000),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','dormant','archived')),
  goal_status TEXT CHECK(goal_status IN ('proposed','active','paused','completed','cancelled')),
  external_ref TEXT CHECK(external_ref IS NULL OR length(external_ref)<=300),
  state_revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,id), CHECK((kind='goal')=(goal_status IS NOT NULL))
);
CREATE UNIQUE INDEX memory_scenes_name ON memory_scenes(scope_id,lower(name)) WHERE status<>'archived';
CREATE TABLE memory_scene_members (
  scope_id TEXT NOT NULL, scene_id TEXT NOT NULL, entry_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,scene_id,entry_id),
  FOREIGN KEY(scope_id,scene_id) REFERENCES memory_scenes(scope_id,id) ON DELETE CASCADE,
  FOREIGN KEY(scope_id,entry_id) REFERENCES memory_entries(scope_id,id) ON DELETE CASCADE
);
CREATE INDEX memory_scene_members_entry ON memory_scene_members(scope_id,entry_id);
-- Task-resumption state that only memory holds. Progress and to-dos stay in the task
-- system (resource_refs); approval is never execution permission; "next" separates what
-- the assistant proposed from what the user confirmed.
CREATE TABLE memory_checkpoints (
  scope_id TEXT NOT NULL, scene_id TEXT NOT NULL,
  approval_json TEXT CHECK(approval_json IS NULL OR json_valid(approval_json)),
  verified_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(verified_json)),
  next_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(next_json)),
  constraint_refs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(constraint_refs)),
  resource_refs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(resource_refs)),
  source_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_ids)),
  state_revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
  PRIMARY KEY(scope_id,scene_id),
  FOREIGN KEY(scope_id,scene_id) REFERENCES memory_scenes(scope_id,id) ON DELETE CASCADE
);
ALTER TABLE memory_sessions ADD COLUMN current_scene_id TEXT;
