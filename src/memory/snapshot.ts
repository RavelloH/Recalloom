import {z} from 'zod';
import type {Env} from '../types.js';
import {sha256} from '../version.js';
import {MemoryError,now,q,guard,requireScope,scopeGuard,type MemoryAccess} from './access.js';
import {enqueueMemoryIndex} from './indexing.js';

/* recalloom-memory-snapshot-v3 (also imports v1/v2): an independent, owner-only backup of one Memory scope.
 * It is never part of the Knowledge snapshot (v5). OAuth grants are not exported (clients
 * re-authorize) and vectors are rebuilt from text. Import is all-or-nothing, additive, and
 * never resurrects anything the target scope has forgotten. */

export const MEMORY_SNAPSHOT_FORMAT='recalloom-memory-snapshot-v3';
const MAX_ENTRIES=5000;
const str=z.string(),nstr=z.string().nullable(),int=z.number().int();
const rows={
 entries:z.object({id:str,type:str,title:str,subject_id:nstr,attribute_key:nstr,qualifier_key:nstr,identity_key:nstr,cardinality:str,origin:str,
  status:str,freshness:str,core_policy:str,normative_force:str,applies_scope:str,body_revision:int,semantic_revision:int,state_revision:int,
  created_at:str,updated_at:str,last_verified_at:nstr,archived_from:z.enum(['active','retired','disputed']).nullable().optional()}).strict(),
 revisions:z.object({entry_id:str,semantic_revision:int,body_revision:int,content:str,content_sha256:str,change_kind:str,snapshot_json:str,actor_id:str,reason:str,mutation_id:str,recorded_at:str}).strict(),
 assertions:z.object({entry_id:str,semantic_revision:int,disposition:str,start_kind:str,valid_from:nstr,end_kind:str,valid_until:nstr,time_json:str}).strict(),
 sources:z.object({id:str,actor_id:str,source_kind:str,basis:str,content:str,content_sha256:str,observed_at:nstr,recorded_at:str,
  session_id:nstr,seq:int.nullable(),time_zone:nstr,processed_at:nstr}).strict(),
 sessions:z.object({id:str,actor_id:str,parent_id:nstr,captured_seq:int,processed_seq:int,created_at:str,updated_at:str}).strict(),
 deferred:z.object({id:str,session_id:nstr,source_ids:str,reason:str,state:str,offered:int,created_at:str,updated_at:str}).strict(),
 scenes:z.object({id:str,kind:str,name:str,description:str,status:str,goal_status:nstr,external_ref:nstr,state_revision:int,created_at:str,updated_at:str,archived_from:z.enum(['active','dormant']).nullable().optional(),aliases_json:str.optional()}).strict(),
 sceneMembers:z.object({scene_id:str,entry_id:str,created_at:str}).strict(),
 checkpoints:z.object({scene_id:str,approval_json:nstr,verified_json:str,next_json:str,constraint_refs:str,resource_refs:str,source_ids:str,state_revision:int,updated_at:str,reported_json:str.optional()}).strict(),
 evidence:z.object({entry_id:str,semantic_revision:int,source_id:str,recorded_at:str}).strict(),
 aliases:z.object({kind:str,alias:str,canonical:str,created_at:str}).strict(),
 tombstones:z.object({kind:str,id:str,forgotten_at:str}).strict(),
 events:z.object({entry_id:str,kind:str,actor_id:str,reason:str,recorded_at:str}).strict(),
 mutations:z.object({mutation_id:str,actor_id:str,payload_hash:str,receipt_json:str,committed_at:str}).strict()
};
const dataSchema=z.object(Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,z.array(v)])) as {[K in keyof typeof rows]:z.ZodArray<typeof rows[K]>}).extend({sceneHistory:z.array(z.object({scene_id:str,stream:z.enum(['scene','checkpoint']),revision:int,recorded_at:str,change_json:str}).strict()).optional()}).strict();
type SnapshotData=z.infer<typeof dataSchema>;
const bundleSchema=z.object({format:z.enum(['recalloom-memory-snapshot-v1','recalloom-memory-snapshot-v2',MEMORY_SNAPSHOT_FORMAT]),exportedAt:str,scopeId:str,
 watermark:z.object({entries:int,latestUpdate:nstr}).strict(),sha256:z.string().regex(/^[0-9a-f]{64}$/),data:dataSchema}).strict();
