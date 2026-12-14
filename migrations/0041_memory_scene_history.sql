-- Separate reported progress from verified outcomes.
ALTER TABLE memory_checkpoints ADD COLUMN reported_json TEXT NOT NULL DEFAULT '[]'
 CHECK(json_valid(reported_json) AND json_type(reported_json)='array' AND json_array_length(reported_json)<=8);
-- Metadata-only history: no copied checkpoint text, evidence IDs or member IDs.
CREATE TABLE memory_scene_history (
 scope_id TEXT NOT NULL, scene_id TEXT NOT NULL,
 stream TEXT NOT NULL CHECK(stream IN ('scene','checkpoint')),
 revision INTEGER NOT NULL CHECK(revision>0),
 recorded_at TEXT NOT NULL, change_json TEXT NOT NULL CHECK(json_valid(change_json)),
 PRIMARY KEY(scope_id,scene_id,stream,revision),
 FOREIGN KEY(scope_id,scene_id) REFERENCES memory_scenes(scope_id,id) ON DELETE CASCADE
);
INSERT INTO memory_scene_history SELECT scope_id,id,'scene',state_revision,updated_at,json_object('baseline',1,'status',status,'goalStatus',goal_status) FROM memory_scenes;
INSERT INTO memory_scene_history SELECT scope_id,scene_id,'checkpoint',state_revision,updated_at,json_object('baseline',1,'verifiedCount',json_array_length(verified_json),'reportedCount',0,'nextCount',json_array_length(next_json)) FROM memory_checkpoints;
CREATE TRIGGER memory_scene_history_insert AFTER INSERT ON memory_scenes BEGIN
 INSERT INTO memory_scene_history VALUES(NEW.scope_id,NEW.id,'scene',NEW.state_revision,NEW.updated_at,json_object('baseline',1,'status',NEW.status,'goalStatus',NEW.goal_status));
END;
CREATE TRIGGER memory_scene_history_update AFTER UPDATE ON memory_scenes WHEN NEW.state_revision<>OLD.state_revision BEGIN
 INSERT INTO memory_scene_history VALUES(NEW.scope_id,NEW.id,'scene',NEW.state_revision,NEW.updated_at,json_object('status',NEW.status,'goalStatus',NEW.goal_status,'nameChanged',NEW.name<>OLD.name,'descriptionChanged',NEW.description<>OLD.description,'aliasesChanged',NEW.aliases_json<>OLD.aliases_json,'externalRefChanged',NEW.external_ref IS NOT OLD.external_ref,'statusChanged',NEW.status<>OLD.status,'goalStatusChanged',NEW.goal_status IS NOT OLD.goal_status,'memberCount',(SELECT count(*) FROM memory_scene_members WHERE scope_id=NEW.scope_id AND scene_id=NEW.id)));
 DELETE FROM memory_scene_history WHERE scope_id=NEW.scope_id AND scene_id=NEW.id AND stream='scene' AND revision<=NEW.state_revision-100;
END;
CREATE TRIGGER memory_checkpoint_history_insert AFTER INSERT ON memory_checkpoints BEGIN
 INSERT INTO memory_scene_history VALUES(NEW.scope_id,NEW.scene_id,'checkpoint',NEW.state_revision,NEW.updated_at,json_object('baseline',1,'approvalPresent',NEW.approval_json IS NOT NULL,'verifiedCount',json_array_length(NEW.verified_json),'reportedCount',json_array_length(NEW.reported_json),'nextCount',json_array_length(NEW.next_json),'constraintCount',json_array_length(NEW.constraint_refs),'resourceCount',json_array_length(NEW.resource_refs)));
END;
CREATE TRIGGER memory_checkpoint_history_update AFTER UPDATE ON memory_checkpoints WHEN NEW.state_revision<>OLD.state_revision OR NEW.approval_json IS NOT OLD.approval_json OR NEW.verified_json<>OLD.verified_json OR NEW.reported_json<>OLD.reported_json OR NEW.next_json<>OLD.next_json OR NEW.constraint_refs<>OLD.constraint_refs OR NEW.resource_refs<>OLD.resource_refs BEGIN
 INSERT INTO memory_scene_history VALUES(NEW.scope_id,NEW.scene_id,'checkpoint',NEW.state_revision,NEW.updated_at,json_object('approvalChanged',NEW.approval_json IS NOT OLD.approval_json,'verifiedChanged',NEW.verified_json<>OLD.verified_json,'reportedChanged',NEW.reported_json<>OLD.reported_json,'nextChanged',NEW.next_json<>OLD.next_json,'constraintChanged',NEW.constraint_refs<>OLD.constraint_refs,'resourceChanged',NEW.resource_refs<>OLD.resource_refs,'approvalPresent',NEW.approval_json IS NOT NULL,'verifiedCount',json_array_length(NEW.verified_json),'reportedCount',json_array_length(NEW.reported_json),'nextCount',json_array_length(NEW.next_json),'constraintCount',json_array_length(NEW.constraint_refs),'resourceCount',json_array_length(NEW.resource_refs)))
 ON CONFLICT(scope_id,scene_id,stream,revision) DO UPDATE SET change_json=excluded.change_json,recorded_at=excluded.recorded_at;
 DELETE FROM memory_scene_history WHERE scope_id=NEW.scope_id AND scene_id=NEW.scene_id AND stream='checkpoint' AND revision<=NEW.state_revision-100;
END;
