import {z} from 'zod';
import type {Env} from '../types.js';
import {MemoryError,now,q,guard,requireScope,scopeGuard,batchOrExplain,type MemoryAccess} from './access.js';

/* Scenes (projects, topics, goals) and their checkpoints. Scenes organize memories; they
 * are not sessions, tags or folders. Assignment is explicit: the Curator must name a
 * scene handle or create a scene; similarity alone never merges or attaches. */

export type CheckpointItem={text:string;sourceIds:string[]};
export type NextItem=CheckpointItem&{status:'proposed'|'confirmed'};
export type Checkpoint={approval:CheckpointItem|null;verified:CheckpointItem[];next:NextItem[];constraintRefs:string[];resourceRefs:string[];stateRevision:number;updatedAt:string};
export type SceneSummary={id:string;kind:'persistent'|'goal';name:string;description:string;status:string;goalStatus:string|null;externalRef:string|null;stateRevision:number;
 updatedAt:string;checkpoint:Checkpoint|null};
type SceneRow={id:string;kind:'persistent'|'goal';name:string;description:string;status:string;goal_status:string|null;external_ref:string|null;state_revision:number;updated_at:string;
 approval_json:string|null;verified_json:string|null;next_json:string|null;constraint_refs:string|null;resource_refs:string|null;cp_revision:number|null;cp_updated:string|null};
const SELECT_SCENE=`SELECT s.id,s.kind,s.name,s.description,s.status,s.goal_status,s.external_ref,s.state_revision,s.updated_at,
 c.approval_json,c.verified_json,c.next_json,c.constraint_refs,c.resource_refs,c.state_revision AS cp_revision,c.updated_at AS cp_updated
 FROM memory_scenes s LEFT JOIN memory_checkpoints c ON c.scope_id=s.scope_id AND c.scene_id=s.id WHERE s.scope_id=?`;
export function sceneFromRow(r:SceneRow):SceneSummary{
 return {id:r.id,kind:r.kind,name:r.name,description:r.description,status:r.status,goalStatus:r.goal_status,externalRef:r.external_ref,stateRevision:r.state_revision,updatedAt:r.updated_at,
  checkpoint:r.cp_revision===null?null:{approval:r.approval_json?JSON.parse(r.approval_json):null,verified:JSON.parse(r.verified_json!),next:JSON.parse(r.next_json!),
   constraintRefs:JSON.parse(r.constraint_refs!),resourceRefs:JSON.parse(r.resource_refs!),stateRevision:r.cp_revision,updatedAt:r.cp_updated!}};
}
export async function loadScenes(env:Env,scopeId:string,where:string,...args:unknown[]){
 return (await q(env,SELECT_SCENE+' '+where,scopeId,...args).all<SceneRow>()).results.map(sceneFromRow);
}

export async function listScenes(env:Env,a:MemoryAccess,raw:unknown){
 const input=z.object({status:z.enum(['active','dormant','archived','all']).default('active'),limit:z.number().int().min(1).max(100).default(50)}).strict().parse(raw);
 await requireScope(env,a);
 const scenes=await loadScenes(env,a.scopeId,"AND (?='all' OR s.status=?) ORDER BY s.updated_at DESC LIMIT ?",input.status,input.status,input.limit);
 const counts=new Map((await q(env,'SELECT scene_id,count(*) n FROM memory_scene_members WHERE scope_id=? GROUP BY scene_id',a.scopeId).all<{scene_id:string;n:number}>()).results.map(r=>[r.scene_id,r.n]));
 return {items:scenes.map(s=>({...s,memories:counts.get(s.id)??0}))};
}
export async function readScene(env:Env,a:MemoryAccess,id:string){
 await requireScope(env,a);
 const [scene]=await loadScenes(env,a.scopeId,'AND s.id=?',id);
 if(!scene)throw new MemoryError('SCENE_NOT_FOUND');
 const members=(await q(env,`SELECT e.id,e.type,e.title,e.normative_force,e.status FROM memory_scene_members m JOIN memory_entries e ON e.scope_id=m.scope_id AND e.id=m.entry_id
  WHERE m.scope_id=? AND m.scene_id=? AND e.status IN ('active','retired') ORDER BY e.updated_at DESC LIMIT 100`,a.scopeId,id).all<Record<string,unknown>>()).results;
 return {...scene,members};
}

const statusInput=z.object({expectedStateRevision:z.number().int().min(1),status:z.enum(['active','dormant','archived']).optional(),
 goalStatus:z.enum(['proposed','active','paused','completed','cancelled']).optional(),externalRef:z.string().max(300).nullable().optional()}).strict()
 .refine(x=>x.status!==undefined||x.goalStatus!==undefined||x.externalRef!==undefined,'Nothing to change');
