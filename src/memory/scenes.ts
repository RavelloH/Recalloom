import {z} from 'zod';
import type {Env} from '../types.js';
import {sha256} from '../version.js';
import {memoryIdSchema} from './model.js';
import {containsCredential} from './evidence-policy.js';
import {MemoryError,now,q,guard,requireScope,readScopeBatch,scopeGuard,batchOrExplain,requireMemoryManagement,canManageMemory,type MemoryAccess} from './access.js';

/* Scenes (projects, topics, goals) and their checkpoints. Scenes organize memories; they
 * are not sessions, tags or folders. Assignment is explicit: the Curator must name a
 * scene handle or create a scene; similarity alone never merges or attaches. */

export type CheckpointItem={text:string;sourceIds:string[]};
export type NextItem=CheckpointItem&{status:'proposed'|'confirmed'};
export type Checkpoint={approval:CheckpointItem|null;verified:CheckpointItem[];reported?:CheckpointItem[];next:NextItem[];constraintRefs:string[];resourceRefs:string[];stateRevision:number;updatedAt:string};
export type SceneSummary={id:string;kind:'persistent'|'goal';name:string;description:string;status:string;goalStatus:string|null;externalRef:string|null;stateRevision:number;
 updatedAt:string;archivedFrom?:string|null;aliases?:string[];checkpoint:Checkpoint|null};
export type SceneRow={id:string;kind:'persistent'|'goal';name:string;description:string;status:string;goal_status:string|null;external_ref:string|null;state_revision:number;updated_at:string;
 archived_from:string|null;aliases_json:string;approval_json:string|null;verified_json:string|null;reported_json:string|null;next_json:string|null;constraint_refs:string|null;resource_refs:string|null;cp_revision:number|null;cp_updated:string|null};
const SELECT_SCENE=`SELECT s.id,s.kind,s.name,s.description,s.status,s.goal_status,s.external_ref,s.state_revision,s.updated_at,s.archived_from,s.aliases_json,
 c.approval_json,c.verified_json,c.reported_json,c.next_json,c.constraint_refs,c.resource_refs,c.state_revision AS cp_revision,c.updated_at AS cp_updated
 FROM memory_scenes s LEFT JOIN memory_checkpoints c ON c.scope_id=s.scope_id AND c.scene_id=s.id WHERE s.scope_id=?`;
export function sceneFromRow(r:SceneRow):SceneSummary{
 return {id:r.id,kind:r.kind,name:r.name,description:r.description,status:r.status,goalStatus:r.goal_status,externalRef:r.external_ref,stateRevision:r.state_revision,updatedAt:r.updated_at,archivedFrom:r.archived_from,aliases:JSON.parse(r.aliases_json),
  checkpoint:r.cp_revision===null?null:{approval:r.approval_json?JSON.parse(r.approval_json):null,verified:JSON.parse(r.verified_json!),reported:JSON.parse(r.reported_json??'[]'),next:JSON.parse(r.next_json!),
   constraintRefs:JSON.parse(r.constraint_refs!),resourceRefs:JSON.parse(r.resource_refs!),stateRevision:r.cp_revision,updatedAt:r.cp_updated!}};
}
export async function loadScenes(env:Env,scopeId:string,where:string,...args:unknown[]){
 return (await q(env,SELECT_SCENE+' '+where,scopeId,...args).all<SceneRow>()).results.map(sceneFromRow);
}

