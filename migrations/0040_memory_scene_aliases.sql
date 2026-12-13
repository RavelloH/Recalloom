ALTER TABLE memory_scenes ADD COLUMN aliases_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(aliases_json) AND json_type(aliases_json)='array' AND json_array_length(aliases_json)<=12);
CREATE TABLE memory_scene_terms (
 scope_id TEXT NOT NULL, term TEXT NOT NULL, scene_id TEXT NOT NULL,
 PRIMARY KEY(scope_id,term,scene_id),
 FOREIGN KEY(scope_id,scene_id) REFERENCES memory_scenes(scope_id,id) ON DELETE CASCADE
);
CREATE INDEX memory_scene_terms_scene ON memory_scene_terms(scope_id,scene_id);
CREATE INDEX memory_scenes_recent ON memory_scenes(scope_id,updated_at DESC) WHERE status<>'archived';
INSERT INTO memory_scene_terms SELECT scope_id,lower(trim(name)),id FROM memory_scenes WHERE status<>'archived';
CREATE TRIGGER memory_scene_terms_insert AFTER INSERT ON memory_scenes WHEN NEW.status<>'archived' BEGIN
 INSERT OR IGNORE INTO memory_scene_terms VALUES(NEW.scope_id,lower(trim(NEW.name)),NEW.id);
 INSERT OR IGNORE INTO memory_scene_terms SELECT NEW.scope_id,lower(trim(value)),NEW.id FROM json_each(NEW.aliases_json) WHERE type='text' AND length(trim(value))>=2;
END;
CREATE TRIGGER memory_scene_terms_update AFTER UPDATE OF name,aliases_json,status ON memory_scenes BEGIN
 DELETE FROM memory_scene_terms WHERE scope_id=NEW.scope_id AND scene_id=NEW.id;
 INSERT OR IGNORE INTO memory_scene_terms SELECT NEW.scope_id,lower(trim(NEW.name)),NEW.id WHERE NEW.status<>'archived';
 INSERT OR IGNORE INTO memory_scene_terms SELECT NEW.scope_id,lower(trim(value)),NEW.id FROM json_each(NEW.aliases_json) WHERE NEW.status<>'archived' AND type='text' AND length(trim(value))>=2;
END;
