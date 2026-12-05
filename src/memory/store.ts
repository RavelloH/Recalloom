import {z} from 'zod';
import type {Env} from '../types.js';
import {initialVersion,nextVersion,historicalVersion,sha256} from '../version.js';
import {memoryIdSchema,memoryPlanSchema,effectiveNormativeForce,type MemoryOperation,type MemoryPlan,type NormativeForce} from './model.js';
import {instantSchema,intervalSchema,unknownInterval,type Interval} from './time.js';
import {MemoryError,now,q,guard,requireScope,scopeGuard,type MemoryAccess} from './access.js';
export {MemoryError,type MemoryAccess} from './access.js';

type Row={
 id:string;type:string;title:string;subject_id:string|null;attribute_key:string|null;qualifier_key:string|null;
 identity_key:string|null;cardinality:string;status:string;freshness:string;core_policy:string;normative_force:NormativeForce;
 body_revision:number;semantic_revision:number;state_revision:number;
 content:string;content_sha256:string;metadata:string;time_json:string;
};
type SourceRow={id:string;actor_id:string;source_kind:string;basis:string;content_sha256:string;observed_at:string|null;recorded_at:string};
type ReceiptItem={id:string;op:MemoryOperation['op'];stateRevision:number;semanticRevision:number;bodyRevision:number;changed:boolean};
type Receipt={mutationId:string;items:ReceiptItem[]};
const SELECT_ENTRY=`SELECT e.*,c.content,c.content_sha256,h.metadata,a.time_json
 FROM memory_entries e
 JOIN memory_contents c ON c.scope_id=e.scope_id AND c.entry_id=e.id AND c.body_revision=e.body_revision
 JOIN memory_histories h ON h.scope_id=e.scope_id AND h.entry_id=e.id
 JOIN memory_assertions a ON a.scope_id=e.scope_id AND a.entry_id=e.id AND a.semantic_revision=e.semantic_revision`;
function assertCurrent(row:Row|undefined,op:Exclude<MemoryOperation,{op:'create'}>):Row{
 if(!row||row.status==='withdrawn')throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==op.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 if(row.status!=='active')throw new MemoryError('MEMORY_NOT_ACTIVE');
 return row;
}
const sourceSchema=z.object({
 id:memoryIdSchema,sourceKind:z.enum(['manual','interaction','observation']),
 basis:z.enum(['user-stated','user-corrected','observed','assistant-reported','external-reported','inferred']),
 content:z.string().min(1).refine(x=>!x.includes('\u0000')&&new TextEncoder().encode(x).length<=16384),
 observedAt:instantSchema.optional()
}).strict().refine(s=>(s.basis==='observed')===(s.sourceKind==='observation')&&
 (s.sourceKind!=='manual'||['user-stated','user-corrected'].includes(s.basis)),'Source kind and basis mismatch');
/** Internal-only source admission. Host evidence authentication and filtering live
 * above this boundary; model-generated mutation plans cannot register sources. */