export async function listScenes(env:Env,a:MemoryAccess,raw:unknown){
 const input=z.object({status:z.enum(['active','dormant','archived','all']).default('active'),limit:z.number().int().min(1).max(100).default(50)}).strict().parse(raw);
 const [result]=await readScopeBatch(env,a,[q(env,"SELECT x.*,(SELECT count(*) FROM memory_scene_members m WHERE m.scope_id=? AND m.scene_id=x.id) AS memories FROM ("+SELECT_SCENE+" AND (?='all' OR s.status=?) ORDER BY s.updated_at DESC LIMIT ?) x",a.scopeId,a.scopeId,input.status,input.status,input.limit)]);
 return {items:(result!.results as (SceneRow&{memories:number})[]).map(row=>({...sceneFromRow(row),memories:row.memories}))};
}
export async function readScene(env:Env,a:MemoryAccess,id:string){
 const [sceneResult,membersResult]=await readScopeBatch(env,a,[q(env,SELECT_SCENE+' AND s.id=?',a.scopeId,id),
 q(env,`SELECT e.id,e.type,e.title,e.normative_force,e.status FROM memory_scene_members m JOIN memory_entries e ON e.scope_id=m.scope_id AND e.id=m.entry_id
  WHERE m.scope_id=? AND m.scene_id=? AND (e.status IN ('active','retired') OR ?=1) ORDER BY e.updated_at DESC LIMIT 100`,a.scopeId,id,Number(canManageMemory(a)))]);
 const row=sceneResult!.results[0] as SceneRow|undefined;
 if(!row)throw new MemoryError('SCENE_NOT_FOUND');
 return {...sceneFromRow(row),members:membersResult!.results as Record<string,unknown>[]};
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
 return editScene(env,a,id,input);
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
    source_ids=(SELECT json_group_array(value) FROM (SELECT DISTINCT value FROM (SELECT value FROM json_each(source_ids) UNION SELECT value FROM json_each(?)))),
    state_revision=state_revision+?,updated_at=? WHERE scope_id=? AND scene_id=?`,
   patch.approval!==undefined?1:0,patch.approval?JSON.stringify(patch.approval):null,JSON.stringify(patch.verified??[]),
   patch.next!==undefined?1:0,JSON.stringify(patch.next??[]),JSON.stringify(patch.constraintRefs??[]),JSON.stringify(patch.sourceIds),fresh?0:1,ts,scopeId,sceneId),
  q(env,`UPDATE memory_checkpoints SET source_ids=(SELECT json_group_array(DISTINCT j.value) FROM json_tree(json_array(json(approval_json),json(verified_json),json(reported_json),json(next_json))) j WHERE j.type='text' AND j.path LIKE '%.sourceIds') WHERE scope_id=? AND scene_id=?`,scopeId,sceneId),
  q(env,'UPDATE memory_scenes SET updated_at=?,status=CASE WHEN status=\'dormant\' THEN \'active\' ELSE status END WHERE scope_id=? AND id=?',ts,scopeId,sceneId)
 ];
}

/** Deletion keeps member entries and records an ID-only tombstone. */
export const sceneForgetInput=z.object({expectedStateRevision:z.number().int().min(1),confirm:z.literal('FORGET'),dryRun:z.boolean().optional(),previewToken:z.string().regex(/^[0-9a-f]{64}$/).optional()}).strict();
export async function forgetScene(env:Env,a:MemoryAccess,id:string,raw:unknown){
 const x=sceneForgetInput.parse(raw);requireMemoryManagement(a);await requireScope(env,a);
 const scene=await readScene(env,a,id);
 if(scene.stateRevision!==x.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 const members=(await q(env,'SELECT entry_id FROM memory_scene_members WHERE scope_id=? AND scene_id=? ORDER BY entry_id',a.scopeId,id).all<{entry_id:string}>()).results.map(r=>r.entry_id);
 const checkpointRevision=scene.checkpoint?.stateRevision??null;
 const previewToken=await sha256(JSON.stringify([a.scopeId,a.scopeEpoch,a.grantId??null,a.actorId,id,scene.stateRevision,scene.status,checkpointRevision,members]));
 const preview={id,previewToken,memberMemoriesKept:members.length,checkpointDeleted:!!scene.checkpoint,irreversible:true};
 if(x.dryRun??Boolean(a.grantId))return {dryRun:true,...preview};
 if(a.grantId&&scene.status!=='archived')throw new MemoryError('ARCHIVE_REQUIRED');
 if(a.grantId&&!x.previewToken)throw new MemoryError('PREVIEW_REQUIRED');
 if(x.previewToken&&x.previewToken!==previewToken)throw new MemoryError('PREVIEW_CHANGED');
 await batchOrExplain(env,a,[scopeGuard(env,a),sceneGuard(env,a,id,x.expectedStateRevision),
  guard(env,checkpointRevision===null?'NOT EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND scene_id=?)':'EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND scene_id=? AND state_revision=?)',...(checkpointRevision===null?[a.scopeId,id]:[a.scopeId,id,checkpointRevision])),
  guard(env,'(SELECT count(*) FROM memory_scene_members WHERE scope_id=? AND scene_id=?)=? AND NOT EXISTS(SELECT 1 FROM memory_scene_members WHERE scope_id=? AND scene_id=? AND entry_id NOT IN (SELECT value FROM json_each(?)))',a.scopeId,id,members.length,a.scopeId,id,JSON.stringify(members)),
  q(env,'UPDATE memory_sessions SET current_scene_id=NULL WHERE scope_id=? AND current_scene_id=?',a.scopeId,id),
  q(env,'DELETE FROM memory_scenes WHERE scope_id=? AND id=?',a.scopeId,id),
  q(env,"INSERT OR IGNORE INTO memory_tombstones(scope_id,kind,id,forgotten_at) VALUES(?,'scene',?,?)",a.scopeId,id,now())]);
 return {dryRun:false,forgotten:true,...preview};
}

const sceneName=z.string().trim().min(1).max(120);
const sceneDescription=z.string().trim().max(1000);
const sceneAliases=z.array(z.string().trim().min(2).max(120)).max(12).transform(v=>[...new Map(v.map(x=>[x.replace(/[A-Z]/g,c=>c.toLowerCase()),x])).values()]);
const sceneStatus=z.enum(['active','dormant','archived']);
const sceneGoalStatus=z.enum(['proposed','active','paused','completed','cancelled']);
const sceneRevision=z.number().int().positive();
const sceneUuid=z.string().uuid();
export const sceneCreateInput=z.object({requestId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),kind:z.enum(['persistent','goal']),name:sceneName,description:sceneDescription.default(''),aliases:sceneAliases.default([]),goalStatus:sceneGoalStatus.optional()}).strict();
export const sceneEditInput=z.object({expectedStateRevision:sceneRevision,restore:z.literal(true).optional(),name:sceneName.optional(),description:sceneDescription.optional(),aliases:sceneAliases.optional(),status:sceneStatus.optional(),goalStatus:sceneGoalStatus.optional(),externalRef:z.string().max(300).nullable().optional()}).strict();
export const sceneMembersInput=z.object({expectedStateRevision:sceneRevision,mode:z.enum(['add','remove','replace']),entryIds:z.array(sceneUuid).max(100)}).strict();
const checkpointItemInput=z.object({text:z.string().trim().min(1).max(1000),sourceIds:z.array(memoryIdSchema).max(20)}).strict();
const nextItemInput=checkpointItemInput.extend({status:z.enum(['proposed','confirmed'])});
export const sceneCheckpointInput=z.object({expectedStateRevision:sceneRevision,expectedCheckpointRevision:sceneRevision.nullable(),
 approval:checkpointItemInput.nullable().optional(),verified:z.array(checkpointItemInput).max(8).optional(),reported:z.array(checkpointItemInput).max(8).optional(),next:z.array(nextItemInput).max(8).optional(),
 constraintRefs:z.array(sceneUuid).max(30).optional(),resourceRefs:z.array(z.string().max(300)).max(30).optional(),resourceRecordIds:z.array(z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)).max(30).optional()}).strict();

const ACTIVE_RULE="scope_id=? AND status='active' AND freshness='verified' AND normative_force<>'none' AND id IN (SELECT value FROM json_each(?))";
const sceneGuard=(env:Env,a:MemoryAccess,id:string,revision:number)=>guard(env,'EXISTS(SELECT 1 FROM memory_scenes WHERE scope_id=? AND id=? AND state_revision=?)',a.scopeId,id,revision);
async function sceneBatch(env:Env,a:MemoryAccess,statements:D1PreparedStatement[]){
 try{return await batchOrExplain(env,a,statements);}
 catch(e){if(/UNIQUE constraint failed:.*memory_scenes/i.test(String(e)))throw new MemoryError('SCENE_NAME_CONFLICT','A non-archived scene already uses this name.');throw e;}
}
export async function createScene(env:Env,a:MemoryAccess,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=sceneCreateInput.parse(raw);
 if(x.kind==='persistent'&&x.goalStatus)throw new MemoryError('NOT_A_GOAL');
 if(containsCredential(x.name+'\n'+x.description+'\n'+x.aliases.join(' ')))throw new MemoryError('INVALID_ARGUMENT','Do not store credentials.');
 const mutationId='scene-create:'+await sha256(JSON.stringify([a.grantId??'owner',a.actorId,x.requestId]));
 const digest=await sha256(JSON.stringify(x));
 const lookup=async()=>{
  const saved=await q(env,'SELECT actor_id,payload_hash,receipt_json FROM memory_mutations WHERE scope_id=? AND mutation_id=?',a.scopeId,mutationId).first<{actor_id:string;payload_hash:string;receipt_json:string}>();
  if(!saved)return null;
  if(saved.actor_id!==a.actorId||saved.payload_hash!==digest)throw new MemoryError('IDEMPOTENCY_CONFLICT');
  return readScene(env,a,JSON.parse(saved.receipt_json).sceneId);
 };
 const previous=await lookup();if(previous)return previous;
 const id=crypto.randomUUID(),ts=now();
 try{
  await sceneBatch(env,a,[scopeGuard(env,a),
   q(env,'INSERT INTO memory_scenes(scope_id,id,kind,name,description,aliases_json,goal_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',a.scopeId,id,x.kind,x.name,x.description,JSON.stringify(x.aliases),x.kind==='goal'?x.goalStatus??'active':null,ts,ts),
   q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',a.scopeId,mutationId,a.actorId,digest,JSON.stringify({mutationId,items:[],sceneId:id}),ts)]);
 }catch(e){await requireScope(env,a);const replay=await lookup();if(replay)return replay;throw e;}
 return readScene(env,a,id);
}
export async function editScene(env:Env,a:MemoryAccess,id:string,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=sceneEditInput.parse(raw);
 if(Object.keys(x).length===1)throw new MemoryError('INVALID_ARGUMENT','Nothing to change');
 const scene=await readScene(env,a,id);
 if(x.restore&&x.status)throw new MemoryError('INVALID_ARGUMENT','Choose restore or status');
 if(x.restore&&scene.status!=='archived')throw new MemoryError('INVALID_ARGUMENT','Scene is not archived');
 if(x.restore&&!scene.archivedFrom)throw new MemoryError('ARCHIVE_STATUS_UNKNOWN','Choose active or dormant explicitly for a legacy archive.');
 const status=x.restore?scene.archivedFrom:x.status;
 if(x.goalStatus&&scene.kind!=='goal')throw new MemoryError('NOT_A_GOAL');
 if(containsCredential((x.name??'')+'\n'+(x.description??'')+'\n'+(x.aliases??[]).join(' ')+'\n'+(x.externalRef??'')))throw new MemoryError('INVALID_ARGUMENT');
 // External resource pointers are currently opaque; only an owner may add them.
 if(a.grantId&&x.externalRef!=null&&x.externalRef!==scene.externalRef)throw new MemoryError('INSUFFICIENT_SCOPE','External links require owner management.');
 await sceneBatch(env,a,[scopeGuard(env,a),sceneGuard(env,a,id,x.expectedStateRevision),
  q(env,`UPDATE memory_scenes SET name=COALESCE(?,name),description=COALESCE(?,description),aliases_json=COALESCE(?,aliases_json),status=COALESCE(?,status),archived_from=CASE WHEN ?='archived' AND status<>'archived' THEN status WHEN ? IN ('active','dormant') THEN NULL ELSE archived_from END,goal_status=COALESCE(?,goal_status),external_ref=CASE WHEN ? THEN ? ELSE external_ref END,state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id=?`,x.name??null,x.description??null,x.aliases===undefined?null:JSON.stringify(x.aliases),status??null,status??null,status??null,x.goalStatus??null,Number(x.externalRef!==undefined),x.externalRef??null,now(),a.scopeId,id)]);
 return readScene(env,a,id);
}
export async function manageSceneMembers(env:Env,a:MemoryAccess,id:string,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=sceneMembersInput.parse(raw),ids=[...new Set(x.entryIds)],ts=now();
 if(x.mode!=='replace'&&!ids.length)throw new MemoryError('INVALID_ARGUMENT');
 const scene=await readScene(env,a,id);if(scene.status==='archived')throw new MemoryError('SCENE_ARCHIVED');
 const statements=[scopeGuard(env,a),sceneGuard(env,a,id,x.expectedStateRevision)];
 if(x.mode!=='remove')statements.push(guard(env,"(SELECT count(*) FROM memory_entries WHERE scope_id=? AND status<>'withdrawn' AND id IN (SELECT value FROM json_each(?)))=?",a.scopeId,JSON.stringify(ids),ids.length));
 if(x.mode==='replace'||x.mode==='remove')statements.push(q(env,'DELETE FROM memory_scene_members WHERE scope_id=? AND scene_id=? AND entry_id '+(x.mode==='replace'?'NOT IN':'IN')+' (SELECT value FROM json_each(?))',a.scopeId,id,JSON.stringify(ids)));
 if(x.mode!=='remove')statements.push(attachMembers(env,a.scopeId,id,ids,ts));
 statements.push(q(env,'UPDATE memory_scenes SET state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id=?',ts,a.scopeId,id));
 await sceneBatch(env,a,statements);
 return readScene(env,a,id);
}
export async function editSceneCheckpoint(env:Env,a:MemoryAccess,id:string,raw:unknown,notesRead=false){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=sceneCheckpointInput.parse(raw),scene=await readScene(env,a,id),old=scene.checkpoint;
 if(scene.status==='archived')throw new MemoryError('SCENE_ARCHIVED');
 if(Object.keys(x).length===2)throw new MemoryError('INVALID_ARGUMENT','Nothing to change');
 if((old?.stateRevision??null)!==x.expectedCheckpointRevision)throw new MemoryError('STALE_REVISION');
 const approval=x.approval===undefined?old?.approval??null:x.approval;
 const verified=x.verified??old?.verified??[],reported=x.reported??old?.reported??[],next=x.next??old?.next??[];
 // Carried-forward rules that stopped being active are dropped; explicit ones must be valid.
 const carried=x.constraintRefs===undefined&&old?.constraintRefs.length?(await q(env,'SELECT id FROM memory_entries WHERE '+ACTIVE_RULE,a.scopeId,JSON.stringify(old.constraintRefs)).all<{id:string}>()).results.map(r=>r.id):[];
 const constraints=[...new Set(x.constraintRefs??carried)];
 if(x.resourceRecordIds!==undefined&&x.resourceRefs!==undefined)throw new MemoryError('INVALID_ARGUMENT','Choose resourceRecordIds or resourceRefs, not both.');
 const priorResources=old?.resourceRefs??[];
 const resources=[...new Set(x.resourceRecordIds===undefined?x.resourceRefs??priorResources:[...priorResources.filter(v=>!v.startsWith('record:')),...x.resourceRecordIds.map(v=>'record:'+v.toLowerCase())])];
 if(resources.length>30)throw new MemoryError('INVALID_ARGUMENT','Too many resource references.');
 const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
 const subset=(items:unknown[],prior:unknown[])=>items.every(v=>prior.some(p=>equal(p,v)));
 // New trusted claims belong to the evidence-based path; management can remove or reorder
 // them, never manufacture a user approval or verified result.
 if(approval&&!equal(approval,old?.approval)||!subset(verified,old?.verified??[])||!subset(next.filter(n=>n.status==='confirmed'),old?.next??[]))
  throw new MemoryError('EVIDENCE_REQUIRED','New approval, confirmed next steps and verified progress require the evidence-based path.');
 const added=resources.filter(v=>!priorResources.includes(v)),recordIds=added.filter(v=>v.startsWith('record:')).map(v=>v.slice(7));
 if(a.grantId&&(added.some(v=>!v.startsWith('record:'))||recordIds.length&&!notesRead))throw new MemoryError('INSUFFICIENT_SCOPE','New record links require notes:read; arbitrary external references require owner management.');
 if(added.some(v=>containsCredential(v))||recordIds.some(v=>!sceneUuid.safeParse(v).success))throw new MemoryError('INVALID_ARGUMENT','Invalid resource reference.');
 if(recordIds.length){const existing=await q(env,"SELECT count(*) AS n FROM records WHERE status<>'archived' AND id IN (SELECT value FROM json_each(?))",JSON.stringify(recordIds)).first<{n:number}>();if(existing?.n!==recordIds.length)throw new MemoryError('RESOURCE_NOT_FOUND','A referenced record is missing or archived.');}
 if([...next,...reported].some(n=>containsCredential(n.text)))throw new MemoryError('INVALID_ARGUMENT');
 const sources=[...new Set([...(approval?[approval]:[]),...verified,...reported,...next].flatMap(v=>v.sourceIds))];
 if(sources.length>500)throw new MemoryError('INVALID_ARGUMENT','Too many checkpoint sources');
 const ts=now(),revision=old?old.stateRevision+1:1;
 const statements=[scopeGuard(env,a),sceneGuard(env,a,id,x.expectedStateRevision),
  guard(env,old?'EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND scene_id=? AND state_revision=?)':'NOT EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND scene_id=?)',...(old?[a.scopeId,id,old.stateRevision]:[a.scopeId,id])),
  guard(env,"(SELECT count(*) FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?)))=?",a.scopeId,JSON.stringify(sources),sources.length),
  ...(recordIds.length?[guard(env,"(SELECT count(*) FROM records WHERE status<>'archived' AND id IN (SELECT value FROM json_each(?)))=?",JSON.stringify(recordIds),recordIds.length)]:[]),
  guard(env,'(SELECT count(*) FROM memory_entries WHERE '+ACTIVE_RULE+')=?',a.scopeId,JSON.stringify(constraints),constraints.length),
  q(env,'INSERT INTO memory_checkpoints(scope_id,scene_id,approval_json,verified_json,reported_json,next_json,constraint_refs,resource_refs,source_ids,state_revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_id,scene_id) DO UPDATE SET approval_json=excluded.approval_json,verified_json=excluded.verified_json,reported_json=excluded.reported_json,next_json=excluded.next_json,constraint_refs=excluded.constraint_refs,resource_refs=excluded.resource_refs,source_ids=excluded.source_ids,state_revision=excluded.state_revision,updated_at=excluded.updated_at',a.scopeId,id,approval?JSON.stringify(approval):null,JSON.stringify(verified),JSON.stringify(reported),JSON.stringify(next),JSON.stringify(constraints),JSON.stringify(resources),JSON.stringify(sources),revision,ts),
  q(env,'UPDATE memory_scenes SET state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id=?',ts,a.scopeId,id)];
 await sceneBatch(env,a,statements);
 return readScene(env,a,id);
}

export async function scenesForMemories(env:Env,scopeId:string,entryIds:string[]){
 if(!entryIds.length)return [];
 const matches=(await q(env,`SELECT m.scene_id,count(*) AS hits FROM json_each(?) k
 CROSS JOIN memory_scene_members m ON m.scope_id=? AND m.entry_id=k.value
 CROSS JOIN memory_scenes s ON s.scope_id=m.scope_id AND s.id=m.scene_id
 CROSS JOIN memory_entries e ON e.scope_id=m.scope_id AND e.id=m.entry_id
 WHERE s.status<>'archived' AND e.status='active' AND e.freshness='verified' GROUP BY m.scene_id HAVING count(*)>=2 ORDER BY hits DESC,m.scene_id LIMIT 3`,JSON.stringify([...new Set(entryIds)].slice(0,12)),scopeId).all<{scene_id:string;hits:number}>()).results;
 if(!matches.length)return [];
 return loadScenes(env,scopeId,"AND s.status<>'archived' AND s.id IN (SELECT value FROM json_each(?))",JSON.stringify(matches.map(m=>m.scene_id)));
}

/** Bounded exact term lookup: ASCII token boundaries, CJK substring matching. */
export function sceneTermMatches(text:string,term:string){
 const t=term.trim().toLowerCase(),hay=text.toLowerCase();
 if(t.length<2)return false;
 let start=0;
 while(true){
  const at=hay.indexOf(t,start);if(at<0)return false;
  const before=hay[at-1]??'',after=hay[at+t.length]??'';
  if(!(/^[a-z0-9_]$/.test(t[0]!)&&/[a-z0-9_]/.test(before))&&!(/[a-z0-9_]$/.test(t)&&/[a-z0-9_]/.test(after)))return true;
  start=at+1;
 }
}
export function sceneLookupTerms(text:string){
 const bounded=text.length<=1200?text:text.slice(0,600)+' '+text.slice(-600),out=new Set<string>();
 const add=(s:string)=>{if(s.length>=2&&s.length<=120&&out.size<256)out.add(s.toLowerCase());};
 const parts=[...bounded.matchAll(/[a-zA-Z0-9][a-zA-Z0-9_.:-]*|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)];
 const words=parts.map(m=>m[0]);
 add(bounded.trim());
 for(const w of words.slice(0,64)){add(w);add(w.replace(/[.:-]+$/,''));}
 // Mixed-script names such as Lumen 记忆 can appear next to unsegmented Chinese text.
 for(let i=0;i+1<Math.min(parts.length,64);i++){
  const left=parts[i]!,right=parts[i+1]!,gap=bounded.slice(left.index!+left[0].length,right.index!);
  if(!/^\s*$/.test(gap))continue;
  const latin=/^[a-zA-Z0-9]/;
  if(latin.test(left[0])&&!latin.test(right[0]))for(let n=2;n<=Math.min(12,right[0].length);n++)add(left[0]+gap+right[0].slice(0,n));
  if(!latin.test(left[0])&&latin.test(right[0]))for(let n=2;n<=Math.min(12,left[0].length);n++)add(left[0].slice(-n)+gap+right[0]);
 }
 const latin=bounded.match(/[a-zA-Z0-9][a-zA-Z0-9_.:-]*(?:[ \t]+[a-zA-Z0-9][a-zA-Z0-9_.:-]*)*/g)??[];
 for(const run of latin){const w=run.split(/\s+/).slice(0,24);for(let n=2;n<=5;n++)for(let i=0;i+n<=w.length;i++)add(w.slice(i,i+n).join(' '));}
 const cjk=words.filter(w=>/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(w));
 for(let n=2;n<=12;n++)for(const w of cjk)for(let i=0;i+n<=Math.min(64,w.length)&&out.size<256;i++)add(w.slice(i,i+n));
 return [...out];
}
export function namedSceneQuery(env:Env,scopeId:string,text:string){
 const terms=sceneLookupTerms(text);
 return terms.length?q(env,SELECT_SCENE+" AND s.status<>'archived' AND s.id IN (SELECT t.scene_id FROM json_each(?) j CROSS JOIN memory_scene_terms t ON t.scope_id=? AND t.term=j.value GROUP BY t.scene_id LIMIT 32) LIMIT 32",scopeId,JSON.stringify(terms),scopeId):undefined;
}
export function matchNamedScenes(text:string,found:SceneSummary[],recent:SceneSummary[]=[]){
 return [...new Map([...found,...recent].map(s=>[s.id,s])).values()].filter(s=>s.status!=='archived'&&[s.name,...(s.aliases??[])].some(t=>sceneTermMatches(text,t))).slice(0,8);
}
export async function namedSceneCandidates(env:Env,scopeId:string,text:string,recent:SceneSummary[]=[]){
 const query=namedSceneQuery(env,scopeId,text);if(!query)return [];
 return matchNamedScenes(text,(await query.all<SceneRow>()).results.map(sceneFromRow),recent);
}

export const sceneHistoryInput=z.object({stream:z.enum(['scene','checkpoint']).default('scene'),beforeRevision:z.number().int().positive().optional(),limit:z.number().int().min(1).max(100).default(30)}).strict();
export async function sceneHistory(env:Env,a:MemoryAccess,id:string,raw:unknown){
 const input=sceneHistoryInput.parse(raw);
 const [exists,result]=await readScopeBatch(env,a,[q(env,'SELECT 1 AS found FROM memory_scenes WHERE scope_id=? AND id=?',a.scopeId,id),
 q(env,'SELECT revision,recorded_at,change_json FROM memory_scene_history WHERE scope_id=? AND scene_id=? AND stream=? AND revision<? ORDER BY revision DESC LIMIT ?',a.scopeId,id,input.stream,input.beforeRevision??Number.MAX_SAFE_INTEGER,input.limit+1)]);
 if(!exists!.results.length)throw new MemoryError('SCENE_NOT_FOUND');
 const rows=result!.results as {revision:number;recorded_at:string;change_json:string}[];
 const page=rows.slice(0,input.limit);
 return {id,stream:input.stream,retention:100,items:page.map(r=>({revision:r.revision,recordedAt:r.recorded_at,change:JSON.parse(r.change_json)})),nextBeforeRevision:rows.length>input.limit?page.at(-1)!.revision:null};
}
