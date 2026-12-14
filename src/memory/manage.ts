import {z} from 'zod';
import type {Env} from '../types.js';
import {sha256} from '../version.js';
import {intervalSchema} from './time.js';
import {memoryKeySchema,memoryTypes,normativeForces} from './model.js';
import {MemoryError,now,q,guard,requireScope,readScopeBatch,scopeGuard,batchOrExplain,canManageMemory,requireMemoryManagement,type MemoryAccess} from './access.js';
import {retireMemoryVectors} from './indexing.js';

/* Explicit management. Archive is reversible; permanent deletion requires owner or renewed agent authorization and is never a Curator operation. */

const cursorSchema=z.object({u:z.string(),i:z.string()}).strict();
const encodeCursor=(u:string,i:string)=>btoa(JSON.stringify({u,i}));
function decodeCursor(cursor:string|undefined){
 if(!cursor)return null;
 try{return cursorSchema.parse(JSON.parse(atob(cursor)));}catch{throw new MemoryError('INVALID_CURSOR');}
}
export const listMemoryInput=z.object({
 status:z.enum(['active','retired','disputed','withdrawn','archived','all']).default('active'),
 type:z.enum(memoryTypes).optional(),
 normativeForce:z.enum(normativeForces).optional(),
 query:z.string().trim().min(1).max(200).optional(),
 limit:z.number().int().min(1).max(100).default(50),
 cursor:z.string().max(1024).optional()
}).strict();
type ListRow={id:string;type:string;title:string;subject_id:string|null;attribute_key:string|null;qualifier_key:string|null;cardinality:string;
 status:string;archived_from:string|null;freshness:string;core_policy:string;normative_force:string;state_revision:number;semantic_revision:number;body_revision:number;
 updated_at:string;last_verified_at:string|null;excerpt:string};
/** Bounded, cursor-paged listing ordered by most recent change. Literal query matches title or body. */
export async function listMemoryEntries(env:Env,a:MemoryAccess,raw:unknown){
 const input=listMemoryInput.parse(raw);
 // Archived entries require renewed management consent or owner access.
 if(!canManageMemory(a)&&(input.status==='withdrawn'||input.status==='archived'||input.status==='all')){await requireScope(env,a);throw new MemoryError('OWNER_REQUIRED');}
 const status=input.status==='archived'?'withdrawn':input.status;
 const after=decodeCursor(input.cursor),like=input.query?'%'+input.query.replace(/[\\%_]/g,m=>'\\'+m)+'%':null;
 const [result]=await readScopeBatch(env,a,[q(env,`SELECT e.id,e.type,e.title,e.subject_id,e.attribute_key,e.qualifier_key,e.cardinality,e.status,e.archived_from,e.freshness,e.core_policy,
   e.normative_force,e.state_revision,e.semantic_revision,e.body_revision,e.updated_at,e.last_verified_at,substr(c.content,1,240) AS excerpt
  FROM memory_entries e JOIN memory_revisions c ON c.scope_id=e.scope_id AND c.entry_id=e.id AND c.semantic_revision=e.semantic_revision
  WHERE e.scope_id=? AND (?='all' OR e.status=?) AND (? IS NULL OR e.type=?) AND (? IS NULL OR e.normative_force=?)
   AND (? IS NULL OR e.title LIKE ? ESCAPE '\\' OR c.content LIKE ? ESCAPE '\\')
   AND (? IS NULL OR e.updated_at<? OR (e.updated_at=? AND e.id<?))
  ORDER BY e.updated_at DESC,e.id DESC LIMIT ?`,a.scopeId,status,status,input.type??null,input.type??null,
  input.normativeForce??null,input.normativeForce??null,like,like,like,after?.u??null,after?.u??null,after?.u??null,after?.i??null,input.limit+1)
  ]);
 const rows=result!.results as ListRow[];
 const page=rows.slice(0,input.limit),last=page.at(-1);
 return {items:page.map(r=>({id:r.id,type:r.type,title:r.title,subjectId:r.subject_id,attributeKey:r.attribute_key,qualifierKey:r.qualifier_key,
  cardinality:r.cardinality,status:r.status,lifecycle:r.status==='withdrawn'?'archived':'normal',assertionStatus:r.status==='withdrawn'?r.archived_from:r.status,freshness:r.freshness,corePolicy:r.core_policy,normativeForce:r.normative_force,
  stateRevision:r.state_revision,semanticRevision:r.semantic_revision,bodyRevision:r.body_revision,updatedAt:r.updated_at,
  lastVerifiedAt:r.last_verified_at,excerpt:r.excerpt})),
  page:{hasMore:rows.length>input.limit,nextCursor:rows.length>input.limit&&last?encodeCursor(last.updated_at,last.id):null}};
}