/** Owner changes scene lifecycle or links an external task. Goal completion is explicit. */
export async function updateScene(env:Env,a:MemoryAccess,id:string,raw:unknown){
 const input=statusInput.parse(raw);await requireScope(env,a);
 if(a.grantId)throw new MemoryError('OWNER_REQUIRED');
 const [scene]=await loadScenes(env,a.scopeId,'AND s.id=?',id);
 if(!scene)throw new MemoryError('SCENE_NOT_FOUND');
 if(input.goalStatus&&scene.kind!=='goal')throw new MemoryError('NOT_A_GOAL');
 await batchOrExplain(env,a,[scopeGuard(env,a),guard(env,'EXISTS(SELECT 1 FROM memory_scenes WHERE scope_id=? AND id=? AND state_revision=?)',a.scopeId,id,input.expectedStateRevision),
  q(env,`UPDATE memory_scenes SET status=COALESCE(?,status),goal_status=COALESCE(?,goal_status),external_ref=CASE WHEN ? THEN ? ELSE external_ref END,
   state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id=?`,input.status??null,input.goalStatus??null,input.externalRef!==undefined?1:0,input.externalRef??null,now(),a.scopeId,id)]);
 return readScene(env,a,id);
}

/* ---- Statement builders used by the curation commit (same D1 batch) ---- */
export const insertScene=(env:Env,scopeId:string,id:string,kind:'persistent'|'goal',name:string,ts:string)=>q(env,
 `INSERT INTO memory_scenes(scope_id,id,kind,name,goal_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,scopeId,id,kind,name,kind==='goal'?'active':null,ts,ts);
export const attachMembers=(env:Env,scopeId:string,sceneId:string,entryIds:string[],ts:string)=>q(env,
 `INSERT OR IGNORE INTO memory_scene_members(scope_id,scene_id,entry_id,created_at) SELECT ?,?,value,? FROM json_each(?)
  WHERE EXISTS(SELECT 1 FROM memory_entries e WHERE e.scope_id=? AND e.id=value)`,scopeId,sceneId,ts,JSON.stringify(entryIds),scopeId);
/** Field-level checkpoint patch with CAS against the revision shown to the model. */
export function patchCheckpoint(env:Env,scopeId:string,sceneId:string,expected:number|null,patch:{approval?:CheckpointItem|null;verified?:CheckpointItem[];next?:NextItem[];
 constraintRefs?:string[];sourceIds:string[]},ts:string):D1PreparedStatement[]{
 const fresh=expected===null;
 return [
  guard(env,fresh?'NOT EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND scene_id=?)':'EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND scene_id=? AND state_revision=?)',
   ...(fresh?[scopeId,sceneId]:[scopeId,sceneId,expected])),
  q(env,`INSERT INTO memory_checkpoints(scope_id,scene_id,updated_at) VALUES(?,?,?) ON CONFLICT(scope_id,scene_id) DO NOTHING`,scopeId,sceneId,ts),
  q(env,`UPDATE memory_checkpoints SET
    approval_json=CASE WHEN ? THEN ? ELSE approval_json END,
    verified_json=(SELECT json_group_array(json(value)) FROM (SELECT value,k FROM (SELECT value,k FROM (SELECT value,key AS k FROM json_each(verified_json) UNION ALL SELECT value,1000+key FROM json_each(?)) ORDER BY k DESC LIMIT 8) ORDER BY k)),
    next_json=CASE WHEN ? THEN ? ELSE next_json END,
    constraint_refs=(SELECT json_group_array(value) FROM (SELECT DISTINCT value FROM (SELECT value FROM json_each(constraint_refs) UNION SELECT value FROM json_each(?)))),
    source_ids=(SELECT json_group_array(value) FROM (SELECT DISTINCT value FROM (SELECT value FROM json_each(source_ids) UNION SELECT value FROM json_each(?)) LIMIT 60)),
    state_revision=state_revision+?,updated_at=? WHERE scope_id=? AND scene_id=?`,
   patch.approval!==undefined?1:0,patch.approval?JSON.stringify(patch.approval):null,JSON.stringify(patch.verified??[]),
   patch.next!==undefined?1:0,JSON.stringify(patch.next??[]),JSON.stringify(patch.constraintRefs??[]),JSON.stringify(patch.sourceIds),fresh?0:1,ts,scopeId,sceneId),
  q(env,'UPDATE memory_scenes SET updated_at=?,status=CASE WHEN status=\'dormant\' THEN \'active\' ELSE status END WHERE scope_id=? AND id=?',ts,scopeId,sceneId)
 ];
}

/** Owner-only permanent deletion of a scene and its checkpoint (which may quote the
 * conversation). Member memories are kept; only the organization is removed. */
export async function forgetScene(env:Env,a:MemoryAccess,id:string,raw:unknown){
 const input=z.object({expectedStateRevision:z.number().int().min(1),confirm:z.literal('FORGET')}).strict().parse(raw);
 await requireScope(env,a);
 if(a.grantId)throw new MemoryError('OWNER_REQUIRED');
 await batchOrExplain(env,a,[scopeGuard(env,a),guard(env,'EXISTS(SELECT 1 FROM memory_scenes WHERE scope_id=? AND id=? AND state_revision=?)',a.scopeId,id,input.expectedStateRevision),
  q(env,'UPDATE memory_sessions SET current_scene_id=NULL WHERE scope_id=? AND current_scene_id=?',a.scopeId,id),
  q(env,'DELETE FROM memory_scenes WHERE scope_id=? AND id=?',a.scopeId,id)]);
 return {id,forgotten:true};
}