export type MemorySnapshot=z.infer<typeof bundleSchema>;

const SELECTS:Record<keyof SnapshotData,string>={
 entries:`SELECT e.id,e.type,e.title,e.subject_id,e.attribute_key,e.qualifier_key,e.identity_key,e.cardinality,e.origin,e.status,e.freshness,e.core_policy,
  e.normative_force,e.applies_scope,e.body_revision,e.semantic_revision,e.state_revision,e.created_at,e.updated_at,e.last_verified_at,e.archived_from
  FROM memory_entries e WHERE e.scope_id=? ORDER BY e.id`,
 revisions:'SELECT entry_id,semantic_revision,body_revision,content,content_sha256,change_kind,snapshot_json,actor_id,reason,mutation_id,recorded_at FROM memory_revisions WHERE scope_id=? ORDER BY entry_id,semantic_revision',
 assertions:'SELECT entry_id,semantic_revision,disposition,start_kind,valid_from,end_kind,valid_until,time_json FROM memory_assertions WHERE scope_id=? ORDER BY entry_id,semantic_revision',
 sources:'SELECT id,actor_id,source_kind,basis,content,content_sha256,observed_at,recorded_at,session_id,seq,time_zone,processed_at FROM memory_sources WHERE scope_id=? ORDER BY id',
 sessions:'SELECT id,actor_id,parent_id,captured_seq,processed_seq,created_at,updated_at FROM memory_sessions WHERE scope_id=? ORDER BY id',
 deferred:'SELECT id,session_id,source_ids,reason,state,offered,created_at,updated_at FROM memory_deferred WHERE scope_id=? ORDER BY id',
 scenes:'SELECT id,kind,name,description,status,goal_status,external_ref,state_revision,created_at,updated_at,archived_from,aliases_json FROM memory_scenes WHERE scope_id=? ORDER BY id',
 sceneMembers:'SELECT scene_id,entry_id,created_at FROM memory_scene_members WHERE scope_id=? ORDER BY scene_id,entry_id',
 checkpoints:'SELECT scene_id,approval_json,verified_json,next_json,constraint_refs,resource_refs,source_ids,state_revision,updated_at,reported_json FROM memory_checkpoints WHERE scope_id=? ORDER BY scene_id',
 evidence:'SELECT entry_id,semantic_revision,source_id,recorded_at FROM memory_evidence WHERE scope_id=? ORDER BY entry_id,semantic_revision,source_id',
 aliases:'SELECT kind,alias,canonical,created_at FROM memory_key_aliases WHERE scope_id=? ORDER BY kind,alias',
 tombstones:'SELECT kind,id,forgotten_at FROM memory_tombstones WHERE scope_id=? ORDER BY kind,id',
 events:'SELECT entry_id,kind,actor_id,reason,recorded_at FROM memory_events WHERE scope_id=? ORDER BY seq',
 mutations:'SELECT mutation_id,actor_id,payload_hash,receipt_json,committed_at FROM memory_mutations WHERE scope_id=? ORDER BY mutation_id',
 sceneHistory:'SELECT scene_id,stream,revision,recorded_at,change_json FROM memory_scene_history WHERE scope_id=? ORDER BY scene_id,stream,revision'
};
const KEYS=Object.keys(SELECTS) as (keyof SnapshotData)[];
const digest=(data:SnapshotData)=>sha256(JSON.stringify(data));
function legacyArchiveStatus(e:SnapshotData['entries'][number],assertions:Map<string,SnapshotData['assertions'][number]>,revisions:Map<string,SnapshotData['revisions'][number]>){
 if(e.status!=='withdrawn')return null;
 const key=e.id+'#'+e.semantic_revision;
 const a=assertions.get(key),r=revisions.get(key);
 const status=r?JSON.parse(r.snapshot_json).status:null;
 if(a?.disposition==='disputed')return 'disputed';
 if(a?.disposition==='current'&&status==='active')return 'active';
 if((a?.disposition==='valid_history'||a?.disposition==='retired_unknown')&&status==='retired')return 'retired';
 return null;
}