type HistoryRow={semantic_revision:number;body_revision:number;change_kind:string;snapshot_json:string;actor_id:string;reason:string;
 mutation_id:string;recorded_at:string;disposition:string;time_json:string;content:string;content_sha256:string};
/** Full audit history of one entry, including corrected errors (labelled by disposition).
 * Each revision stores its full body; bodies are verified against stored hashes. */
export async function memoryEntryHistory(env:Env,a:MemoryAccess,id:string,limit=20){
 const pageSize=Math.min(Math.max(limit,1),50);
 const [currentResult,revisionsResult,sourcesResult,eventsResult]=await readScopeBatch(env,a,[
 q(env,'SELECT status FROM memory_entries WHERE scope_id=? AND id=?',a.scopeId,id),
 q(env,`SELECT r.semantic_revision,r.body_revision,r.change_kind,r.snapshot_json,r.actor_id,r.reason,r.mutation_id,r.recorded_at,
   s.disposition,s.time_json,r.content,r.content_sha256
  FROM memory_revisions r JOIN memory_assertions s ON s.scope_id=r.scope_id AND s.entry_id=r.entry_id AND s.semantic_revision=r.semantic_revision
  WHERE r.scope_id=? AND r.entry_id=? ORDER BY r.semantic_revision DESC LIMIT ?`,a.scopeId,id,pageSize),
 q(env,`SELECT v.semantic_revision,s.id,s.source_kind,s.basis,s.observed_at,s.recorded_at
  FROM memory_evidence v JOIN memory_sources s ON s.scope_id=v.scope_id AND s.id=v.source_id WHERE v.scope_id=? AND v.entry_id=?
  AND v.semantic_revision IN (SELECT semantic_revision FROM memory_revisions WHERE scope_id=? AND entry_id=? ORDER BY semantic_revision DESC LIMIT ?)
  ORDER BY v.semantic_revision,s.id`,a.scopeId,id,a.scopeId,id,pageSize),
 q(env,'SELECT kind,actor_id,reason,recorded_at FROM memory_events WHERE scope_id=? AND entry_id=? ORDER BY seq DESC LIMIT 20',a.scopeId,id)]);
 const current=currentResult!.results[0] as {status:string}|undefined;
 if(!current||(!canManageMemory(a)&&current.status==='withdrawn'))throw new MemoryError('MEMORY_NOT_FOUND');
 const rows=revisionsResult!.results as HistoryRow[];
 const sources=sourcesResult!.results as {semantic_revision:number;id:string;source_kind:string;basis:string;observed_at:string|null;recorded_at:string}[];
 const events=eventsResult!.results as {kind:string;actor_id:string;reason:string;recorded_at:string}[];
 const revisions=await Promise.all(rows.map(async r=>{
  const content=r.content;
  if(await sha256(content)!==r.content_sha256)throw new MemoryError('MEMORY_CONTENT_CORRUPT');
  return {semanticRevision:r.semantic_revision,bodyRevision:r.body_revision,changeKind:r.change_kind,disposition:r.disposition,
   time:intervalSchema.parse(JSON.parse(r.time_json)),snapshot:JSON.parse(r.snapshot_json),actorId:r.actor_id,reason:r.reason,
   mutationId:r.mutation_id,recordedAt:r.recorded_at,content,
   evidence:sources.filter(s=>s.semantic_revision===r.semantic_revision).map(s=>({id:s.id,sourceKind:s.source_kind,basis:s.basis,observedAt:s.observed_at,recordedAt:s.recorded_at}))};
 }));
 const owner=!a.grantId;
 return {id,status:current.status,revisions:owner?revisions:revisions.map(({actorId:_,...r})=>r),
  events:events.map(e=>({kind:e.kind,...(owner?{actorId:e.actor_id,reason:e.reason}:{}),recordedAt:e.recorded_at}))};
}