export async function registerMemorySource(env:Env,a:MemoryAccess,input:unknown){
 const s=sourceSchema.parse(input),digest=await sha256(s.content);
 await requireScope(env,a);
 const verify=async()=>{
  const row=await q(env,'SELECT id,actor_id,source_kind,basis,content_sha256,observed_at FROM memory_sources WHERE scope_id=? AND id=?',a.scopeId,s.id).first<SourceRow>();
  if(!row)return false;
  if(row.actor_id!==a.actorId||row.source_kind!==s.sourceKind||row.basis!==s.basis||row.content_sha256!==digest||row.observed_at!==(s.observedAt??null))
   throw new MemoryError('SOURCE_ID_CONFLICT');
  return true;
 };
 if(await verify())return {id:s.id,changed:false};
 if(await q(env,"SELECT 1 FROM memory_tombstones WHERE scope_id=? AND kind='source' AND id=?",a.scopeId,s.id).first())
  throw new MemoryError('SOURCE_FORGOTTEN');
 try{
  await env.DB.batch([scopeGuard(env,a),
   guard(env,"NOT EXISTS(SELECT 1 FROM memory_tombstones WHERE scope_id=? AND kind='source' AND id=?)",a.scopeId,s.id),q(env,`INSERT INTO memory_sources(scope_id,id,actor_id,source_kind,basis,content,content_sha256,observed_at,recorded_at)
   VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_id,id) DO NOTHING`,a.scopeId,s.id,a.actorId,s.sourceKind,s.basis,s.content,digest,s.observedAt??null,now())]);
 }catch(error){
  await requireScope(env,a);if(await verify())return {id:s.id,changed:false};
  if(/memory_write_conflict|memory_write_guard/i.test(String(error instanceof Error?error.message:error)))throw new MemoryError('SOURCE_FORGOTTEN');
  throw error;
 }
 await requireScope(env,a);await verify();
 return {id:s.id,changed:true};
}
const strong=(source:SourceRow)=>['user-stated','user-corrected','observed'].includes(source.basis);
const correction=(source:SourceRow)=>['user-corrected','observed'].includes(source.basis);
function assertion(env:Env,scope:string,id:string,rev:number,disposition:string,time:Interval){
 return q(env,`INSERT INTO memory_assertions(scope_id,entry_id,semantic_revision,disposition,start_kind,valid_from,end_kind,valid_until,time_json)
  VALUES(?,?,?,?,?,?,?,?,?)`,scope,id,rev,disposition,time.start.kind,time.start.kind==='known'?time.start.at:null,
  time.end.kind,time.end.kind==='known'?time.end.at:null,JSON.stringify(time));
}
function updateAssertion(env:Env,scope:string,id:string,rev:number,disposition:string,time:Interval){
 return q(env,`UPDATE memory_assertions SET disposition=?,start_kind=?,valid_from=?,end_kind=?,valid_until=?,time_json=?
  WHERE scope_id=? AND entry_id=? AND semantic_revision=?`,disposition,time.start.kind,time.start.kind==='known'?time.start.at:null,
  time.end.kind,time.end.kind==='known'?time.end.at:null,JSON.stringify(time),scope,id,rev);
}
function closeInterval(old:Interval,end?:string):Interval{
 if(!end)return old;
 if(old.end.kind==='known'&&old.end.at<=end)return old;
 return intervalSchema.parse({...old,end:{kind:'known',at:end}});
}
function evidence(env:Env,a:MemoryAccess,id:string,rev:number,sourceIds:string[],ts:string){
 return q(env,`INSERT OR IGNORE INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at)
  SELECT ?,?,?,value,? FROM json_each(?)`,a.scopeId,id,rev,ts,JSON.stringify(sourceIds));
}
// A known interval may not overlap another confirmed assertion for the same
// resolved single-valued identity. Unresolved bounds remain unknown, never
// treated as infinity. A later reconciliation flow can merge matching history.
function historyGuard(env:Env,scope:string,identity:string|null,time:Interval){
 if(!identity||time.start.kind==='unknown'||time.end.kind==='unknown')return [];
 const start=time.start.kind==='known'?time.start.at:null,end=time.end.kind==='known'?time.end.at:null;
 return [q(env,`INSERT INTO memory_history_guard(id) SELECT 0 WHERE EXISTS(
  SELECT 1 FROM memory_assertions s JOIN memory_entries e ON e.scope_id=s.scope_id AND e.id=s.entry_id
  WHERE e.scope_id=? AND e.identity_key=? AND e.status IN ('active','retired')
  AND s.disposition IN ('current','valid_history') AND s.start_kind<>'unknown' AND s.end_kind<>'unknown'
  AND (s.end_kind='unbounded' OR ? IS NULL OR s.valid_until>?)
  AND (s.start_kind='unbounded' OR ? IS NULL OR s.valid_from<?)
 )`,scope,identity,start,start,end,end)];
}
async function receipt(env:Env,a:MemoryAccess,plan:MemoryPlan,digest:string):Promise<Receipt|null>{
 const r=await q(env,'SELECT actor_id,payload_hash,receipt_json FROM memory_mutations WHERE scope_id=? AND mutation_id=?',a.scopeId,plan.mutationId)
  .first<{actor_id:string;payload_hash:string;receipt_json:string}>();
 if(!r)return null;
 if(r.actor_id!==a.actorId||r.payload_hash!==digest)throw new MemoryError('IDEMPOTENCY_CONFLICT');
 return JSON.parse(r.receipt_json) as Receipt;
}
const revision=(env:Env,a:MemoryAccess,id:string,sem:number,body:number,kind:string,snapshot:unknown,reason:string,mutation:string,ts:string)=>
 q(env,`INSERT INTO memory_revisions(scope_id,entry_id,semantic_revision,body_revision,change_kind,snapshot_json,actor_id,reason,mutation_id,recorded_at)
 VALUES(?,?,?,?,?,?,?,?,?,?)`,a.scopeId,id,sem,body,kind,JSON.stringify(snapshot),a.actorId,reason,mutation,ts);

