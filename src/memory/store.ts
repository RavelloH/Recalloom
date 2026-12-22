import {z} from 'zod';
import type {Env} from '../types.js';
import {sha256} from '../version.js';
import {memoryIdSchema,memoryKeySchema,memoryPlanSchema,memoryTypes,normativeForces,effectiveNormativeForce,type MemoryOperation,type MemoryPlan,type NormativeForce} from './model.js';
import {instantSchema,intervalSchema,unknownInterval,type Interval} from './time.js';
import {MemoryError,now,q,guard,requireScope,readScopeBatch,scopeGuard,batchOrExplain,requireMemoryManagement,canManageMemory,type MemoryAccess} from './access.js';
import {enqueueMemoryIndex} from './indexing.js';
import {attributedReport,evaluateOperation,containsCredential,type PolicyTarget} from './evidence-policy.js';
export {MemoryError,type MemoryAccess} from './access.js';

type Row={
 disposition:string;
 id:string;type:string;title:string;subject_id:string|null;attribute_key:string|null;qualifier_key:string|null;
 identity_key:string|null;cardinality:string;origin:'source'|'derived';status:string;archived_from:string|null;freshness:string;core_policy:string;normative_force:NormativeForce;
 body_revision:number;semantic_revision:number;state_revision:number;
 content:string;content_sha256:string;time_json:string;
};
type SourceRow={id:string;actor_id:string;source_kind:string;basis:string;content_sha256:string;observed_at:string|null;recorded_at:string};
export type ReceiptItem={id:string;op:MemoryOperation['op'];stateRevision:number;semanticRevision:number;bodyRevision:number;changed:boolean};
export type Receipt={mutationId:string;items:ReceiptItem[]};
// The current body is the body of the current semantic revision.
const SELECT_ENTRY=`SELECT e.*,r.content,r.content_sha256,a.time_json,a.disposition
 FROM memory_entries e
 JOIN memory_revisions r ON r.scope_id=e.scope_id AND r.entry_id=e.id AND r.semantic_revision=e.semantic_revision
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
/** Closing at or before a known start would leave an empty or inverted interval. */
export const invertsInterval=(old:Interval,end?:string)=>Boolean(end&&old.start.kind==='known'&&end<=old.start.at);
function closeInterval(old:Interval,end?:string):Interval{
 if(!end)return old;
 if(invertsInterval(old,end))throw new MemoryError('INVALID_ARGUMENT','The new validity would end before the current value starts.');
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
 const [result]=await readScopeBatch(env,a,[q(env,'SELECT actor_id,payload_hash,receipt_json FROM memory_mutations WHERE scope_id=? AND mutation_id=?',a.scopeId,plan.mutationId)]);
 const r=result!.results[0] as {actor_id:string;payload_hash:string;receipt_json:string}|undefined;
 if(!r)return null;
 if(r.actor_id!==a.actorId||r.payload_hash!==digest)throw new MemoryError('IDEMPOTENCY_CONFLICT');
 return JSON.parse(r.receipt_json) as Receipt;
}
const revision=(env:Env,a:MemoryAccess,id:string,sem:number,body:number,content:string,hash:string,kind:string,snapshot:unknown,reason:string,mutation:string,ts:string)=>
 q(env,`INSERT INTO memory_revisions(scope_id,entry_id,semantic_revision,body_revision,content,content_sha256,change_kind,snapshot_json,actor_id,reason,mutation_id,recorded_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,a.scopeId,id,sem,body,content,hash,kind,JSON.stringify(snapshot),a.actorId,reason,mutation,ts);

/** Atomic domain mutation. No index, HTTP, or LLM side effects are invoked here.
 * Model input must be bound to a verified candidate/source range by the caller
 * before this service is exposed to automatic Curator writes.
 */