/** Read one cited source, only for the authenticated owner. Raw interaction
 * text is never included in agent recall, history or list responses. */
export async function memoryEntryEvidence(env:Env,a:MemoryAccess,id:string,revision:number,sourceId:string){
 if(a.grantId)throw new MemoryError('OWNER_REQUIRED');
 await requireScope(env,a);
 const row=await q(env,`SELECT s.id,s.source_kind,s.basis,s.content,s.content_sha256,s.observed_at,s.recorded_at,s.time_zone,s.session_id,s.seq
 FROM memory_evidence v JOIN memory_sources s ON s.scope_id=v.scope_id AND s.id=v.source_id
 JOIN memory_entries e ON e.scope_id=v.scope_id AND e.id=v.entry_id
 JOIN memory_scopes scope ON scope.id=e.scope_id
 WHERE v.scope_id=? AND v.entry_id=? AND v.semantic_revision=? AND v.source_id=?
 AND scope.status='active' AND scope.epoch=?`,a.scopeId,id,revision,sourceId,a.scopeEpoch)
 .first<{id:string;source_kind:string;basis:string;content:string;content_sha256:string;observed_at:string|null;recorded_at:string;time_zone:string|null;session_id:string|null;seq:number|null}>();
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 if(await sha256(row.content)!==row.content_sha256)throw new MemoryError('MEMORY_CONTENT_CORRUPT');
 return {id:row.id,sourceKind:row.source_kind,basis:row.basis,content:row.content,observedAt:row.observed_at,
  recordedAt:row.recorded_at,timeZone:row.time_zone,sessionId:row.session_id,sequence:row.seq};
}

export const memoryArchiveStateInput=z.object({expectedStateRevision:z.number().int().min(1),reason:z.string().trim().min(1).max(500)}).strict();
async function setWithdrawn(env:Env,a:MemoryAccess,id:string,raw:unknown,withdraw:boolean){
 const input=memoryArchiveStateInput.parse(raw);await requireScope(env,a);
 if(a.grantId&&!canManageMemory(a))throw new MemoryError('OWNER_REQUIRED');
 const row=await q(env,'SELECT status,archived_from,state_revision,identity_key FROM memory_entries WHERE scope_id=? AND id=?',a.scopeId,id).first<{status:string;archived_from:string|null;state_revision:number;identity_key:string|null}>();
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==input.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 if(withdraw===(row.status==='withdrawn'))throw new MemoryError(withdraw?'MEMORY_ALREADY_WITHDRAWN':'MEMORY_NOT_WITHDRAWN');
 // Unknown legacy state cannot be restored as a current fact by guessing.
 if(!withdraw&&!row.archived_from)throw new MemoryError('ARCHIVE_STATUS_UNKNOWN','The original assertion status is unknown; leave archived until reviewed.');
 const next=withdraw?'withdrawn':row.archived_from!,ts=now();
 // Recheck temporal overlaps as well as the active identity UNIQUE index.
 const history=(!withdraw&&row.identity_key&&(next==='active'||next==='retired'))?[q(env,`INSERT INTO memory_history_guard(id) SELECT 0 WHERE EXISTS(
  SELECT 1 FROM memory_assertions x JOIN memory_entries other ON other.scope_id=x.scope_id AND other.id=x.entry_id
  JOIN memory_assertions own ON own.scope_id=x.scope_id AND own.entry_id=?
  WHERE other.scope_id=? AND other.id<>? AND other.identity_key=? AND other.status IN ('active','retired')
  AND x.disposition IN ('current','valid_history') AND own.disposition IN ('current','valid_history')
  AND x.start_kind<>'unknown' AND x.end_kind<>'unknown' AND own.start_kind<>'unknown' AND own.end_kind<>'unknown'
  AND (x.end_kind='unbounded' OR own.start_kind='unbounded' OR x.valid_until>own.valid_from)
  AND (own.end_kind='unbounded' OR x.start_kind='unbounded' OR own.valid_until>x.valid_from)
 )`,id,a.scopeId,id,row.identity_key)]:[];
 await batchOrExplain(env,a,[scopeGuard(env,a),
  guard(env,'EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=?)',a.scopeId,id,input.expectedStateRevision),
  ...history,
  q(env,'UPDATE memory_entries SET status=?,archived_from=?,state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id=?',next,withdraw?row.status:null,ts,a.scopeId,id),
  q(env,'INSERT INTO memory_events(scope_id,entry_id,kind,actor_id,reason,recorded_at) VALUES(?,?,?,?,?,?)',a.scopeId,id,withdraw?'withdraw':'restore',a.actorId,input.reason,ts)]);
 return {id,status:next,stateRevision:input.expectedStateRevision+1};
}
/** Reversible management operation; the legacy status projection keeps default recall fenced. */
export const withdrawMemoryEntry=(env:Env,a:MemoryAccess,id:string,raw:unknown)=>setWithdrawn(env,a,id,raw,true);
export const archiveMemoryEntry=withdrawMemoryEntry;
export const restoreMemoryEntry=(env:Env,a:MemoryAccess,id:string,raw:unknown)=>setWithdrawn(env,a,id,raw,false);