/** Consistent export: every table is read inside one D1 batch (one transaction, one query). */
export async function exportMemorySnapshot(env:Env,a:MemoryAccess):Promise<MemorySnapshot>{
 await requireScope(env,a);
 if(a.grantId)throw new MemoryError('OWNER_REQUIRED');
 const count=await q(env,'SELECT count(*) n FROM memory_entries WHERE scope_id=?',a.scopeId).first<{n:number}>();
 if((count?.n??0)>MAX_ENTRIES)throw new MemoryError('SNAPSHOT_TOO_LARGE');
 const results=await env.DB.batch(KEYS.map(k=>q(env,SELECTS[k],a.scopeId)));
 const data=Object.fromEntries(KEYS.map((k,i)=>[k,(results[i]!.results??[]).map(r=>({...r as object}))])) as SnapshotData;
 return {format:MEMORY_SNAPSHOT_FORMAT,exportedAt:now(),scopeId:a.scopeId,
  watermark:{entries:data.entries.length,latestUpdate:data.entries.map(e=>e.updated_at).sort().at(-1)??null},sha256:await digest(data),data};
}

type Conflict={kind:string;id:string};
/** Structural integrity and content hashes of the bundle itself, independent of the target. */
async function verifyBundle(bundle:MemorySnapshot){
 const d=bundle.data;
 if(await digest(d)!==bundle.sha256)throw new MemoryError('SNAPSHOT_HASH_MISMATCH');
 if(d.entries.length>MAX_ENTRIES)throw new MemoryError('SNAPSHOT_TOO_LARGE');
 const entries=new Map(d.entries.map(e=>[e.id,e])),sources=new Set(d.sources.map(s=>s.id));
 if(entries.size!==d.entries.length||sources.size!==d.sources.length)throw new MemoryError('SNAPSHOT_INVALID','Duplicate IDs');
 const revs=new Set(d.revisions.map(r=>r.entry_id+'#'+r.semantic_revision));
 const bad=(why:string)=>{throw new MemoryError('SNAPSHOT_INVALID',why);};
 for(const r of d.revisions){
  if(!entries.has(r.entry_id))bad('revision without entry');
  if(await sha256(r.content)!==r.content_sha256)bad('revision content hash');
 }
 for(const s of d.assertions)if(!revs.has(s.entry_id+'#'+s.semantic_revision))bad('assertion without revision');
 for(const v of d.evidence)if(!revs.has(v.entry_id+'#'+v.semantic_revision)||!sources.has(v.source_id))bad('dangling evidence');
 for(const e of d.entries){
  if(!revs.has(e.id+'#'+e.semantic_revision))bad('entry without current revision');
  if(e.archived_from!=null&&e.status!=='withdrawn')bad('archive status on non-archived entry');
  if(bundle.format!=='recalloom-memory-snapshot-v1'&&e.archived_from===undefined)bad('missing archive metadata');
 }
 for(const scene of d.scenes){
  if(scene.archived_from!=null&&scene.status!=='archived')bad('archive status on non-archived scene');
  if(bundle.format===MEMORY_SNAPSHOT_FORMAT&&scene.archived_from===undefined)bad('missing scene archive metadata');
  if(scene.aliases_json!==undefined){try{const aliases=JSON.parse(scene.aliases_json);if(!Array.isArray(aliases)||aliases.length>12||aliases.some(x=>typeof x!=='string'||x.trim().length<2||x.length>120))bad('invalid scene aliases');}catch{bad('invalid scene aliases');}}
 }
 const sceneIds=new Set(d.scenes.map(s=>s.id));
 if(d.tombstones.some(t=>!['entry','source','scene'].includes(t.kind)))bad('invalid tombstone kind');
 if(d.tombstones.some(t=>t.kind==='entry'?entries.has(t.id):t.kind==='source'?sources.has(t.id):sceneIds.has(t.id)))bad('live row also has a tombstone');

 const sceneMap=new Map(d.scenes.map(s=>[s.id,s])),cpMap=new Map(d.checkpoints.map(c=>[c.scene_id,c]));
 const flag=z.union([z.literal(0),z.literal(1)]).optional(),count=z.number().int().nonnegative().optional();
 const metadata=z.object({baseline:flag,status:z.enum(['active','dormant','archived']).optional(),goalStatus:z.enum(['proposed','active','paused','completed','cancelled']).nullable().optional(),
  nameChanged:flag,descriptionChanged:flag,aliasesChanged:flag,externalRefChanged:flag,statusChanged:flag,goalStatusChanged:flag,memberCount:count,
  approvalChanged:flag,verifiedChanged:flag,reportedChanged:flag,nextChanged:flag,constraintChanged:flag,resourceChanged:flag,approvalPresent:flag,
  verifiedCount:count,reportedCount:count,nextCount:count,constraintCount:count,resourceCount:count}).strict();
 const historyKeys=new Set<string>();
 for(const h of d.sceneHistory??[]){
  const max=h.stream==='scene'?sceneMap.get(h.scene_id)?.state_revision:cpMap.get(h.scene_id)?.state_revision,key=h.scene_id+'#'+h.stream+'#'+h.revision;
  if(!max||h.revision<Math.max(1,max-99)||h.revision>max||historyKeys.has(key))bad('invalid scene history revision');
  historyKeys.add(key);
  try{metadata.parse(JSON.parse(h.change_json));}catch{bad('invalid scene history metadata');}
 }
 const reportedSchema=z.array(z.object({text:z.string().trim().min(1).max(1000),sourceIds:z.array(z.string()).max(20)}).strict()).max(8);
 for(const c of d.checkpoints){if(c.reported_json===undefined)continue;try{const items=reportedSchema.parse(JSON.parse(c.reported_json));const refs=new Set(JSON.parse(c.source_ids) as string[]);if(items.some(i=>i.sourceIds.some(id=>!refs.has(id)||!sources.has(id))))bad('dangling reported progress source');}catch{bad('invalid reported progress');}}
 for(const s of d.sources)if(await sha256(s.content)!==s.content_sha256)bad('source content hash');
 for(const t of [d.assertions,d.evidence] as {entry_id:string}[][])
  for(const r of t)if(!entries.has(r.entry_id))bad('row without entry');
}