export async function commitMemoryMutation(env:Env,a:MemoryAccess,input:unknown,extra?:(ts:string,items:ReceiptItem[])=>D1PreparedStatement[],mode:'evidence'|'agent-create'='evidence'):Promise<Receipt>{
 const plan=memoryPlanSchema.parse(input),digest=await sha256(JSON.stringify(mode==='evidence'?plan:{mode,plan}));
 if(mode==='agent-create'){
  requireMemoryManagement(a);
  if(!a.grantId||plan.operations.some(o=>o.op!=='create'||o.cardinality==='single'||o.normativeForce!=='none'||containsCredential(o.title+'\n'+o.content+'\n'+(o.reason??''))))throw new MemoryError('INVALID_AGENT_MEMORY');
 }
 await requireScope(env,a);
 const previous=await receipt(env,a,plan,digest);if(previous)return previous;
 const ids=plan.operations.flatMap(o=>'targetId'in o?[o.targetId]:[]);
 const sourceIds=[...new Set(plan.operations.flatMap(o=>o.sourceIds))];
 const sourceRows=(await q(env,`SELECT id,actor_id,source_kind,basis,content_sha256,observed_at,recorded_at FROM memory_sources
 WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(sourceIds)).all<SourceRow>()).results;
 const bySource=new Map(sourceRows.map(r=>[r.id,r]));
 const rows=ids.length?(await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify(ids)).all<Row>()).results:[];
 const byId=new Map(rows.map(r=>[r.id,r]));
 const existingEvidence=ids.length?(await q(env,`SELECT v.entry_id,v.semantic_revision,v.source_id,s.basis,s.actor_id,
  (SELECT r.actor_id FROM memory_revisions r WHERE r.scope_id=v.scope_id AND r.entry_id=v.entry_id AND r.semantic_revision=1) AS creator FROM memory_evidence v
 JOIN memory_sources s ON s.scope_id=v.scope_id AND s.id=v.source_id
 WHERE v.scope_id=? AND v.entry_id IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(ids))
 .all<{entry_id:string;semantic_revision:number;source_id:string;basis:string;actor_id:string;creator:string|null}>()).results:[];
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
  if(sources.some(s=>!s))throw new MemoryError('INVALID_EVIDENCE');
  const policySources=sources.map(s=>s&&{id:s.id,basis:s.basis,actorId:s.actor_id});
  const verifiedAt=sources.filter((s):s is SourceRow=>Boolean(s&&strong(s)))
    .map(s=>s.observed_at??s.recorded_at).sort().at(-1)??ts;
  if(op.op==='create'){
   const agent=mode==='agent-create';
   if(agent&&sources.some(s=>!s||s.actor_id!==a.actorId||!['assistant-reported','inferred','external-reported'].includes(s.basis)))throw new MemoryError('INVALID_EVIDENCE');
   const decision=agent?null:evaluateOperation(op,policySources);
   if(decision&&!decision.ok)throw new MemoryError(decision.code);
   const reported=agent||decision?.route==='report';
   const id=crypto.randomUUID(),time=op.time??unknownInterval(),status=op.historical?'retired':'active';
   if(op.historical&&time.end.kind!=='known')throw new MemoryError('HISTORY_REQUIRES_END');
   const subjectId=canonical('subject',op.subjectId),attributeKey=canonical('attribute',op.attributeKey),qualifierKey=canonical('qualifier',op.qualifierKey);
   // The identity hash is computed only from server-normalized, alias-resolved keys.
   const identity=op.cardinality==='single'&&subjectId&&attributeKey?
    await sha256(JSON.stringify([subjectId,attributeKey,qualifierKey])):null;
   const force=effectiveNormativeForce(op.type,op.normativeForce,op.title,op.content,reported);
   const content=agent?op.content:reported?attributedReport(op.content):op.content;
   const hash=await sha256(content),freshness=reported?'unverified':'verified';
   const snapshot={type:op.type,title:op.title,subjectId,attributeKey,qualifierKey,cardinality:op.cardinality,normativeForce:force,status,time,freshness,evidence:agent?'agent':decision!.route,...(agent?{writeMode:'agent'}:{})};
   statements.push(...historyGuard(env,a.scopeId,identity,time),
    q(env,`INSERT INTO memory_entries(scope_id,id,type,title,subject_id,attribute_key,qualifier_key,identity_key,cardinality,normative_force,status,freshness,body_revision,semantic_revision,state_revision,created_at,updated_at,last_verified_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,1,1,?,?,?)`,a.scopeId,id,op.type,op.title,subjectId,attributeKey,qualifierKey,identity,op.cardinality,force,status,freshness,ts,ts,reported?null:verifiedAt),
    revision(env,a,id,1,1,content,hash,'create',snapshot,op.reason??'',plan.mutationId,ts),
    assertion(env,a.scopeId,id,1,op.historical?'valid_history':'current',time),
    evidence(env,a,id,1,op.sourceIds,ts),
    enqueueMemoryIndex(env,a.scopeId,id,ts));
   items.push({id,op:op.op,stateRevision:1,semanticRevision:1,bodyRevision:1,changed:true});
   continue;
  }
  const row=assertCurrent(byId.get(op.targetId),op),id=row.id;
  const prior=existingEvidence.filter(e=>e.entry_id===id);
  const target:PolicyTarget={type:row.type,freshness:row.freshness,title:row.title,normativeForce:row.normative_force,evidence:new Set(prior.map(e=>e.source_id)),
   creator:prior[0]?.creator??null};
  const decision=evaluateOperation(op,policySources,target);
  if(!decision.ok)throw new MemoryError(decision.code);
  const novel=decision.novel,reported=decision.route==='report';
  const novelVerifiedAt=decision.novelStrong.map(s=>bySource.get(s)!).map(s=>s.observed_at??s.recorded_at).sort().at(-1)??ts;
  statements.push(guard(env,"EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=? AND status='active')",a.scopeId,id,op.expectedStateRevision));
  if(op.op==='reinforce'){
   if(novel.length){
    // Repeated reports add evidence but never a verification time.
    statements.push(evidence(env,a,id,row.semantic_revision,novel,ts),
     q(env,`UPDATE memory_entries SET state_revision=state_revision+1,updated_at=?,
      last_verified_at=CASE WHEN ? THEN last_verified_at ELSE MAX(COALESCE(last_verified_at,''),?) END WHERE scope_id=? AND id=?`,ts,(reported||row.freshness==='unverified')?1:0,novelVerifiedAt,a.scopeId,id));
   }
   items.push({id,op:op.op,stateRevision:row.state_revision+Number(novel.length>0),semanticRevision:row.semantic_revision,bodyRevision:row.body_revision,changed:novel.length>0});
   continue;
  }
  const oldTime=intervalSchema.parse(JSON.parse(row.time_json));
  const sem=row.semantic_revision+1,state=row.state_revision+1;
  const nextContent=op.op==='invalidate'?row.content:reported?attributedReport(op.content):op.content;
  const nextTitle=op.op==='invalidate'?row.title:op.title??row.title;
  const contentChanged=nextContent!==row.content,bodyRev=row.body_revision+Number(contentChanged);
  const nextForce=op.op==='invalidate'?row.normative_force:
   effectiveNormativeForce(row.type as Parameters<typeof effectiveNormativeForce>[0],op.normativeForce??row.normative_force,nextTitle,nextContent,reported);
  const nextFreshness=decision.freshness==='keep'?row.freshness:decision.freshness;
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
  const nextHash=contentChanged?await sha256(nextContent):row.content_sha256;
  const snapshot={type:row.type,title:nextTitle,subjectId:row.subject_id,attributeKey:row.attribute_key,
   qualifierKey:row.qualifier_key,cardinality:row.cardinality,normativeForce:nextForce,corePolicy:row.core_policy,status,time:nextInterval,freshness:nextFreshness,evidence:decision.route};
  statements.push(updateAssertion(env,a.scopeId,id,row.semantic_revision,oldDisposition,oldInterval),
   ...(newDisposition==='current'?historyGuard(env,a.scopeId,row.identity_key,nextInterval):[]),
   q(env,`UPDATE memory_entries SET title=?,status=?,normative_force=?,body_revision=?,semantic_revision=?,state_revision=?,freshness=?,
     updated_at=?,last_verified_at=CASE WHEN ? THEN MAX(COALESCE(last_verified_at,''),?) ELSE last_verified_at END WHERE scope_id=? AND id=?`,
     nextTitle,status,nextForce,bodyRev,sem,state,nextFreshness,ts,decision.freshness==='verified'?1:0,novelVerifiedAt,a.scopeId,id),
   revision(env,a,id,sem,bodyRev,nextContent,nextHash,op.op,snapshot,op.reason,plan.mutationId,ts),
   assertion(env,a.scopeId,id,sem,newDisposition,nextInterval),
   evidence(env,a,id,sem,op.sourceIds,ts));
  // Only text that feeds the projection triggers re-embedding; validity, status and
  // evidence changes are enforced from D1 at recall time.
  if(contentChanged||nextTitle!==row.title)statements.push(enqueueMemoryIndex(env,a.scopeId,id,ts));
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
 // Callers may bind bookkeeping (watermarks, deferred items) to the same transaction.
 if(extra)statements.push(...extra(ts,items));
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
export async function readMemoryEntry(env:Env,a:MemoryAccess,id:string,includeArchived=false){
 const [result]=await readScopeBatch(env,a,[q(env,SELECT_ENTRY+" WHERE e.scope_id=? AND e.id=? AND (e.status<>'withdrawn' OR ?=1)",a.scopeId,id,Number(includeArchived&&canManageMemory(a)))]);
 const row=result!.results[0] as Row|undefined;
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 if(await sha256(row.content)!==row.content_sha256)throw new MemoryError('MEMORY_CONTENT_CORRUPT');
 const {time_json,...rest}=row;
 return {...rest,lifecycle:row.status==='withdrawn'?'archived':'normal',assertionStatus:row.status==='withdrawn'?row.archived_from:row.status,time:intervalSchema.parse(JSON.parse(time_json))};
}
type RevisionRow={entry_id:string;semantic_revision:number;body_revision:number;content_sha256:string;content:string;disposition:string;time_json:string;snapshot_json:string;change_kind:string};
const SELECT_REVISION=`SELECT r.entry_id,r.semantic_revision,r.body_revision,r.content,r.content_sha256,r.snapshot_json,r.change_kind,
 s.disposition,s.time_json
 FROM memory_revisions r JOIN memory_entries e ON e.scope_id=r.scope_id AND e.id=r.entry_id
 JOIN memory_assertions s ON s.scope_id=r.scope_id AND s.entry_id=r.entry_id AND s.semantic_revision=r.semantic_revision
 JOIN memory_scopes scope ON scope.id=r.scope_id`;
async function hydrateRevision(row:RevisionRow){
 if(await sha256(row.content)!==row.content_sha256)throw new MemoryError('MEMORY_CONTENT_CORRUPT');
 return {id:row.entry_id,semanticRevision:row.semantic_revision,bodyRevision:row.body_revision,content:row.content,disposition:row.disposition,
 time:intervalSchema.parse(JSON.parse(row.time_json)),snapshot:JSON.parse(row.snapshot_json),changeKind:row.change_kind};
}
/** Explicit audit read. Never use this function as a default current recall. */
export async function readMemoryRevision(env:Env,a:MemoryAccess,id:string,semanticRevision:number){
 const [result]=await readScopeBatch(env,a,[q(env,SELECT_REVISION+` WHERE r.scope_id=? AND r.entry_id=? AND r.semantic_revision=? AND e.status<>'withdrawn'`,a.scopeId,id,semanticRevision)]);
 const row=result!.results[0] as RevisionRow|undefined;
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 return hydrateRevision(row);
}
export async function findMemoryAt(env:Env,a:MemoryAccess,subjectId:string,attributeKey:string,at:string){
 const instant=instantSchema.parse(at);
 // One authoritative read with bounded result count; no per-revision D1
 // fan-out (important for the free plan's per-invocation query ceiling).
 const [result]=await readScopeBatch(env,a,[q(env,SELECT_REVISION+` WHERE s.scope_id=? AND e.subject_id=? AND e.attribute_key=? AND e.status IN ('active','retired')
 AND s.disposition IN ('current','valid_history')
 AND (s.start_kind='unbounded' OR (s.start_kind='known' AND s.valid_from<=?))
 AND (s.end_kind='unbounded' OR (s.end_kind='known' AND s.valid_until>?))
 ORDER BY s.valid_from DESC,s.entry_id,s.semantic_revision LIMIT 20`,a.scopeId,subjectId,attributeKey,instant,instant)]);
 return Promise.all((result!.results as RevisionRow[]).map(hydrateRevision));
}

const trustInput=z.object({
 requestId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
 action:z.enum(['confirm','review']).describe('confirm: the owner attests the statement as written; review: the owner flags it as doubtful.'),
 expectedStateRevision:z.number().int().min(1),
 note:z.string().trim().min(1).max(500).optional()
}).strict().refine(x=>x.action==='confirm'||Boolean(x.note),'A review flag needs a reason');
/** Owner-only trust change. Confirming attests the statement exactly as written: for
 * "an agent reported the tests passed" it confirms that report, not that the tests pass;
 * to confirm the outcome itself the owner first rewrites the statement. The change is a
 * new semantic revision with the same body (no re-embedding) so recall sees it once,
 * and the confirmation is kept as evidence next to the original reports. */
export async function changeMemoryTrust(env:Env,a:MemoryAccess,id:string,raw:unknown){
 if(a.grantId)throw new MemoryError('OWNER_REQUIRED');
 const input=trustInput.parse(raw);await requireScope(env,a);
 const mutationId='trust:'+input.requestId,digest=await sha256(JSON.stringify([id,input]));
 const previous=await receipt(env,a,{mutationId,operations:[]} as unknown as MemoryPlan,digest);if(previous)return previous;
 const row=await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id=?',a.scopeId,id).first<Row>();
 if(!row||row.status==='withdrawn')throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==input.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 if(row.status!=='active')throw new MemoryError('MEMORY_NOT_ACTIVE');
 const next=input.action==='confirm'?'verified':'needs_review';
 if(row.freshness===next)throw new MemoryError('MEMORY_TRUST_UNCHANGED');
 const sourceId='web:'+mutationId;
 await registerMemorySource(env,a,{id:sourceId,sourceKind:'manual',basis:'user-stated',content:input.action==='confirm'?
  `Owner confirmed this memory as written:\n${row.title}\n\n${row.content}${input.note?'\n\n'+input.note:''}`:`Owner flagged this memory for review: ${input.note}`});
 const ts=now(),sem=row.semantic_revision+1,state=row.state_revision+1,time=intervalSchema.parse(JSON.parse(row.time_json));
 const snapshot={type:row.type,title:row.title,subjectId:row.subject_id,attributeKey:row.attribute_key,qualifierKey:row.qualifier_key,
  cardinality:row.cardinality,normativeForce:row.normative_force,corePolicy:row.core_policy,status:row.status,time,freshness:next,evidence:'owner',trust:input.action};
 const result:Receipt={mutationId,items:[{id,op:'refine',stateRevision:state,semanticRevision:sem,bodyRevision:row.body_revision,changed:true}]};
 const reason=input.note??(input.action==='confirm'?'Owner confirmed':'Owner flagged for review');
 try{
  await env.DB.batch([scopeGuard(env,a),
   guard(env,"EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=? AND status='active')",a.scopeId,id,input.expectedStateRevision),
   updateAssertion(env,a.scopeId,id,row.semantic_revision,'refined',time),
   revision(env,a,id,sem,row.body_revision,row.content,row.content_sha256,'refine',snapshot,reason,mutationId,ts),
   assertion(env,a.scopeId,id,sem,'current',time),
   q(env,`INSERT OR IGNORE INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at)
    SELECT scope_id,entry_id,?,source_id,recorded_at FROM memory_evidence WHERE scope_id=? AND entry_id=? AND semantic_revision=?`,sem,a.scopeId,id,row.semantic_revision),
   evidence(env,a,id,sem,[sourceId],ts),
   q(env,`UPDATE memory_entries SET semantic_revision=?,state_revision=?,freshness=?,updated_at=?,
    last_verified_at=CASE WHEN ? THEN ? ELSE last_verified_at END WHERE scope_id=? AND id=?`,sem,state,next,ts,next==='verified'?1:0,ts,a.scopeId,id),
   q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',
    a.scopeId,mutationId,a.actorId,digest,JSON.stringify(result),ts)]);
 }catch(error){
  await requireScope(env,a);
  const saved=await receipt(env,a,{mutationId,operations:[]} as unknown as MemoryPlan,digest);if(saved)return saved;
  if(/memory_write_conflict|memory_write_guard/i.test(String(error instanceof Error?error.message:error)))throw new MemoryError('STALE_REVISION');
  throw error;
 }
 return result;
}