export const memoryForgetInput=z.object({expectedStateRevision:z.number().int().min(1),confirm:z.literal('FORGET'),dryRun:z.boolean().default(true),previewToken:z.string().regex(/^[0-9a-f]{64}$/).optional()}).strict();
/** Permanent forgetting, with a bound preview for agents. Synchronously deletes body, text-version history,
 * revisions, assertions and evidence, plus sources no other entry depends on. Shared
 * sources stay because other memories rely on them. Tombstones (IDs only) stop replay
 * and snapshot import from resurrecting the entry or its exclusive sources.
 * Context already injected into a model and external backups cannot be recalled. */
export async function forgetMemoryEntry(env:Env,a:MemoryAccess,id:string,raw:unknown){
 const input=memoryForgetInput.parse(raw);await requireScope(env,a);
 if(a.grantId)requireMemoryManagement(a);
 const row=await q(env,'SELECT state_revision,status FROM memory_entries WHERE scope_id=? AND id=?',a.scopeId,id).first<{state_revision:number;status:string}>();
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==input.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 const sources=(await q(env,`SELECT v.source_id AS id,EXISTS(SELECT 1 FROM memory_evidence o WHERE o.scope_id=v.scope_id AND o.source_id=v.source_id AND o.entry_id<>v.entry_id) AS shared
  FROM memory_evidence v WHERE v.scope_id=? AND v.entry_id=? GROUP BY v.source_id`,a.scopeId,id).all<{id:string;shared:number}>()).results;
 const exclusive=sources.filter(s=>!s.shared).map(s=>s.id).sort(),shared=sources.filter(s=>s.shared).map(s=>s.id).sort();
 // Checkpoints may quote the forgotten evidence: drop items citing exclusive sources and
 // references to this entry, under CAS on each checkpoint's revision.
 const gone=new Set(exclusive);
 const checkpoints=(await q(env,`SELECT scene_id,approval_json,verified_json,reported_json,next_json,constraint_refs,source_ids,state_revision FROM memory_checkpoints c
  WHERE c.scope_id=? AND (EXISTS(SELECT 1 FROM json_each(c.source_ids) j WHERE j.value IN (SELECT value FROM json_each(?)))
   OR EXISTS(SELECT 1 FROM json_each(c.constraint_refs) j WHERE j.value=?))`,a.scopeId,JSON.stringify(exclusive),id)
  .all<{scene_id:string;approval_json:string|null;verified_json:string;reported_json:string;next_json:string;constraint_refs:string;source_ids:string;state_revision:number}>()).results;
 const members=(await q(env,'SELECT scene_id FROM memory_scene_members WHERE scope_id=? AND entry_id=? ORDER BY scene_id',a.scopeId,id).all<{scene_id:string}>()).results.map(x=>x.scene_id);
 const deferred=(await q(env,"SELECT id FROM memory_deferred WHERE scope_id=? AND EXISTS(SELECT 1 FROM json_each(source_ids) j WHERE j.value IN (SELECT value FROM json_each(?))) ORDER BY id",a.scopeId,JSON.stringify(exclusive)).all<{id:string}>()).results.map(x=>x.id);
 const derivedCount=(await q(env,'SELECT count(DISTINCT derived_id) AS n FROM memory_derivations WHERE scope_id=? AND original_id=?',a.scopeId,id).first<{n:number}>())?.n??0;
 const cpVersions=checkpoints.map(c=>[c.scene_id,c.state_revision]).sort((x,y)=>String(x[0]).localeCompare(String(y[0])));
 const previewToken=await sha256(JSON.stringify([a.scopeId,a.scopeEpoch,a.grantId??null,a.actorId,id,row.state_revision,row.status,exclusive,shared,members,deferred,cpVersions,derivedCount]));
 const preview={id,exclusiveSources:exclusive.length,sharedSourcesKept:shared.length,affectedCheckpoints:checkpoints.length,sceneMemberships:members.length,deferredItems:deferred.length,directDerivedEntriesKept:derivedCount,irreversible:true,previewToken,
  limits:['Content already sent to a model context cannot be withdrawn.','External or earlier backups are not modified.','Derived entries and their shared evidence are retained; review them separately.']};
 if(input.dryRun)return {dryRun:true,...preview};
 if(a.grantId&&row.status!=='withdrawn')throw new MemoryError('ARCHIVE_REQUIRED','Archive the entry before permanent deletion.');
 if(a.grantId&&!input.previewToken)throw new MemoryError('PREVIEW_REQUIRED','Obtain a fresh preview and explicit user authorization before executing.');
 if(input.previewToken&&input.previewToken!==previewToken)throw new MemoryError('PREVIEW_CHANGED','Deletion impact changed; request a new preview.');
 const ts=now();
 const clean=<T extends {sourceIds?:string[]}>(items:T[])=>items.filter(i=>!(i.sourceIds??[]).some(s=>gone.has(s)));
 const scrub=checkpoints.flatMap(c=>{
  const approval=c.approval_json?JSON.parse(c.approval_json) as {sourceIds?:string[]}:null;
  return [guard(env,'EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND scene_id=? AND state_revision=?)',a.scopeId,c.scene_id,c.state_revision),
   q(env,`UPDATE memory_checkpoints SET approval_json=?,verified_json=?,reported_json=?,next_json=?,constraint_refs=?,source_ids=?,state_revision=state_revision+1,updated_at=?
    WHERE scope_id=? AND scene_id=?`,approval&&clean([approval]).length?c.approval_json:null,JSON.stringify(clean(JSON.parse(c.verified_json))),JSON.stringify(clean(JSON.parse(c.reported_json))),
    JSON.stringify(clean(JSON.parse(c.next_json))),JSON.stringify((JSON.parse(c.constraint_refs) as string[]).filter(r=>r!==id)),
    JSON.stringify((JSON.parse(c.source_ids) as string[]).filter(s=>!gone.has(s))),ts,a.scopeId,c.scene_id)];
 });
 await batchOrExplain(env,a,[scopeGuard(env,a),
  guard(env,'EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=?)',a.scopeId,id,input.expectedStateRevision),
  guard(env,"(SELECT count(DISTINCT source_id) FROM memory_evidence WHERE scope_id=? AND entry_id=?)=? AND NOT EXISTS(SELECT 1 FROM memory_evidence v WHERE v.scope_id=? AND v.entry_id=? AND v.source_id NOT IN (SELECT value FROM json_each(?)))",a.scopeId,id,exclusive.length+shared.length,a.scopeId,id,JSON.stringify([...exclusive,...shared])),
  guard(env,"NOT EXISTS(SELECT 1 FROM memory_evidence WHERE scope_id=? AND entry_id<>? AND source_id IN (SELECT value FROM json_each(?))) AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM memory_evidence v WHERE v.scope_id=? AND v.entry_id<>? AND v.source_id=j.value))",a.scopeId,id,JSON.stringify(exclusive),JSON.stringify(shared),a.scopeId,id),
  guard(env,"(SELECT count(*) FROM memory_scene_members WHERE scope_id=? AND entry_id=?)=? AND NOT EXISTS(SELECT 1 FROM memory_scene_members WHERE scope_id=? AND entry_id=? AND scene_id NOT IN (SELECT value FROM json_each(?)))",a.scopeId,id,members.length,a.scopeId,id,JSON.stringify(members)),
  guard(env,"NOT EXISTS(SELECT 1 FROM memory_checkpoints c WHERE c.scope_id=? AND (EXISTS(SELECT 1 FROM json_each(c.source_ids) j WHERE j.value IN (SELECT value FROM json_each(?))) OR EXISTS(SELECT 1 FROM json_each(c.constraint_refs) j WHERE j.value=?)) AND c.scene_id NOT IN (SELECT value FROM json_each(?)))",a.scopeId,JSON.stringify(exclusive),id,JSON.stringify(checkpoints.map(c=>c.scene_id))),
  guard(env,"(SELECT count(*) FROM memory_deferred WHERE scope_id=? AND EXISTS(SELECT 1 FROM json_each(source_ids) j WHERE j.value IN (SELECT value FROM json_each(?))))=? AND NOT EXISTS(SELECT 1 FROM memory_deferred WHERE scope_id=? AND EXISTS(SELECT 1 FROM json_each(source_ids) j WHERE j.value IN (SELECT value FROM json_each(?))) AND id NOT IN (SELECT value FROM json_each(?)))",a.scopeId,JSON.stringify(exclusive),deferred.length,a.scopeId,JSON.stringify(exclusive),JSON.stringify(deferred)),
  guard(env,'(SELECT count(DISTINCT derived_id) FROM memory_derivations WHERE scope_id=? AND original_id=?)=?',a.scopeId,id,derivedCount),
  ...scrub,
  // Earlier withdraw/restore reasons are free text; deferred items quote the evidence.
  q(env,'DELETE FROM memory_events WHERE scope_id=? AND entry_id=?',a.scopeId,id),
  q(env,'DELETE FROM memory_deferred WHERE scope_id=? AND EXISTS(SELECT 1 FROM json_each(source_ids) j WHERE j.value IN (SELECT value FROM json_each(?)))',a.scopeId,JSON.stringify(exclusive)),
  // Vectors are queued for deletion before the index job row cascades away.
  retireMemoryVectors(env,a.scopeId,id,ts),
  // Evidence must go before entries (revisions cascade) and before exclusive sources (RESTRICT).
  q(env,'DELETE FROM memory_evidence WHERE scope_id=? AND entry_id=?',a.scopeId,id),
  q(env,'DELETE FROM memory_entries WHERE scope_id=? AND id=?',a.scopeId,id),
  q(env,'UPDATE memory_scenes SET state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))',ts,a.scopeId,JSON.stringify([...new Set([...members,...checkpoints.map(c=>c.scene_id)])])),
  q(env,`DELETE FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))
   AND NOT EXISTS(SELECT 1 FROM memory_evidence v WHERE v.scope_id=memory_sources.scope_id AND v.source_id=memory_sources.id)`,a.scopeId,JSON.stringify(exclusive)),
  q(env,"INSERT OR IGNORE INTO memory_tombstones(scope_id,kind,id,forgotten_at) VALUES(?,'entry',?,?)",a.scopeId,id,ts),
  q(env,`INSERT OR IGNORE INTO memory_tombstones(scope_id,kind,id,forgotten_at) SELECT ?,'source',value,? FROM json_each(?)
   WHERE NOT EXISTS(SELECT 1 FROM memory_sources s WHERE s.scope_id=? AND s.id=value)`,a.scopeId,ts,JSON.stringify(exclusive),a.scopeId),
  q(env,"INSERT INTO memory_events(scope_id,entry_id,kind,actor_id,reason,recorded_at) VALUES(?,?,'forget',?,'',?)",a.scopeId,id,a.actorId,ts)]);
 return {dryRun:false,forgotten:true,...preview};
}