/** Atomic domain mutation. No index, HTTP, or LLM side effects are invoked here.
 * Model input must be bound to a verified candidate/source range by the caller
 * before this service is exposed to automatic Curator writes.
 */
export async function commitMemoryMutation(env:Env,a:MemoryAccess,input:unknown):Promise<Receipt>{
 const plan=memoryPlanSchema.parse(input),digest=await sha256(JSON.stringify(plan));
 await requireScope(env,a);
 const previous=await receipt(env,a,plan,digest);if(previous)return previous;
 const ids=plan.operations.flatMap(o=>'targetId'in o?[o.targetId]:[]);
 const sourceIds=[...new Set(plan.operations.flatMap(o=>o.sourceIds))];
 const sourceRows=(await q(env,`SELECT id,actor_id,source_kind,basis,content_sha256,observed_at,recorded_at FROM memory_sources
 WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(sourceIds)).all<SourceRow>()).results;
 const bySource=new Map(sourceRows.map(r=>[r.id,r]));
 const rows=ids.length?(await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify(ids)).all<Row>()).results:[];
 const byId=new Map(rows.map(r=>[r.id,r]));
 const existingEvidence=ids.length?(await q(env,`SELECT v.entry_id,v.semantic_revision,v.source_id FROM memory_evidence v
 WHERE v.scope_id=? AND v.entry_id IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(ids))
 .all<{entry_id:string;semantic_revision:number;source_id:string}>()).results:[];
 const keys=plan.operations.flatMap(o=>o.op==='create'?([['subject',o.subjectId],['attribute',o.attributeKey],['qualifier',o.qualifierKey]] as const)
  .filter((k):k is readonly [typeof k[0],string]=>Boolean(k[1])):[]);
 const aliases=keys.length?(await q(env,`SELECT kind,alias,canonical FROM memory_key_aliases WHERE scope_id=?
  AND kind||char(0)||alias IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(keys.map(([k,v])=>k+'\u0000'+v)))
  .all<{kind:string;alias:string;canonical:string}>()).results:[];
 const aliasMap=new Map(aliases.map(r=>[r.kind+'\u0000'+r.alias,r.canonical]));
 const canonical=(kind:'subject'|'attribute'|'qualifier',key?:string)=>key?aliasMap.get(kind+'\u0000'+key)??key:null;
 const ts=now(),statements:D1PreparedStatement[]=[scopeGuard(env,a)],items:ReceiptItem[]=[];
 for(const op of plan.operations){
  const sources=op.sourceIds.map(id=>bySource.get(id));
  if(sources.some(s=>!s)||!sources.some(s=>s&&strong(s)))throw new MemoryError('INVALID_EVIDENCE');
  if(op.op==='correct'&&!sources.some(s=>s&&correction(s)))throw new MemoryError('CORRECTION_REQUIRES_EVIDENCE');
  const verifiedAt=sources.filter((s):s is SourceRow=>Boolean(s&&strong(s)))
    .map(s=>s.observed_at??s.recorded_at).sort().at(-1)??ts;
  if(op.op==='create'){
   const id=crypto.randomUUID(),time=op.time??unknownInterval(),status=op.historical?'retired':'active';
   if(op.historical&&time.end.kind!=='known')throw new MemoryError('HISTORY_REQUIRES_END');
   const subjectId=canonical('subject',op.subjectId),attributeKey=canonical('attribute',op.attributeKey),qualifierKey=canonical('qualifier',op.qualifierKey);
   // The identity hash is computed only from server-normalized, alias-resolved keys.
   const identity=op.cardinality==='single'&&subjectId&&attributeKey?
    await sha256(JSON.stringify([subjectId,attributeKey,qualifierKey])):null;
   const force=effectiveNormativeForce(op.type,op.normativeForce,op.title,op.content);
   const body=initialVersion(op.content),hash=await sha256(op.content);
   const snapshot={type:op.type,title:op.title,subjectId,attributeKey,qualifierKey,cardinality:op.cardinality,normativeForce:force,status,time};
   statements.push(...historyGuard(env,a.scopeId,identity,time),
    q(env,`INSERT INTO memory_entries(scope_id,id,type,title,subject_id,attribute_key,qualifier_key,identity_key,cardinality,normative_force,status,freshness,body_revision,semantic_revision,state_revision,created_at,updated_at,last_verified_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,'verified',1,1,1,?,?,?)`,a.scopeId,id,op.type,op.title,subjectId,attributeKey,qualifierKey,identity,op.cardinality,force,status,ts,ts,verifiedAt),
    q(env,'INSERT INTO memory_contents(scope_id,entry_id,content,content_sha256,body_revision) VALUES(?,?,?,?,1)',a.scopeId,id,body.content,hash),
    q(env,'INSERT INTO memory_histories(scope_id,entry_id,metadata) VALUES(?,?,?)',a.scopeId,id,body.metadata),
    q(env,'INSERT INTO memory_body_revisions(scope_id,entry_id,body_revision,content_sha256,recorded_at) VALUES(?,?,1,?,?)',a.scopeId,id,hash,ts),
    revision(env,a,id,1,1,'create',snapshot,'',plan.mutationId,ts),
    assertion(env,a.scopeId,id,1,op.historical?'valid_history':'current',time),
    evidence(env,a,id,1,op.sourceIds,ts));
   items.push({id,op:op.op,stateRevision:1,semanticRevision:1,bodyRevision:1,changed:true});
   continue;
  }
  const row=assertCurrent(byId.get(op.targetId),op),id=row.id;
  const novel=op.sourceIds.filter(sourceId=>!existingEvidence.some(e=>e.entry_id===id&&e.source_id===sourceId));
  const novelStrong=sources.filter((s):s is SourceRow=>Boolean(s&&strong(s)&&novel.includes(s.id)));
  const novelVerifiedAt=novelStrong.map(s=>s.observed_at??s.recorded_at).sort().at(-1)??ts;
  statements.push(guard(env,"EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=? AND status='active')",a.scopeId,id,op.expectedStateRevision));
  if(op.op==='reinforce'){
   if(novel.length&&!novelStrong.length)throw new MemoryError('NO_NEW_AUTHORITATIVE_EVIDENCE');
   if(novel.length){
    statements.push(evidence(env,a,id,row.semantic_revision,novel,ts),
     q(env,`UPDATE memory_entries SET state_revision=state_revision+1,updated_at=?,
      last_verified_at=MAX(COALESCE(last_verified_at,''),?) WHERE scope_id=? AND id=?`,ts,novelVerifiedAt,a.scopeId,id));
   }
   items.push({id,op:op.op,stateRevision:row.state_revision+Number(novel.length>0),semanticRevision:row.semantic_revision,bodyRevision:row.body_revision,changed:novel.length>0});
   continue;
  }
  if(!novelStrong.length)throw new MemoryError('NO_NEW_EVIDENCE');
  if(op.op==='correct'&&!novelStrong.some(correction))throw new MemoryError('CORRECTION_REQUIRES_EVIDENCE');
  const oldTime=intervalSchema.parse(JSON.parse(row.time_json));
  const sem=row.semantic_revision+1,state=row.state_revision+1;
  const nextContent=op.op==='invalidate'?row.content:op.content;
  const nextTitle=op.op==='invalidate'?row.title:op.title??row.title;
  const contentChanged=nextContent!==row.content,bodyRev=row.body_revision+Number(contentChanged);
  const nextForce=op.op==='invalidate'?row.normative_force:
   effectiveNormativeForce(row.type as Parameters<typeof effectiveNormativeForce>[0],op.normativeForce??row.normative_force,nextTitle,nextContent);
  let oldDisposition:string,newDisposition='current',status='active',oldInterval=oldTime,nextInterval=oldTime;
  switch(op.op){
   case 'correct':
    oldDisposition='corrected_error';nextInterval=op.time??oldTime;break;
   case 'refine':
    oldDisposition='refined';break;
   case 'supersede':
    nextInterval=op.time??unknownInterval();
    oldDisposition=nextInterval.start.kind==='known'||oldTime.end.kind==='known'?'valid_history':'retired_unknown';
    oldInterval=closeInterval(oldTime,nextInterval.start.kind==='known'?nextInterval.start.at:undefined);
    break;
   case 'invalidate':
    oldInterval=closeInterval(oldTime,op.validUntil);
    oldDisposition=op.validUntil||oldTime.end.kind==='known'?'valid_history':'retired_unknown';
    nextInterval=oldInterval;newDisposition='retired_unknown';status='retired';
    break;
  }
  if(contentChanged){
   const hash=await sha256(nextContent),version=nextVersion({content:row.content,metadata:row.metadata},nextContent,bodyRev);
   statements.push(q(env,'UPDATE memory_contents SET content=?,content_sha256=?,body_revision=? WHERE scope_id=? AND entry_id=?',nextContent,hash,bodyRev,a.scopeId,id),
    q(env,'UPDATE memory_histories SET metadata=? WHERE scope_id=? AND entry_id=?',version.metadata,a.scopeId,id),
    q(env,'INSERT INTO memory_body_revisions(scope_id,entry_id,body_revision,content_sha256,recorded_at) VALUES(?,?,?,?,?)',a.scopeId,id,bodyRev,hash,ts));
  }
  const snapshot={type:row.type,title:nextTitle,subjectId:row.subject_id,attributeKey:row.attribute_key,
   qualifierKey:row.qualifier_key,cardinality:row.cardinality,normativeForce:nextForce,status,time:nextInterval};
  statements.push(updateAssertion(env,a.scopeId,id,row.semantic_revision,oldDisposition,oldInterval),
   ...(newDisposition==='current'?historyGuard(env,a.scopeId,row.identity_key,nextInterval):[]),
   q(env,`UPDATE memory_entries SET title=?,status=?,normative_force=?,body_revision=?,semantic_revision=?,state_revision=?,freshness='verified',
     updated_at=?,last_verified_at=MAX(COALESCE(last_verified_at,''),?) WHERE scope_id=? AND id=?`,
     nextTitle,status,nextForce,bodyRev,sem,state,ts,novelVerifiedAt,a.scopeId,id),
   revision(env,a,id,sem,bodyRev,op.op,snapshot,op.reason,plan.mutationId,ts),
   assertion(env,a.scopeId,id,sem,newDisposition,nextInterval),
   evidence(env,a,id,sem,op.sourceIds,ts));
  // Refinement retains the previous independently supported evidence, but
  // correction and supersession never carry an obsolete assertion's proof.
  if(op.op==='refine')statements.push(q(env,`INSERT OR IGNORE INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at)
   SELECT scope_id,entry_id,?,source_id,recorded_at FROM memory_evidence WHERE scope_id=? AND entry_id=? AND semantic_revision=?`,
   sem,a.scopeId,id,row.semantic_revision));
  items.push({id,op:op.op,stateRevision:state,semanticRevision:sem,bodyRevision:bodyRev,changed:true});
 }
 const result:Receipt={mutationId:plan.mutationId,items};
 statements.push(q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',
  a.scopeId,plan.mutationId,a.actorId,digest,JSON.stringify(result),ts));
 try{await env.DB.batch(statements);}
 catch(error){
  await requireScope(env,a);
  const saved=await receipt(env,a,plan,digest);if(saved)return saved;
  const message=String(error instanceof Error?error.message:error);
  if(/memory_history_conflict|memory_history_guard/i.test(message))throw new MemoryError('HISTORY_CONFLICT');
  if(/memory_write_conflict|memory_write_guard/i.test(message))throw new MemoryError('STALE_REVISION');
  if(/UNIQUE constraint failed: memory_entries.scope_id, memory_entries.identity_key/i.test(message))throw new MemoryError('IDENTITY_CONFLICT');
  throw error;
 }
 return result;
}
export async function readMemoryEntry(env:Env,a:MemoryAccess,id:string){
 await requireScope(env,a);
 const row=await q(env,SELECT_ENTRY+" WHERE e.scope_id=? AND e.id=? AND e.status<>'withdrawn' AND EXISTS(SELECT 1 FROM memory_scopes scope WHERE scope.id=e.scope_id AND scope.epoch=? AND scope.status='active')",a.scopeId,id,a.scopeEpoch).first<Row>();
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 if(await sha256(row.content)!==row.content_sha256)throw new MemoryError('MEMORY_CONTENT_CORRUPT');
 const {metadata:_,time_json,...rest}=row;
 return {...rest,time:intervalSchema.parse(JSON.parse(time_json))};
}
type RevisionRow={entry_id:string;semantic_revision:number;body_revision:number;content_sha256:string;content:string;metadata:string;disposition:string;time_json:string;snapshot_json:string;change_kind:string};
const SELECT_REVISION=`SELECT r.entry_id,r.semantic_revision,r.body_revision,r.snapshot_json,r.change_kind,
 b.content_sha256,c.content,h.metadata,s.disposition,s.time_json
 FROM memory_revisions r JOIN memory_entries e ON e.scope_id=r.scope_id AND e.id=r.entry_id
 JOIN memory_body_revisions b ON b.scope_id=r.scope_id AND b.entry_id=r.entry_id AND b.body_revision=r.body_revision
 JOIN memory_contents c ON c.scope_id=r.scope_id AND c.entry_id=r.entry_id
 JOIN memory_histories h ON h.scope_id=r.scope_id AND h.entry_id=r.entry_id
 JOIN memory_assertions s ON s.scope_id=r.scope_id AND s.entry_id=r.entry_id AND s.semantic_revision=r.semantic_revision
 JOIN memory_scopes scope ON scope.id=r.scope_id`;
async function hydrateRevision(row:RevisionRow){
 const content=historicalVersion({content:row.content,metadata:row.metadata},row.body_revision);
 if(await sha256(content)!==row.content_sha256)throw new MemoryError('MEMORY_CONTENT_CORRUPT');
 return {id:row.entry_id,semanticRevision:row.semantic_revision,bodyRevision:row.body_revision,content,disposition:row.disposition,
 time:intervalSchema.parse(JSON.parse(row.time_json)),snapshot:JSON.parse(row.snapshot_json),changeKind:row.change_kind};
}
/** Explicit audit read. Never use this function as a default current recall. */
export async function readMemoryRevision(env:Env,a:MemoryAccess,id:string,semanticRevision:number){
 await requireScope(env,a);
 const row=await q(env,SELECT_REVISION+` WHERE r.scope_id=? AND r.entry_id=? AND r.semantic_revision=? AND e.status<>'withdrawn'
 AND scope.epoch=? AND scope.status='active'`,a.scopeId,id,semanticRevision,a.scopeEpoch).first<RevisionRow>();
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 return hydrateRevision(row);
}
export async function findMemoryAt(env:Env,a:MemoryAccess,subjectId:string,attributeKey:string,at:string){
 await requireScope(env,a);const instant=instantSchema.parse(at);
 // One authoritative read with bounded result count; no per-revision D1
 // fan-out (important for the free plan's per-invocation query ceiling).
 const rows=(await q(env,SELECT_REVISION+` WHERE s.scope_id=? AND e.subject_id=? AND e.attribute_key=? AND e.status IN ('active','retired')
 AND scope.epoch=? AND scope.status='active' AND s.disposition IN ('current','valid_history')
 AND (s.start_kind='unbounded' OR (s.start_kind='known' AND s.valid_from<=?))
 AND (s.end_kind='unbounded' OR (s.end_kind='known' AND s.valid_until>?))
 ORDER BY s.valid_from DESC,s.entry_id,s.semantic_revision LIMIT 20`,a.scopeId,subjectId,attributeKey,a.scopeEpoch,instant,instant).all<RevisionRow>()).results;
 return Promise.all(rows.map(hydrateRevision));
}