/** Preview (default) or import. Entries/sources tombstoned in the target are skipped
 * together with everything that depends on them; identical existing rows are skipped;
 * any other collision aborts the whole import. */
export async function importMemorySnapshot(env:Env,a:MemoryAccess,raw:unknown,dryRun=true){
 await requireScope(env,a);
 if(a.grantId)throw new MemoryError('OWNER_REQUIRED');
 const parsed=bundleSchema.safeParse(raw);
 if(!parsed.success)throw new MemoryError('SNAPSHOT_INVALID',parsed.error.issues.slice(0,5).map(i=>i.path.join('.')+': '+i.message).join('; '));
 const bundle=parsed.data,d=bundle.data;await verifyBundle(bundle);
 const ids=d.entries.map(e=>e.id),sourceIds=d.sources.map(s=>s.id);
 const [tomb,existingEntries,existingSources,identities]=await Promise.all([
  q(env,'SELECT kind,id FROM memory_tombstones WHERE scope_id=?',a.scopeId).all<{kind:string;id:string}>(),
  q(env,`SELECT e.id,e.state_revision,c.content_sha256 FROM memory_entries e JOIN memory_revisions c ON c.scope_id=e.scope_id AND c.entry_id=e.id AND c.semantic_revision=e.semantic_revision
   WHERE e.scope_id=? AND e.id IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(ids)).all<{id:string;state_revision:number;content_sha256:string}>(),
  q(env,'SELECT id,content_sha256 FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify(sourceIds)).all<{id:string;content_sha256:string}>(),
  q(env,"SELECT id,identity_key FROM memory_entries WHERE scope_id=? AND status='active' AND identity_key IS NOT NULL",a.scopeId).all<{id:string;identity_key:string}>()
 ]);
 const forgotten=new Set(tomb.results.map(t=>t.kind+':'+t.id));
 const conflicts:Conflict[]=[],skip=new Set<string>(),skipSources=new Set<string>();
 const deletedScenes=new Set([...forgotten].filter(x=>x.startsWith('scene:')).map(x=>x.slice(6)).concat(d.tombstones.filter(t=>t.kind==='scene').map(t=>t.id)));
 const liveSceneRows=(await q(env,'SELECT id FROM memory_scenes WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify(d.scenes.map(x=>x.id))).all<{id:string}>()).results;
 const liveSceneIds=new Set(liveSceneRows.map(x=>x.id));
 const keepScenes=d.scenes.filter(x=>!deletedScenes.has(x.id)&&!liveSceneIds.has(x.id));
 const keepSceneIds=new Set(keepScenes.map(x=>x.id));
 const tombstoneIds=(kind:string)=>d.tombstones.filter(t=>t.kind===kind).map(t=>t.id);
 const incomingTombstones=[['entry','memory_entries'],['source','memory_sources'],['scene','memory_scenes']] as const;
 // A restore is additive, never a destructive synchronization. Refuse a bundle
 // that would tombstone a live target row; explicit forgetting must occur first.
 for(const [kind,table] of incomingTombstones){const ids=tombstoneIds(kind);if(ids.length){const live=await q(env,'SELECT id FROM '+table+' WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify(ids)).all<{id:string}>();for(const x of live.results)conflicts.push({kind,id:x.id});}}
 const forgottenSkipped={entries:0,sources:0};
 for(const s of d.sources)if(forgotten.has('source:'+s.id)){skipSources.add(s.id);forgottenSkipped.sources++;}
 const taintedEntries=new Set(d.evidence.filter(v=>skipSources.has(v.source_id)).map(v=>v.entry_id));
 for(const e of d.entries){
  // Content tied to forgotten evidence is never resurrected.
  if(forgotten.has('entry:'+e.id)||taintedEntries.has(e.id)){skip.add(e.id);forgottenSkipped.entries++;}
 }
 const existing=new Map(existingEntries.results.map(r=>[r.id,r]));
 const currentHash=new Map(d.revisions.map(r=>[r.entry_id+'#'+r.semantic_revision,r.content_sha256]));
 for(const e of d.entries){
  if(skip.has(e.id))continue;
  const found=existing.get(e.id);
  if(found){if(found.state_revision===e.state_revision&&found.content_sha256===currentHash.get(e.id+'#'+e.semantic_revision))skip.add(e.id);else conflicts.push({kind:'entry',id:e.id});}
 }
 const incomingSources=new Map(d.sources.map(x=>[x.id,x]));
 for(const s of existingSources.results){
  const incoming=incomingSources.get(s.id)!;
  if(incoming.content_sha256===s.content_sha256)skipSources.add(s.id);else conflicts.push({kind:'source',id:s.id});
 }
 const activeIdentity=new Map(identities.results.map(r=>[r.identity_key,r.id]));
 for(const e of d.entries)if(!skip.has(e.id)&&e.status==='active'&&e.identity_key){
  const holder=activeIdentity.get(e.identity_key);
  if(holder&&holder!==e.id)conflicts.push({kind:'identity',id:e.id});
 }
 // Sources only used by skipped entries are not imported either.
 const keepEntries=d.entries.filter(e=>!skip.has(e.id)),keep=new Set(keepEntries.map(e=>e.id));
 // Interaction sources travel even without citing memories (they may be unprocessed).
 const neededSources=new Set([...d.evidence.filter(v=>keep.has(v.entry_id)).map(v=>v.source_id),...d.sources.filter(x=>x.session_id!==null).map(x=>x.id),
  ...d.checkpoints.filter(x=>keepSceneIds.has(x.scene_id)).flatMap(x=>JSON.parse(x.source_ids) as string[])]);
 const keepSources=d.sources.filter(s=>!skipSources.has(s.id)&&neededSources.has(s.id));
 const preview={dryRun,format:bundle.format,sha256:bundle.sha256,entries:keepEntries.length,sources:keepSources.length,
  skippedIdentical:skip.size-forgottenSkipped.entries,skippedForgotten:forgottenSkipped,conflicts:conflicts.slice(0,50),conflictCount:conflicts.length};
 if(dryRun)return preview;
 if(conflicts.length)throw new MemoryError('SNAPSHOT_CONFLICT');
 const ts=now(),S=a.scopeId,rowsOf=<T extends {entry_id:string}>(list:T[])=>list.filter(r=>keep.has(r.entry_id));
 const statements:D1PreparedStatement[]=[scopeGuard(env,a),
  guard(env,"NOT EXISTS(SELECT 1 FROM memory_tombstones WHERE scope_id=? AND kind='scene' AND id IN (SELECT value FROM json_each(?)))",S,JSON.stringify(keepScenes.map(x=>x.id))),
  guard(env,'NOT EXISTS(SELECT 1 FROM memory_scenes WHERE scope_id=? AND id IN (SELECT value FROM json_each(?)))',S,JSON.stringify(keepScenes.map(x=>x.id))),
  ...incomingTombstones.filter(([kind])=>tombstoneIds(kind).length>0).map(([kind,table])=>guard(env,'NOT EXISTS(SELECT 1 FROM '+table+' WHERE scope_id=? AND id IN (SELECT value FROM json_each(?)))',S,JSON.stringify(tombstoneIds(kind)))),
  // The target must not have forgotten anything we are about to write since the preview.
  guard(env,`NOT EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.scope_id=? AND ((t.kind='entry' AND t.id IN (SELECT value FROM json_each(?)))
   OR (t.kind='source' AND t.id IN (SELECT value FROM json_each(?)))))`,S,JSON.stringify([...keep]),JSON.stringify(keepSources.map(s=>s.id)))];
 for(const s of keepSources)statements.push(q(env,`INSERT INTO memory_sources(scope_id,id,actor_id,source_kind,basis,content,content_sha256,observed_at,recorded_at,session_id,seq,time_zone,processed_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,S,s.id,s.actor_id,s.source_kind,s.basis,s.content,s.content_sha256,s.observed_at,s.recorded_at,s.session_id,s.seq,s.time_zone,s.processed_at));
 // Session watermarks and deferred items restore as-is; existing ones win.
 for(const x of d.sessions)statements.push(q(env,'INSERT OR IGNORE INTO memory_sessions(scope_id,id,actor_id,parent_id,captured_seq,processed_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
  S,x.id,x.actor_id,x.parent_id,x.captured_seq,x.processed_seq,x.created_at,x.updated_at));
 // Scenes restore if absent; membership only for entries that exist after the import.
 for(const x of keepScenes)statements.push(q(env,`INSERT OR IGNORE INTO memory_scenes(scope_id,id,kind,name,description,status,goal_status,external_ref,state_revision,created_at,updated_at,archived_from,aliases_json)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,S,x.id,x.kind,x.name,x.description,x.status,x.goal_status,x.external_ref,x.state_revision,x.created_at,x.updated_at,x.archived_from??null,x.aliases_json??'[]'));
 // Sources forgotten in the target (or in the bundle) take their quoted text with them.
 const forgottenSources=new Set([...forgotten].filter(id=>id.startsWith('source:')).map(id=>id.slice(7)).concat(tombstoneIds('source')));
 const forgottenEntries=new Set([...forgotten].filter(id=>id.startsWith('entry:')).map(id=>id.slice(6)).concat(tombstoneIds('entry')));
 const cites=(ids:unknown)=>Array.isArray(ids)&&ids.some(id=>forgottenSources.has(String(id)));
 const keepItems=(json:string)=>JSON.stringify((JSON.parse(json) as {sourceIds?:unknown}[]).filter(i=>!cites(i.sourceIds)));
 for(const x of d.checkpoints.filter(x=>keepSceneIds.has(x.scene_id))){
  const approval=x.approval_json&&!cites((JSON.parse(x.approval_json) as {sourceIds?:unknown}).sourceIds)?x.approval_json:null;
  statements.push(q(env,`INSERT OR IGNORE INTO memory_checkpoints(scope_id,scene_id,approval_json,verified_json,next_json,constraint_refs,resource_refs,source_ids,state_revision,updated_at,reported_json)
  SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM memory_scenes WHERE scope_id=? AND id=?)`,S,x.scene_id,approval,keepItems(x.verified_json),keepItems(x.next_json),JSON.stringify((JSON.parse(x.constraint_refs) as string[]).filter(id=>!forgottenEntries.has(id)&&!taintedEntries.has(id))),x.resource_refs,
   JSON.stringify((JSON.parse(x.source_ids) as string[]).filter(id=>!forgottenSources.has(id))),x.state_revision,x.updated_at,keepItems(x.reported_json??'[]'),S,x.scene_id));
 }
 const membershipStatements=d.sceneMembers.filter(x=>keepSceneIds.has(x.scene_id)).map(x=>q(env,`INSERT OR IGNORE INTO memory_scene_members(scope_id,scene_id,entry_id,created_at)
  SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM memory_scenes WHERE scope_id=? AND id=?) AND EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=?)`,S,x.scene_id,x.entry_id,x.created_at,S,x.scene_id,S,x.entry_id));
 for(const x of d.deferred.filter(x=>!cites(JSON.parse(x.source_ids))))statements.push(q(env,'INSERT OR IGNORE INTO memory_deferred(scope_id,id,session_id,source_ids,reason,state,offered,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
  S,x.id,x.session_id,x.source_ids,x.reason,x.state,x.offered,x.created_at,x.updated_at));
 const assertionMap=new Map(d.assertions.map(a=>[a.entry_id+'#'+a.semantic_revision,a]));
 const revisionMap=new Map(d.revisions.map(r=>[r.entry_id+'#'+r.semantic_revision,r]));
 for(const e of keepEntries)statements.push(
  q(env,`INSERT INTO memory_entries(scope_id,id,type,title,subject_id,attribute_key,qualifier_key,identity_key,cardinality,origin,status,freshness,core_policy,normative_force,applies_scope,
   body_revision,semantic_revision,state_revision,created_at,updated_at,last_verified_at,archived_from) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
   S,e.id,e.type,e.title,e.subject_id,e.attribute_key,e.qualifier_key,e.identity_key,e.cardinality,e.origin,e.status,e.freshness,e.core_policy,e.normative_force,e.applies_scope,
   e.body_revision,e.semantic_revision,e.state_revision,e.created_at,e.updated_at,e.last_verified_at,e.archived_from===undefined?legacyArchiveStatus(e,assertionMap,revisionMap):e.archived_from));
 for(const r of rowsOf(d.revisions))statements.push(q(env,`INSERT INTO memory_revisions(scope_id,entry_id,semantic_revision,body_revision,content,content_sha256,change_kind,snapshot_json,actor_id,reason,mutation_id,recorded_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,S,r.entry_id,r.semantic_revision,r.body_revision,r.content,r.content_sha256,r.change_kind,r.snapshot_json,r.actor_id,r.reason,r.mutation_id,r.recorded_at));
 for(const s of rowsOf(d.assertions))statements.push(q(env,`INSERT INTO memory_assertions(scope_id,entry_id,semantic_revision,disposition,start_kind,valid_from,end_kind,valid_until,time_json)
  VALUES(?,?,?,?,?,?,?,?,?)`,S,s.entry_id,s.semantic_revision,s.disposition,s.start_kind,s.valid_from,s.end_kind,s.valid_until,s.time_json));
 for(const v of rowsOf(d.evidence))statements.push(q(env,'INSERT INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at) VALUES(?,?,?,?,?)',S,v.entry_id,v.semantic_revision,v.source_id,v.recorded_at));
 for(const x of d.aliases)statements.push(q(env,'INSERT OR IGNORE INTO memory_key_aliases(scope_id,kind,alias,canonical,created_at) VALUES(?,?,?,?,?)',S,x.kind,x.alias,x.canonical,x.created_at));
 // Forgetting recorded in the snapshot stays in force after restore.
 for(const t of d.tombstones)statements.push(q(env,'INSERT OR IGNORE INTO memory_tombstones(scope_id,kind,id,forgotten_at) VALUES(?,?,?,?)',S,t.kind,t.id,t.forgotten_at));
 for(const m of d.mutations)statements.push(q(env,'INSERT OR IGNORE INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',S,m.mutation_id,m.actor_id,m.payload_hash,m.receipt_json,m.committed_at));
 for(const ev of rowsOf(d.events))statements.push(q(env,'INSERT INTO memory_events(scope_id,entry_id,kind,actor_id,reason,recorded_at) VALUES(?,?,?,?,?,?)',S,ev.entry_id,ev.kind,ev.actor_id,ev.reason,ev.recorded_at));
 statements.push(q(env,"INSERT INTO memory_events(scope_id,entry_id,kind,actor_id,reason,recorded_at) SELECT ?,value,'restore',?,'snapshot import',? FROM json_each(?)",S,a.actorId,ts,JSON.stringify([...keep])));
 statements.push(...membershipStatements);
 // A v3 bundle with history restores only absent scenes. Older bundles retain generated baselines.
 const history=(d.sceneHistory??[]).filter(h=>keepSceneIds.has(h.scene_id));
 const historyScenes=[...new Set(history.map(h=>h.scene_id))];
 if(historyScenes.length)statements.push(q(env,"DELETE FROM memory_scene_history WHERE scope_id=? AND scene_id IN (SELECT value FROM json_each(?))",S,JSON.stringify(historyScenes)));
 for(const h of history)statements.push(q(env,'INSERT INTO memory_scene_history(scope_id,scene_id,stream,revision,recorded_at,change_json) VALUES(?,?,?,?,?,?)',S,h.scene_id,h.stream,h.revision,h.recorded_at,h.change_json));
 // Vectors are not part of the backup; imported entries are re-embedded.
 for(const id of keep)statements.push(enqueueMemoryIndex(env,S,id,ts));
 try{await env.DB.batch(statements);}
 catch(error){
  await requireScope(env,a);
  const message=String(error instanceof Error?error.message:error);
  if(/memory_write_conflict|memory_write_guard|UNIQUE constraint|PRIMARY KEY/i.test(message))throw new MemoryError('SNAPSHOT_CHANGED');
  throw error;
 }
 return {...preview,dryRun:false,imported:true};
}