const aliasInput=z.object({kind:z.enum(['subject','attribute','qualifier']),alias:memoryKeySchema,canonical:memoryKeySchema}).strict()
 .refine(x=>x.alias!==x.canonical,'Alias must differ from canonical key');
/** Records that `alias` names the same key as `canonical` for future writes. Existing
 * entries keep their stored keys; reconciling duplicates is a normal supersede/associate. */
export async function registerKeyAlias(env:Env,a:MemoryAccess,raw:unknown){
 const input=aliasInput.parse(raw);await requireScope(env,a);
 // Chains are flattened: an alias always points at a canonical key that is not itself an alias.
 const target=await q(env,'SELECT canonical FROM memory_key_aliases WHERE scope_id=? AND kind=? AND alias=?',a.scopeId,input.kind,input.canonical).first<{canonical:string}>();
 const canonical=target?.canonical??input.canonical;
 if(canonical===input.alias)throw new MemoryError('ALIAS_CYCLE');
 const ts=now();
 await batchOrExplain(env,a,[scopeGuard(env,a),
  q(env,`INSERT INTO memory_key_aliases(scope_id,kind,alias,canonical,created_at) VALUES(?,?,?,?,?)
   ON CONFLICT(scope_id,kind,alias) DO UPDATE SET canonical=excluded.canonical`,a.scopeId,input.kind,input.alias,canonical,ts),
  q(env,'UPDATE memory_key_aliases SET canonical=? WHERE scope_id=? AND kind=? AND canonical=?',canonical,a.scopeId,input.kind,input.alias)]);
 return {kind:input.kind,alias:input.alias,canonical};
}