// Deliberate management is separate from the Curator plan protocol.
export const memoryEditInput=z.object({
 requestId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),expectedStateRevision:z.number().int().positive(),
 reason:z.string().trim().min(1).max(500),
 changes:z.object({
  title:z.string().trim().min(1).max(200).optional(),type:z.enum(memoryTypes).optional(),
  normativeForce:z.enum(normativeForces).optional(),corePolicy:z.enum(['none','relevant','pinned']).optional(),
  review:z.literal(true).optional(),
  content:z.string().trim().min(1).refine(x=>!x.includes('\u0000')&&new TextEncoder().encode(x).length<=16384).optional()
 }).strict(),
 kind:z.enum(['correct','supersede','refine']).optional(),time:intervalSchema.optional()
}).strict();
const editForceRank:Record<NormativeForce,number>={none:0,prefer:1,should:2,must:3,must_not:3};
export async function editMemoryEntry(env:Env,a:MemoryAccess,id:string,raw:unknown){
 requireMemoryManagement(a);
 const input=memoryEditInput.parse(raw),c=input.changes;
 if(!Object.keys(c).length||Boolean(c.content)!==Boolean(input.kind)||input.time&&input.kind!=='correct'&&input.kind!=='supersede')throw new MemoryError('INVALID_ARGUMENT','Provide changes; content requires a semantic kind and only correct/supersede accepts time.');
 await requireScope(env,a);
 const mutationId='edit:'+await sha256(JSON.stringify([a.grantId??'owner',a.actorId,input.requestId]));
 const digest=await sha256(JSON.stringify([id,input]));
 const plan={mutationId,operations:[]} as unknown as MemoryPlan;
 const saved=await receipt(env,a,plan,digest);if(saved)return saved;
 const row=await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id=?',a.scopeId,id).first<Row>();
 if(!row||row.status==='withdrawn')throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==input.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 const title=c.title??row.title,body=c.content??row.content,type=c.type??row.type;
 const textChanged=body!==row.content||title!==row.title,bodyChanged=body!==row.content;
 if(containsCredential(input.reason+'\n'+title+'\n'+body))throw new MemoryError('INVALID_AGENT_MEMORY');
 if(input.kind&&(!bodyChanged||row.status!=='active'))throw new MemoryError('MEMORY_NOT_ACTIVE','A semantic edit requires changed content and an active entry.');
 if(textChanged&&row.cardinality==='single')throw new MemoryError('EVIDENCE_REQUIRED','Use an evidence-based update for a single-valued identity.');
 const freshness=textChanged?'unverified':c.review?'needs_review':row.freshness;
 let force=c.normativeForce??row.normative_force,core=c.corePolicy??row.core_policy;
 if(a.grantId&&c.normativeForce!==undefined&&(editForceRank[force]>editForceRank[row.normative_force]||editForceRank[force]===3&&force!==row.normative_force))
  throw new MemoryError('EVIDENCE_REQUIRED','Increasing normative authority requires explicit user evidence.');
 if(freshness!=='verified'){
  if(c.normativeForce!==undefined&&force!=='none'||c.corePolicy==='pinned')throw new MemoryError('EVIDENCE_REQUIRED','Only verified statements may be pinned or assigned normative authority.');
  force='none';if(core==='pinned')core='none';
 }
 if(core==='pinned'&&row.status!=='active')throw new MemoryError('MEMORY_NOT_ACTIVE');
 const changed=textChanged||type!==row.type||force!==row.normative_force||core!==row.core_policy||freshness!==row.freshness;
 const sem=row.semantic_revision+Number(changed),state=row.state_revision+Number(changed),bodyRev=row.body_revision+Number(bodyChanged);
 const ts=now(),result:Receipt={mutationId,items:[{id,op:input.kind??'refine',stateRevision:state,semanticRevision:sem,bodyRevision:bodyRev,changed}]};
 const oldTime=intervalSchema.parse(JSON.parse(row.time_json));
 let oldInterval=oldTime,nextInterval=oldTime,oldDisposition='refined';
 if(input.kind==='correct'){oldDisposition='disputed';nextInterval=input.time??oldTime;}
 if(input.kind==='supersede'){nextInterval=input.time??unknownInterval();oldDisposition='disputed';}
 // An unverified edit cannot establish that an earlier assertion was false or that its validity ended at a particular time.
 const statements=[scopeGuard(env,a),guard(env,'EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=?)',a.scopeId,id,input.expectedStateRevision)];
 if(changed){
  const snapshot={type,title,subjectId:row.subject_id,attributeKey:row.attribute_key,qualifierKey:row.qualifier_key,cardinality:row.cardinality,normativeForce:force,corePolicy:core,status:row.status,time:nextInterval,freshness,writeMode:a.grantId?'agent':'owner',management:'edit',...(input.kind?{proposedChange:input.kind}:{}),evidence:textChanged?'agent':'retained'};
  const hash=bodyChanged?await sha256(body):row.content_sha256;
  statements.push(updateAssertion(env,a.scopeId,id,row.semantic_revision,oldDisposition,oldInterval),
   revision(env,a,id,sem,bodyRev,body,hash,input.kind??'refine',snapshot,input.reason,mutationId,ts),
   assertion(env,a.scopeId,id,sem,row.disposition,nextInterval));
  if(textChanged){
   const sourceId=mutationId,sourceHash=await sha256(body);
   statements.push(guard(env,"NOT EXISTS(SELECT 1 FROM memory_tombstones WHERE scope_id=? AND kind='source' AND id=?)",a.scopeId,sourceId),
    q(env,"INSERT INTO memory_sources(scope_id,id,actor_id,source_kind,basis,content,content_sha256,recorded_at) VALUES(?,?,?,'interaction','assistant-reported',?,?,?)",a.scopeId,sourceId,a.actorId,body,sourceHash,ts),
    evidence(env,a,id,sem,[sourceId],ts),enqueueMemoryIndex(env,a.scopeId,id,ts));
  }else statements.push(q(env,"INSERT INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at) SELECT scope_id,entry_id,?,source_id,recorded_at FROM memory_evidence WHERE scope_id=? AND entry_id=? AND semantic_revision=?",sem,a.scopeId,id,row.semantic_revision));
  statements.push(q(env,"UPDATE memory_entries SET title=?,type=?,normative_force=?,core_policy=?,freshness=?,body_revision=?,semantic_revision=?,state_revision=?,updated_at=?,last_verified_at=CASE WHEN ? THEN NULL ELSE last_verified_at END WHERE scope_id=? AND id=?",title,type,force,core,freshness,bodyRev,sem,state,ts,Number(textChanged),a.scopeId,id));
 }
 statements.push(q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',a.scopeId,mutationId,a.actorId,digest,JSON.stringify(result),ts));
 try{await batchOrExplain(env,a,statements);}catch(error){await requireScope(env,a);const replay=await receipt(env,a,plan,digest);if(replay)return replay;throw error;}
 return result;
}

const identityKey=z.union([memoryKeySchema,z.null()]);
export const memoryIdentityInput=z.object({
 requestId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),expectedStateRevision:z.number().int().positive(),
 subjectId:identityKey,attributeKey:identityKey,qualifierKey:identityKey,cardinality:z.enum(['none','multi','single']),
 reason:z.string().trim().min(1).max(500),dryRun:z.boolean().default(true),previewToken:z.string().regex(/^[0-9a-f]{64}$/).optional()
}).strict();
export async function reclassifyMemoryIdentity(env:Env,a:MemoryAccess,id:string,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=memoryIdentityInput.parse(raw),S=a.scopeId;
 if(containsCredential(x.reason+'\n'+[x.subjectId,x.attributeKey,x.qualifierKey].join('\n')))throw new MemoryError('INVALID_AGENT_MEMORY');
 if(x.cardinality==='single'&&(!x.subjectId||!x.attributeKey))throw new MemoryError('INVALID_ARGUMENT','Single identity requires subject and attribute keys.');
 const mutationId='identity:'+await sha256(JSON.stringify([a.grantId??'owner',a.actorId,x.requestId]));
 const {dryRun,previewToken,...payload}=x,digest=await sha256(JSON.stringify([id,payload]));
 const plan={mutationId,operations:[]} as unknown as MemoryPlan;
 const saved=await receipt(env,a,plan,digest);if(saved)return saved;
 const row=await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id=?',S,id).first<Row>();
 if(!row||row.status==='withdrawn')throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==x.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 if(row.status!=='active'||row.normative_force!=='none'||row.core_policy==='pinned'||row.type==='constraint')throw new MemoryError('IDENTITY_REQUIRES_REVIEW','Only active non-normative non-pinned entries can be reclassified.');
 if(x.cardinality==='single'&&row.freshness!=='verified')throw new MemoryError('EVIDENCE_REQUIRED','Confirm the statement before assigning a single-valued identity.');
 // findMemoryAt addresses history by the entry's current keys. Never silently move
 // a previously valid historical assertion onto a different identity.
 const hasHistory=await q(env,"SELECT 1 FROM memory_assertions WHERE scope_id=? AND entry_id=? AND disposition='valid_history' LIMIT 1",S,id).first();
 if(hasHistory)throw new MemoryError('IDENTITY_HISTORY_REQUIRES_REVIEW','This entry has a historical timeline; do not reclassify it in place.');
 const keys=[['subject',x.subjectId],['attribute',x.attributeKey],['qualifier',x.qualifierKey]] as const;
 const aliases=(await q(env,"SELECT kind,alias,canonical FROM memory_key_aliases WHERE scope_id=? AND kind||char(0)||alias IN (SELECT value FROM json_each(?)) ORDER BY kind,alias",S,JSON.stringify(keys.filter(k=>k[1]!==null).map(k=>k[0]+'\u0000'+k[1]))).all<{kind:string;alias:string;canonical:string}>()).results;
 const canonical=(kind:string,key:string|null)=>key===null?null:aliases.find(v=>v.kind===kind&&v.alias===key)?.canonical??key;
 const subjectId=canonical('subject',x.subjectId),attributeKey=canonical('attribute',x.attributeKey),qualifierKey=canonical('qualifier',x.qualifierKey);
 const identity=x.cardinality==='single'?await sha256(JSON.stringify([subjectId,attributeKey,qualifierKey])):null;
 const time=intervalSchema.parse(JSON.parse(row.time_json));
 const conflicts=identity?(await q(env,"SELECT id,state_revision,title FROM memory_entries WHERE scope_id=? AND identity_key=? AND status='active' AND id<>? LIMIT 2",S,identity,id).all<{id:string;state_revision:number;title:string}>()).results:[];
 const historical=identity&&time.start.kind!=='unknown'&&time.end.kind!=='unknown'?(await q(env,`SELECT DISTINCT e.id FROM memory_entries e JOIN memory_assertions h ON h.scope_id=e.scope_id AND h.entry_id=e.id
  WHERE e.scope_id=? AND e.identity_key=? AND e.id<>? AND e.status IN ('active','retired') AND h.disposition IN ('current','valid_history') AND h.start_kind<>'unknown' AND h.end_kind<>'unknown'
  AND (h.end_kind='unbounded' OR ? IS NULL OR h.valid_until>?) AND (h.start_kind='unbounded' OR ? IS NULL OR h.valid_from<?) ORDER BY e.id LIMIT 20`,S,identity,id,time.start.kind==='known'?time.start.at:null,time.start.kind==='known'?time.start.at:null,time.end.kind==='known'?time.end.at:null,time.end.kind==='known'?time.end.at:null).all<{id:string}>()).results:[];
 const token=await sha256(JSON.stringify([S,a.scopeEpoch,a.grantId??null,a.actorId,digest,aliases,conflicts,historical]));
 if(dryRun)return {dryRun:true,id,subjectId,attributeKey,qualifierKey,cardinality:x.cardinality,identityKey:identity,conflicts,historicalConflicts:historical,previewToken:token};
 if(!previewToken)throw new MemoryError('PREVIEW_REQUIRED');
 if(previewToken!==token)throw new MemoryError('PREVIEW_CHANGED');
 if(conflicts.length)throw new MemoryError('IDENTITY_CONFLICT','Resolve the other active value explicitly; no entry was changed.');
 if(historical.length)throw new MemoryError('HISTORY_CONFLICT');
 const changed=subjectId!==row.subject_id||attributeKey!==row.attribute_key||qualifierKey!==row.qualifier_key||identity!==row.identity_key||x.cardinality!==row.cardinality;
 const sem=row.semantic_revision+Number(changed),state=row.state_revision+Number(changed),ts=now();
 const result:Receipt={mutationId,items:[{id,op:'refine',stateRevision:state,semanticRevision:sem,bodyRevision:row.body_revision,changed}]};
 const statements=[scopeGuard(env,a),guard(env,"EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=? AND status='active')",S,id,x.expectedStateRevision)];
 for(const [kind,key] of keys)if(key!==null)statements.push(guard(env,"COALESCE((SELECT canonical FROM memory_key_aliases WHERE scope_id=? AND kind=? AND alias=?),?)=?",S,kind,key,key,canonical(kind,key)));
 if(changed){
  const snapshot={type:row.type,title:row.title,subjectId,attributeKey,qualifierKey,cardinality:x.cardinality,normativeForce:row.normative_force,corePolicy:row.core_policy,status:row.status,time,freshness:row.freshness,management:'identity',previousIdentity:{subjectId:row.subject_id,attributeKey:row.attribute_key,qualifierKey:row.qualifier_key,cardinality:row.cardinality},evidence:'retained'};
  statements.push(updateAssertion(env,S,id,row.semantic_revision,'refined',time),...historyGuard(env,S,identity,time),
   revision(env,a,id,sem,row.body_revision,row.content,row.content_sha256,'refine',snapshot,x.reason,mutationId,ts),assertion(env,S,id,sem,row.disposition,time),
   q(env,"INSERT INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at) SELECT scope_id,entry_id,?,source_id,recorded_at FROM memory_evidence WHERE scope_id=? AND entry_id=? AND semantic_revision=?",sem,S,id,row.semantic_revision),
   q(env,"UPDATE memory_entries SET subject_id=?,attribute_key=?,qualifier_key=?,identity_key=?,cardinality=?,semantic_revision=?,state_revision=?,updated_at=? WHERE scope_id=? AND id=?",subjectId,attributeKey,qualifierKey,identity,x.cardinality,sem,state,ts,S,id));
  if(subjectId!==row.subject_id)statements.push(enqueueMemoryIndex(env,S,id,ts));
 }
 statements.push(q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',S,mutationId,a.actorId,digest,JSON.stringify(result),ts));
 try{await batchOrExplain(env,a,statements);}catch(error){await requireScope(env,a);const replay=await receipt(env,a,plan,digest);if(replay)return replay;throw error;}
 return result;
}

// An ambiguous legacy archive can be recovered for review, never asserted as true.
export const memoryRepairArchiveInput=z.object({requestId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),expectedStateRevision:z.number().int().positive(),reason:z.string().trim().min(1).max(500)}).strict();
export async function repairLegacyArchive(env:Env,a:MemoryAccess,id:string,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=memoryRepairArchiveInput.parse(raw),S=a.scopeId;
 if(containsCredential(x.reason))throw new MemoryError('INVALID_AGENT_MEMORY');
 const mutationId='archive-repair:'+await sha256(JSON.stringify([a.grantId??'owner',a.actorId,x.requestId])),digest=await sha256(JSON.stringify([id,x]));
 const plan={mutationId,operations:[]} as unknown as MemoryPlan;
 const saved=await receipt(env,a,plan,digest);if(saved)return saved;
 const row=await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id=?',S,id).first<Row>();
 if(!row)throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==x.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 if(row.status!=='withdrawn'||row.archived_from!==null)throw new MemoryError('INVALID_ARGUMENT','Only an archive with unknown original status can use this repair.');
 const sem=row.semantic_revision+1,state=row.state_revision+1,ts=now(),time=intervalSchema.parse(JSON.parse(row.time_json));
 const snapshot={type:row.type,title:row.title,subjectId:row.subject_id,attributeKey:row.attribute_key,qualifierKey:row.qualifier_key,cardinality:row.cardinality,status:'disputed',freshness:'needs_review',normativeForce:'none',corePolicy:'none',time,management:'legacy_archive_repair',evidence:'retained'};
 const result:Receipt={mutationId,items:[{id,op:'refine',stateRevision:state,semanticRevision:sem,bodyRevision:row.body_revision,changed:true}]};
 try{await batchOrExplain(env,a,[scopeGuard(env,a),guard(env,"EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=? AND status='withdrawn' AND archived_from IS NULL)",S,id,x.expectedStateRevision),
  revision(env,a,id,sem,row.body_revision,row.content,row.content_sha256,'refine',snapshot,x.reason,mutationId,ts),assertion(env,S,id,sem,'disputed',time),
  q(env,"INSERT INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at) SELECT scope_id,entry_id,?,source_id,recorded_at FROM memory_evidence WHERE scope_id=? AND entry_id=? AND semantic_revision=?",sem,S,id,row.semantic_revision),
  q(env,"UPDATE memory_entries SET status='disputed',archived_from=NULL,freshness='needs_review',normative_force='none',core_policy='none',semantic_revision=?,state_revision=?,updated_at=? WHERE scope_id=? AND id=?",sem,state,ts,S,id),
  q(env,"INSERT INTO memory_events(scope_id,entry_id,kind,actor_id,reason,recorded_at) VALUES(?,?,'restore',?,?,?)",S,id,a.actorId,x.reason,ts),
  q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',S,mutationId,a.actorId,digest,JSON.stringify(result),ts)]);
 }catch(error){await requireScope(env,a);const replay=await receipt(env,a,plan,digest);if(replay)return replay;throw error;}
 return result;
}

// Explicit trust upgrade from an already admitted user source, not arbitrary agent text.
export const memoryConfirmEvidenceInput=z.object({
 requestId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),expectedStateRevision:z.number().int().positive(),
 sourceId:memoryIdSchema,reason:z.string().trim().min(1).max(500),resolveDispute:z.boolean().optional()
}).strict();
export async function confirmMemoryEvidence(env:Env,a:MemoryAccess,id:string,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=memoryConfirmEvidenceInput.parse(raw),S=a.scopeId;
 if(containsCredential(x.reason))throw new MemoryError('INVALID_AGENT_MEMORY');
 const mutationId='confirm-evidence:'+await sha256(JSON.stringify([a.grantId??'owner',a.actorId,x.requestId])),digest=await sha256(JSON.stringify([id,x]));
 const plan={mutationId,operations:[]} as unknown as MemoryPlan;
 const saved=await receipt(env,a,plan,digest);if(saved)return saved;
 const row=await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id=?',S,id).first<Row>();
 if(!row||row.status==='withdrawn')throw new MemoryError('MEMORY_NOT_FOUND');
 if(row.state_revision!==x.expectedStateRevision)throw new MemoryError('STALE_REVISION');
 const resolving=x.resolveDispute===true;
 if(resolving?row.status!=='disputed':row.status!=='active')throw new MemoryError(resolving?'MEMORY_NOT_DISPUTED':'MEMORY_NOT_ACTIVE');
 if(resolving&&await q(env,"SELECT 1 FROM memory_assertions WHERE scope_id=? AND entry_id=? AND disposition='valid_history' LIMIT 1",S,id).first())throw new MemoryError('IDENTITY_HISTORY_REQUIRES_REVIEW','Historical disputes require explicit timeline review.');
 if(row.freshness==='verified'&&!resolving)throw new MemoryError('MEMORY_TRUST_UNCHANGED');
 if(row.normative_force!=='none'||row.core_policy==='pinned')throw new MemoryError('EVIDENCE_REQUIRED','Use the owner review path for protected rules and pinned memories.');
 const source=await q(env,"SELECT id,actor_id,basis,content,content_sha256,recorded_at,observed_at FROM memory_sources WHERE scope_id=? AND id=? AND basis IN ('user-stated','user-corrected')",S,x.sourceId).first<SourceRow&{content:string}>();
 // Only an actual admitted statement by the same client, verbatim as written.
 // The host's role attestation is not independent proof of human identity.
 if(!source||a.grantId&&source.actor_id!==a.actorId||await sha256(source.content)!==source.content_sha256||![row.content.trim(),(row.title+'\n\n'+row.content).trim()].includes(source.content.trim()))throw new MemoryError('EVIDENCE_REQUIRED','Use a stored user statement matching the memory exactly. Weak, unrelated or another client’s sources cannot confirm it.');
 if(await q(env,'SELECT 1 FROM memory_evidence WHERE scope_id=? AND entry_id=? AND source_id=? LIMIT 1',S,id,x.sourceId).first())throw new MemoryError('NO_NEW_EVIDENCE');
 const sem=row.semantic_revision+1,state=row.state_revision+1,ts=now(),time=intervalSchema.parse(JSON.parse(row.time_json));
 const snapshot={type:row.type,title:row.title,subjectId:row.subject_id,attributeKey:row.attribute_key,qualifierKey:row.qualifier_key,cardinality:row.cardinality,status:resolving?'active':row.status,freshness:'verified',normativeForce:row.normative_force,corePolicy:row.core_policy,time,management:resolving?'resolve_dispute':'confirm_evidence',evidence:a.grantId?'client-attested-user-source':'stored-user-source'};
 const result:Receipt={mutationId,items:[{id,op:'refine',stateRevision:state,semanticRevision:sem,bodyRevision:row.body_revision,changed:true}]};
 try{await batchOrExplain(env,a,[scopeGuard(env,a),guard(env,"EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=? AND status=?)",S,id,x.expectedStateRevision,row.status),
  guard(env,'EXISTS(SELECT 1 FROM memory_sources WHERE scope_id=? AND id=? AND actor_id=? AND basis=? AND content_sha256=?) AND NOT EXISTS(SELECT 1 FROM memory_evidence WHERE scope_id=? AND entry_id=? AND source_id=?)',S,source.id,source.actor_id,source.basis,source.content_sha256,S,id,source.id),
  ...(resolving?[guard(env,"NOT EXISTS(SELECT 1 FROM memory_assertions WHERE scope_id=? AND entry_id=? AND disposition='valid_history')",S,id),...historyGuard(env,S,row.identity_key,time),q(env,"UPDATE memory_assertions SET disposition='disputed' WHERE scope_id=? AND entry_id=? AND disposition='current'",S,id)]:[updateAssertion(env,S,id,row.semantic_revision,'refined',time)]),
  revision(env,a,id,sem,row.body_revision,row.content,row.content_sha256,'refine',snapshot,x.reason,mutationId,ts),assertion(env,S,id,sem,resolving?'current':row.disposition,time),
  q(env,'INSERT INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at) SELECT scope_id,entry_id,?,source_id,recorded_at FROM memory_evidence WHERE scope_id=? AND entry_id=? AND semantic_revision=?',sem,S,id,row.semantic_revision),
  evidence(env,a,id,sem,[source.id],ts),
  q(env,"UPDATE memory_entries SET status=?,freshness='verified',semantic_revision=?,state_revision=?,updated_at=?,last_verified_at=MAX(COALESCE(last_verified_at,''),?) WHERE scope_id=? AND id=?",resolving?'active':row.status,sem,state,ts,source.observed_at??source.recorded_at,S,id),
  q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',S,mutationId,a.actorId,digest,JSON.stringify(result),ts)]);
 }catch(error){await requireScope(env,a);const replay=await receipt(env,a,plan,digest);if(replay)return replay;throw error;}
 return result;
}

// Exact-match candidate discovery: metadata only, no source body or other-client lookup.
export const memoryEvidenceCandidatesInput=z.object({limit:z.number().int().min(1).max(20).default(10)}).strict();
export async function memoryEvidenceCandidates(env:Env,a:MemoryAccess,id:string,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=memoryEvidenceCandidatesInput.parse(raw),S=a.scopeId;
 const row=await q(env,SELECT_ENTRY+' WHERE e.scope_id=? AND e.id=?',S,id).first<Row>();
 if(!row||row.status==='withdrawn')throw new MemoryError('MEMORY_NOT_FOUND');
 const hashes=[...new Set(await Promise.all([row.content.trim(),(row.title+'\n\n'+row.content).trim()].map(sha256)))];
 const candidates=(await q(env,`SELECT s.id,s.basis,s.recorded_at AS recordedAt,s.observed_at AS observedAt
 FROM memory_sources s WHERE s.scope_id=? AND s.content_sha256 IN (SELECT value FROM json_each(?))
 AND s.basis IN ('user-stated','user-corrected')${a.grantId?' AND s.actor_id=?':''}
 AND NOT EXISTS(SELECT 1 FROM memory_evidence v WHERE v.scope_id=s.scope_id AND v.entry_id=? AND v.source_id=s.id)
 ORDER BY s.recorded_at DESC,s.id LIMIT ?`,S,JSON.stringify(hashes),...(a.grantId?[a.actorId]:[]),id,x.limit).all<{id:string;basis:string;recordedAt:string;observedAt:string|null}>()).results;
 await requireScope(env,a);
 return {id,expectedStateRevision:row.state_revision,items:candidates};
}