export const memoryLineageInput=z.object({direction:z.enum(['origins','derived']),afterId:z.string().uuid().optional(),limit:z.number().int().min(1).max(50).default(20)}).strict();
/** Direct lineage only. Descendant traversal is deliberate, never on the recall path. */
export async function memoryLineage(env:Env,a:MemoryAccess,id:string,raw:unknown){
 const x=memoryLineageInput.parse(raw);await requireScope(env,a);
 const root=await q(env,'SELECT status FROM memory_entries WHERE scope_id=? AND id=?',a.scopeId,id).first<{status:string}>();
 const origins=x.direction==='origins';
 // An authorized management client may follow a known, ID-only forgotten root
 // to surviving descendants. No forgotten title, body or evidence is restored.
 if(!root){
  if(origins||!canManageMemory(a)||!await q(env,"SELECT 1 FROM memory_tombstones WHERE scope_id=? AND kind='entry' AND id=?",a.scopeId,id).first())throw new MemoryError('MEMORY_NOT_FOUND');
 }else if(root.status==='withdrawn'&&!canManageMemory(a))throw new MemoryError('MEMORY_NOT_FOUND');
 const from=origins?'derived_id':'original_id',to=origins?'original_id':'derived_id';
 const rows=(await q(env,`SELECT l.${to} AS id,max(l.original_revision) AS originalRevision,e.status,e.title,e.freshness,e.state_revision AS stateRevision
 FROM memory_derivations l LEFT JOIN memory_entries e ON e.scope_id=l.scope_id AND e.id=l.${to}
 WHERE l.scope_id=? AND l.${from}=? AND l.${to}>? AND (?=1 OR (e.id IS NOT NULL AND e.status<>'withdrawn'))
 GROUP BY l.${to} ORDER BY l.${to} LIMIT ?`,a.scopeId,id,x.afterId??'',Number(canManageMemory(a)),x.limit+1).all<{id:string;originalRevision:number;status:string|null;title:string|null;freshness:string|null;stateRevision:number|null}>()).results;
 await requireScope(env,a);
 const items=rows.slice(0,x.limit).map(r=>({...r,missing:r.status===null}));
 return {id,rootMissing:!root,direction:x.direction,items,nextAfterId:rows.length>x.limit?items.at(-1)!.id:null};
}
