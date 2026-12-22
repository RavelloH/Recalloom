import {z} from 'zod';
import type {Env} from '../types.js';
import {embed} from '../indexing.js';
import {sha256} from '../version.js';
import {MemoryError,now,q,guard,requireScope,readScopeBatch,scopeGuard,sessionKey,type MemoryAccess} from './access.js';
import {commitMemoryMutation,invertsInterval,type Receipt} from './store.js';
import {memoryQueryProjection} from './indexing.js';
import {buildCuratorPrompt,parseCuratorReplyFull,curatorPlan,curatorScenePlan,CURATOR_PROMPT_VERSION,type CuratorCandidate,type CuratorSource,type CuratorScene,type ScenePlan,type MemoryRef,type SceneRef} from './curator.js';
import {loadScenes,namedSceneCandidates,scenesForMemories,insertScene,attachMembers,patchCheckpoint} from './scenes.js';
import type {ReceiptItem} from './store.js';
import {estimateTokens} from './recall.js';
import {intervalSchema} from './time.js';
import {evaluateOperation,type PolicyTarget} from './evidence-policy.js';

/* Provider-driven curation: append filtered interactions -> request candidates (server
 * builds the prompt) -> the Provider's auxiliary model replies -> commit. The candidate
 * set binds the reply to exact sources, entries and revisions. Commit is one D1 batch:
 * memory changes, deferred items, processed marks, session watermark and receipt. */

const ROLE_BASIS={user:['interaction','user-stated'],assistant:['interaction','assistant-reported'],observed:['observation','observed'],external:['interaction','external-reported']} as const;
const BASIS_ROLE:Record<string,CuratorSource['role']>={'user-stated':'user','user-corrected':'user',observed:'observed','assistant-reported':'assistant','external-reported':'external',inferred:'inferred'};
const RECALL_BLOCK=/<recalloom-memory>[\s\S]*?<\/recalloom-memory>/g;
const BATCH_TOKENS=8000,CANDIDATE_TOKENS=1200,MAX_CANDIDATES=12,CANDIDATE_TTL_MS=3600_000,DEFER_OFFERS=3,DEFER_MAX_AGE_MS=14*86400_000;

export const appendInput=z.object({
 sessionId:z.string().min(1).max(200),parentSessionId:z.string().min(1).max(200).optional(),
 messages:z.array(z.object({hostId:z.string().min(1).max(200),seq:z.number().int().min(1),role:z.enum(['user','assistant','observed','external']),
  // Bytes, not characters: CJK text is 3 bytes per character and D1 enforces 16 KiB.
  text:z.string().min(1).refine(t=>new TextEncoder().encode(t).length<=16384,'Message exceeds 16 KiB'),at:z.string().datetime(),timeZone:z.string().min(1).max(64)}).strict()).min(1).max(50)
}).strict();
const sourceId=async(session:string,hostId:string)=>'h:'+(await sha256(session+'\u0000'+hostId)).slice(0,40);

/** Idempotent by stable host message ID: the same message re-sent is a no-op, a different
 * text under the same ID is a conflict. Never keyed by content hash. */
export async function appendInteractions(env:Env,a:MemoryAccess,raw:unknown){
 const input=appendInput.parse(raw);await requireScope(env,a);
 const session=await sessionKey(a,input.sessionId),ts=now();
 const rows=await Promise.all(input.messages.map(async m=>{
  // Never store a recalled-memory block as new evidence.
  const text=m.text.replace(RECALL_BLOCK,'').trim();
  const [kind,basis]=ROLE_BASIS[m.role];
  return {id:await sourceId(session,m.hostId),seq:m.seq,kind,basis,text,hash:await sha256(text),at:new Date(m.at).toISOString(),tz:m.timeZone};
 }));
 const usable=rows.filter(r=>r.text.length>0);
 const existing=new Map((await q(env,'SELECT id,content_sha256,seq FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify(usable.map(r=>r.id)))
  .all<{id:string;content_sha256:string;seq:number|null}>()).results.map(r=>[r.id,r]));
 const conflicts=usable.filter(r=>existing.has(r.id)&&(existing.get(r.id)!.content_sha256!==r.hash||existing.get(r.id)!.seq!==r.seq)).map(r=>r.id);
 if(conflicts.length)throw new MemoryError('SOURCE_ID_CONFLICT');
 const fresh=usable.filter(r=>!existing.has(r.id));
 const maxSeq=Math.max(...input.messages.map(m=>m.seq));
 await env.DB.batch([scopeGuard(env,a),
  guard(env,"NOT EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.scope_id=? AND t.kind='source' AND t.id IN (SELECT value FROM json_each(?)))",a.scopeId,JSON.stringify(fresh.map(r=>r.id))),
  q(env,`INSERT INTO memory_sessions(scope_id,id,actor_id,parent_id,captured_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
   ON CONFLICT(scope_id,id) DO UPDATE SET captured_seq=MAX(captured_seq,excluded.captured_seq),updated_at=excluded.updated_at`,
   a.scopeId,session,a.actorId,input.parentSessionId?await sessionKey(a,input.parentSessionId):null,maxSeq,ts,ts),
  ...fresh.map(r=>q(env,`INSERT INTO memory_sources(scope_id,id,actor_id,source_kind,basis,content,content_sha256,observed_at,recorded_at,session_id,seq,time_zone)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,a.scopeId,r.id,a.actorId,r.kind,r.basis,r.text,r.hash,r.at,ts,session,r.seq,r.tz))
 ]).catch(async error=>{
  await requireScope(env,a);
  if(/memory_write_conflict|memory_write_guard/i.test(String(error)))throw new MemoryError('SOURCE_FORGOTTEN');
  if(/UNIQUE constraint failed: memory_sources/i.test(String(error)))throw new MemoryError('SOURCE_ID_CONFLICT');
  throw error;
 });
 return {sessionId:input.sessionId,accepted:fresh.length,duplicates:usable.length-fresh.length,skippedEmpty:rows.length-usable.length,capturedSeq:maxSeq};
}

type SourceRow={id:string;basis:string;content:string;observed_at:string;time_zone:string|null;seq:number|null;actor_id?:string};
type EntryRow={id:string;type:string;title:string;subject_id:string|null;attribute_key:string|null;cardinality:string;normative_force:string;freshness:string;state_revision:number;content:string;time_json:string};
const SELECT_CANDIDATE=`SELECT e.id,e.type,e.title,e.subject_id,e.attribute_key,e.cardinality,e.normative_force,e.freshness,e.state_revision,r.content,a.time_json
 FROM memory_entries e JOIN memory_revisions r ON r.scope_id=e.scope_id AND r.entry_id=e.id AND r.semantic_revision=e.semantic_revision
 JOIN memory_assertions a ON a.scope_id=e.scope_id AND a.entry_id=e.id AND a.semantic_revision=e.semantic_revision
 WHERE e.scope_id=? AND e.status='active'`;

const QUERY_CHARS=2000,USER_FLOOR=800,REPORT_EXCERPT=240;
/** Deterministic, role-marked candidate query for one embedding. The user's words keep a
 * floor so a long agent reply cannot crowd out a decision; reports contribute recent
 * excerpts (start and end of each, where results and conclusions usually are) so
 * repeated work finds the experience it already recorded. No summarizing model call. */
export function candidateQuery(sources:{basis:string;content:string}[]){
 const user=sources.filter(s=>['user-stated','observed','user-corrected'].includes(s.basis)).map(s=>s.content.trim()).join('\n');
 const excerpt=(t:string)=>t.length<=REPORT_EXCERPT*2?t:t.slice(0,REPORT_EXCERPT)+' … '+t.slice(-REPORT_EXCERPT);
 const reports=sources.filter(s=>s.basis==='assistant-reported').map(s=>excerpt(s.content.trim())).filter(Boolean);
 const reportChars=reports.reduce((n,r)=>n+r.length+1,0);
 const userPart=user.slice(-(reports.length?Math.max(USER_FLOOR,QUERY_CHARS-reportChars):QUERY_CHARS));
 let room=QUERY_CHARS-userPart.length;const kept:string[]=[];
 for(const r of [...reports].reverse()){if(room<=0)break;const piece=r.length<=room?r:r.slice(-room);kept.unshift(piece);room-=piece.length+1;}
 const reportPart=kept.join('\n');
 return {text:[userPart&&'User: '+userPart,reportPart&&'Agent report: '+reportPart].filter(Boolean).join('\n'),literal:[userPart,reportPart].filter(Boolean).join('\n')};
}

/** Next Curator batch for a session: unprocessed messages in order (whole messages only,
 * up to ~8k tokens), plus a few open deferred items to re-evaluate, plus a bounded set of
 * existing memories most related to the batch. Returns the exact prompt to send. */
export async function requestCandidates(env:Env,a:MemoryAccess,raw:unknown){
 const input=z.object({sessionId:z.string().min(1).max(200)}).strict().parse(raw);await requireScope(env,a);
 const session=await sessionKey(a,input.sessionId);
 const pending=(await q(env,`SELECT id,basis,content,observed_at,time_zone,seq FROM memory_sources WHERE scope_id=? AND session_id=? AND processed_at IS NULL ORDER BY seq LIMIT 200`,
  a.scopeId,session).all<SourceRow>()).results;
 if(!pending.length)return {candidateSetId:null,reason:'nothing to process'};
 const batch:SourceRow[]=[];let tokens=0;
 for(const s of pending){const t=estimateTokens(s.content);if(batch.length&&tokens+t>BATCH_TOKENS)break;batch.push(s);tokens+=t;}
 const deferred=(await q(env,"SELECT id,source_ids FROM memory_deferred WHERE scope_id=? AND session_id=? AND state='open' ORDER BY created_at LIMIT 3",a.scopeId,session).all<{id:string;source_ids:string}>()).results;
 const deferredSourceIds=[...new Set(deferred.flatMap(d=>JSON.parse(d.source_ids) as string[]))].filter(id=>!batch.some(s=>s.id===id));
 const reoffered=deferredSourceIds.length?(await q(env,'SELECT id,basis,content,observed_at,time_zone,seq FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))',
  a.scopeId,JSON.stringify(deferredSourceIds)).all<SourceRow>()).results:[];
 const sources=[...reoffered,...batch];
 // Candidates: one embedding of a balanced user/report text; literal fallback without an index.
 const {text:evidenceText,literal:literalText}=candidateQuery(sources);
 let rows:EntryRow[]=[];
 if(evidenceText&&env.MEMORY_VECTORIZE){
  try{
   const vector=(await embed(env,[memoryQueryProjection(evidenceText)]))[0]!;
   const hits=await env.MEMORY_VECTORIZE.query(vector,{topK:24,filter:{scope:a.scopeId},returnMetadata:'all'});
   const order=new Map<string,number>();
   // Ordinary memories need 0.6; constraints get a lower bar (0.5) so a decision that lifts a
   // rule (e.g. approval to start building) sees the rule it should invalidate.
   for(const m of hits.matches)if(typeof m.metadata?.entry==='string'&&m.score>=0.5&&!order.has(m.metadata.entry))order.set(m.metadata.entry,m.score);
   if(order.size)rows=(await q(env,SELECT_CANDIDATE+' AND e.id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify([...order.keys()])).all<EntryRow>()).results
    .filter(r=>order.get(r.id)!>=0.6||r.normative_force!=='none').sort((x,y)=>order.get(y.id)!-order.get(x.id)!);
  }catch{/* fall through to literal */}
 }
 if(!rows.length&&evidenceText){
  const terms=[...new Set((literalText.match(/[A-Za-z][\w.-]{2,}|[一-鿿]{2}/g)??[]))].slice(0,12);
  if(terms.length){
   const hit=terms.map(()=>'(instr(lower(x.title),lower(?))>0 OR instr(lower(x.content),lower(?))>0)').join(' + ');
   rows=(await q(env,`SELECT * FROM (SELECT x.*,(${hit}) AS hits FROM (${SELECT_CANDIDATE}) x) WHERE hits>0 ORDER BY hits DESC LIMIT 24`,...terms.flatMap(t=>[t,t]),a.scopeId).all<EntryRow>()).results;
  }
 }
 // Scenes are chosen below; resolve the ones named in this batch first so their rules
 // (constraints attached to the scene) are always candidates.
 const lowerBatch=sources.map(s=>s.content).join('\n').toLowerCase();
 const recentScenes=await loadScenes(env,a.scopeId,"AND s.status<>'archived' ORDER BY s.updated_at DESC LIMIT 40");
 const namedScenes=await namedSceneCandidates(env,a.scopeId,lowerBatch,recentScenes);
 const memberScenes=rows.length>=2?await scenesForMemories(env,a.scopeId,rows.filter(r=>r.freshness==='verified').map(r=>r.id)):[];
 if(namedScenes.length){
  const sceneRules=(await q(env,SELECT_CANDIDATE+` AND e.normative_force<>'none' AND e.id IN (SELECT entry_id FROM memory_scene_members WHERE scope_id=? AND scene_id IN (SELECT value FROM json_each(?)))`,
   a.scopeId,a.scopeId,JSON.stringify(namedScenes.map(s=>s.id))).all<EntryRow>()).results;
  rows=[...sceneRules,...rows.filter(r=>!sceneRules.some(x=>x.id===r.id))];
 }
 const candidates:CuratorCandidate[]=[];let used=0;
 for(const r of rows){
  const cost=estimateTokens(r.title+r.content)+20;
  if(candidates.length>=MAX_CANDIDATES||used+cost>CANDIDATE_TOKENS)break;
  used+=cost;
  candidates.push({handle:'c'+(candidates.length+1),id:r.id,stateRevision:r.state_revision,type:r.type,freshness:r.freshness,title:r.title,content:r.content,subjectId:r.subject_id,
   attributeKey:r.attribute_key,cardinality:r.cardinality,normativeForce:r.normative_force,validity:intervalSchema.parse(JSON.parse(r.time_json))});
 }
 // Existing keys per subject, so the model reuses them instead of inventing synonyms.
 const subjects=[...new Set(candidates.map(c=>c.subjectId).filter((s):s is string=>Boolean(s)))];
 const keyRows=subjects.length?(await q(env,`SELECT subject_id,attribute_key FROM memory_entries WHERE scope_id=? AND status='active' AND attribute_key IS NOT NULL
  AND subject_id IN (SELECT value FROM json_each(?)) GROUP BY subject_id,attribute_key LIMIT 100`,a.scopeId,JSON.stringify(subjects)).all<{subject_id:string;attribute_key:string}>()).results:[];
 const keys:Record<string,string[]>={};for(const k of keyRows)(keys[k.subject_id]??=[]).push(k.attribute_key);
 // Scenes offered to the model: the session's current scene, scenes named in this batch,
 // and the most recently active ones. Never inferred from the session alone.
 const current=await q(env,'SELECT current_scene_id FROM memory_sessions WHERE scope_id=? AND id=?',a.scopeId,session).first<{current_scene_id:string|null}>();
 const active=recentScenes;
 const currentScene=current?.current_scene_id?await loadScenes(env,a.scopeId,"AND s.status<>'archived' AND s.id=?",current.current_scene_id):[];
 const chosen=[...namedScenes,...currentScene,...memberScenes,...active.filter(s=>s.status==='active').slice(0,3)]
  .filter((s,i,list)=>list.findIndex(x=>x.id===s.id)===i).slice(0,6);
 const sceneHandles:CuratorScene[]=chosen.map((s,i)=>({handle:'s'+(i+1),id:s.id,name:s.name,aliases:s.aliases,kind:s.kind,goalStatus:s.goalStatus,stateRevision:s.stateRevision,checkpointRevision:s.checkpoint?.stateRevision??null,
  checkpoint:s.checkpoint?{approval:s.checkpoint.approval?.text??null,verified:s.checkpoint.verified.map(v=>v.text),next:s.checkpoint.next.map(n=>n.text+(n.status==='proposed'?' (proposed)':''))}:null}));
 const curatorSources:CuratorSource[]=sources.map((s,i)=>({id:'m'+(i+1),role:BASIS_ROLE[s.basis]??'assistant',text:s.content,at:s.observed_at,timeZone:s.time_zone??'UTC'}));
 const handleOf=Object.fromEntries(sources.map((s,i)=>['m'+(i+1),s.id]));
 const prompt=buildCuratorPrompt(candidates,curatorSources,keys,sceneHandles);
 const id=crypto.randomUUID(),ts=now();
 await env.DB.batch([scopeGuard(env,a),q(env,`INSERT INTO memory_candidate_sets(scope_id,id,actor_id,grant_id,session_id,source_ids,handles,prompt_version,created_at,expires_at)
  VALUES(?,?,?,?,?,?,?,?,?,?)`,a.scopeId,id,a.actorId,a.grantId??null,session,JSON.stringify({batch:batch.map(s=>s.id),deferred:deferred.map(d=>d.id),messages:handleOf}),
  JSON.stringify({...Object.fromEntries(candidates.map(c=>[c.handle,{id:c.id,stateRevision:c.stateRevision}])),
   scenes:Object.fromEntries(sceneHandles.map(s=>[s.handle,{id:s.id,name:s.name,aliases:s.aliases,kind:s.kind,stateRevision:s.stateRevision,checkpointRevision:s.checkpointRevision}]))}),CURATOR_PROMPT_VERSION,ts,new Date(Date.now()+CANDIDATE_TTL_MS).toISOString())]);
 return {candidateSetId:id,promptVersion:CURATOR_PROMPT_VERSION,prompt:prompt.messages,messages:batch.length,reoffered:reoffered.length,candidates:candidates.length,scenes:sceneHandles.length,
  expiresAt:new Date(Date.now()+CANDIDATE_TTL_MS).toISOString()};
}

const commitInput=z.object({candidateSetId:z.string().uuid(),reply:z.string().max(60000)}).strict();
/** Apply a Curator reply. Idempotent per candidate set. Stale candidates (an entry changed
 * since the prompt was built) -> 409 STALE_CANDIDATES: request new candidates, never replay. */
export async function commitCandidates(env:Env,a:MemoryAccess,raw:unknown){
 const input=commitInput.parse(raw);await requireScope(env,a);
 const set=await q(env,'SELECT * FROM memory_candidate_sets WHERE scope_id=? AND id=?',a.scopeId,input.candidateSetId)
  .first<{actor_id:string;grant_id:string|null;session_id:string;source_ids:string;handles:string;prompt_version:string;expires_at:string;committed_mutation:string|null}>();
 // Another client's set is indistinguishable from a missing one.
 if(!set||set.grant_id!==(a.grantId??null))throw new MemoryError('CANDIDATES_NOT_FOUND');
 const mutationId='cs:'+input.candidateSetId;
 if(set.committed_mutation){
  const saved=await readReceipt(env,a,mutationId).catch(e=>{if(e instanceof MemoryError&&e.code==='MUTATION_NOT_FOUND')return null;throw e;});
  if(saved){const {committedAt:_,...rest}=saved;return {...rest,replayed:true};}
 }
 if(set.expires_at<now())throw new MemoryError('STALE_CANDIDATES');
 // A reply written under another protocol version is never read under this one's
 // rules: the client rebuilds the batch (once) with the current prompt.
 if(set.prompt_version!==CURATOR_PROMPT_VERSION)throw new MemoryError('STALE_CANDIDATES');
 const meta=JSON.parse(set.source_ids) as {batch:string[];deferred:string[];messages:Record<string,string>};
 const {scenes:sceneMeta={},...handles}=JSON.parse(set.handles) as Record<string,{id:string;stateRevision:number}>&{scenes?:Record<string,{id:string;name:string;aliases?:string[];kind:'persistent'|'goal';stateRevision?:number;checkpointRevision:number|null}>};
 const offered:CuratorScene[]=Object.entries(sceneMeta).map(([handle,s])=>({handle,...s,goalStatus:null,checkpoint:null}));
 let parsed:ReturnType<typeof parseCuratorReplyFull>;
 try{parsed=parseCuratorReplyFull(input.reply);}catch{throw new MemoryError('CURATOR_OUTPUT_INVALID');}
 // Resolve only explicit names from the reply using the name/alias index, not a recent-scene scan.
 const names=[...new Set([...parsed.scenes,...parsed.checkpoints].flatMap(x=>{
  if(!x||typeof x!=='object'||!('scene' in x)||typeof x.scene!=='string')return [];
  const name=x.scene==='new'&&'name' in x&&typeof x.name==='string'?x.name:x.scene.startsWith('new:')?x.scene.slice(4):x.scene;
  return name.trim().length<=120?[name.trim().replace(/[A-Z]/g,c=>c.toLowerCase())]:[];
 }))];
 if(names.length>128)throw new MemoryError('CURATOR_OUTPUT_INVALID');
 const live=names.length?await loadScenes(env,a.scopeId,"AND s.status<>'archived' AND s.id IN (SELECT t.scene_id FROM json_each(?) k CROSS JOIN memory_scene_terms t ON t.scope_id=? AND t.term=k.value GROUP BY t.scene_id LIMIT 257) LIMIT 257",JSON.stringify(names),a.scopeId):[];
 if(live.length>256)throw new MemoryError('CURATOR_OUTPUT_INVALID');
 const sceneHandles:CuratorScene[]=[...offered,...live.filter(s=>!offered.some(o=>o.id===s.id)).map((s,i)=>({handle:'~'+i,id:s.id,name:s.name,aliases:s.aliases,kind:s.kind,
  goalStatus:s.goalStatus,stateRevision:s.stateRevision,checkpointRevision:s.checkpoint?.stateRevision??null,checkpoint:null}))];
 const realSourceIds=Object.values(meta.messages),entryIds=Object.values(handles).map(h=>h.id);
 // One round trip: cited sources, and the real state of every offered memory. The model's
 // view of a candidate is never trusted to decide what evidence may change it.
 const [sourceResult,entryResult,evidenceResult]=await env.DB.batch([
  q(env,'SELECT id,basis,content,observed_at,time_zone,seq,actor_id FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))',a.scopeId,JSON.stringify(realSourceIds)),
  q(env,`SELECT e.id,e.type,e.freshness,e.title,e.normative_force,a.time_json FROM memory_entries e
   JOIN memory_assertions a ON a.scope_id=e.scope_id AND a.entry_id=e.id AND a.semantic_revision=e.semantic_revision
   WHERE e.scope_id=? AND e.id IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(entryIds)),
  q(env,`SELECT v.entry_id,v.source_id,s.basis,s.actor_id,
   (SELECT r.actor_id FROM memory_revisions r WHERE r.scope_id=v.scope_id AND r.entry_id=v.entry_id AND r.semantic_revision=1) AS creator FROM memory_evidence v JOIN memory_sources s ON s.scope_id=v.scope_id AND s.id=v.source_id
   WHERE v.scope_id=? AND v.entry_id IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(entryIds))]);
 const sourceRows=sourceResult!.results as SourceRow[];
 const entryMeta=new Map((entryResult!.results as {id:string;type:string;freshness:string;title:string;normative_force:PolicyTarget['normativeForce'];time_json:string}[]).map(r=>[r.id,r]));
 const evidenceRows=evidenceResult!.results as {entry_id:string;source_id:string;basis:string;actor_id:string;creator:string|null}[];
 const byReal=new Map(sourceRows.map(s=>[s.id,s]));
 const sources:CuratorSource[]=Object.entries(meta.messages).filter(([,real])=>byReal.has(real))
  .map(([handle,real])=>{const s=byReal.get(real)!;return {id:handle,role:BASIS_ROLE[s.basis]??'assistant',text:s.content,at:s.observed_at,timeZone:s.time_zone??'UTC'};});
 const candidates:CuratorCandidate[]=Object.entries(handles).map(([handle,h])=>({handle,id:h.id,stateRevision:h.stateRevision,type:entryMeta.get(h.id)?.type??'',
  freshness:entryMeta.get(h.id)?.freshness??'verified',title:'',content:'',subjectId:null,attributeKey:null,
  cardinality:'none',normativeForce:'none',validity:{start:{kind:'unknown'},end:{kind:'unknown'},precision:'unknown'}}));
 const emptyCommit=async(bind:(ts:string,items?:ReceiptItem[])=>D1PreparedStatement[])=>{
  const ts=now(),receipt:Receipt={mutationId,items:[]};
  await env.DB.batch([scopeGuard(env,a),...bind(ts),q(env,'INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)',
   a.scopeId,mutationId,a.actorId,await sha256(input.reply),JSON.stringify(receipt),ts)]).catch(async e=>{
   await requireScope(env,a);
   // A concurrent identical commit won: return its receipt.
   const saved=await q(env,'SELECT receipt_json FROM memory_mutations WHERE scope_id=? AND mutation_id=?',a.scopeId,mutationId).first<{receipt_json:string}>();
   if(saved)return;
   if(/memory_write_conflict|memory_write_guard/i.test(String(e)))throw new MemoryError('STALE_CANDIDATES');
   throw e;
  });
  return {...receipt,deferred:deferred.length,applied:0};
 };
 const plan=curatorPlan(parsed.ops,candidates,sources);
 const scenePlan=curatorScenePlan(parsed.scenes,parsed.checkpoints,sceneHandles,candidates,sources,plan.indexMap);
 const real=(ids:string[])=>ids.map(id=>meta.messages[id]!).filter(Boolean);
 for(const op of plan.operations)op.sourceIds=real(op.sourceIds);
 // The domain policy on real rows: anything the store would reject is deferred here,
 // per operation, so one disallowed proposal never fails the whole batch.
 const allowed=enforcePolicy(plan.operations,byReal,entryMeta,evidenceRows);
 // A create that would collide with an existing current value cannot be applied blindly.
 const pre=await deferIdentityCollisions(env,a,allowed.keep);
 const operations=pre.keep,deferred=[...plan.deferred,...scenePlan.deferred].map(d=>({sourceIds:real(d.sourceIds),reason:d.reason})).concat(allowed.deferred,pre.deferred);
 // Plan indexes shift when identity collisions are deferred; keep "#k" refs pointing at survivors.
 const survivors=new Map(plan.operations.map((o,i)=>[i,operations.indexOf(o)]));
 const handled=new Set(operations.flatMap(o=>o.sourceIds));
 const sceneIds=new Map<string,string>();
 const scenesFor=(ts:string,items:ReceiptItem[])=>sceneStatements(env,a,set.session_id,scenePlan,survivors,items,sceneIds,real,ts,sceneHandles);
 const extra=(ts:string,items:ReceiptItem[]=[])=>[...bookkeeping(env,a,set.session_id,input.candidateSetId,mutationId,meta,deferred,handled,ts),...scenesFor(ts,items)];
 try{
  if(operations.length){
   try{
    const receipt=await commitMemoryMutation(env,a,{mutationId,operations},extra);
    return {...receipt,deferred:deferred.length,applied:operations.length};
   }catch(error){
    // An alias resolved at commit time can still collide. Defer every new single-valued
    // value and retry once, so the rest of the batch is not lost.
    if(!(error instanceof MemoryError&&error.code==='IDENTITY_CONFLICT'))throw error;
    const singles=operations.filter(o=>o.op==='create'&&o.cardinality==='single'&&!o.historical);
    const rest=operations.filter(o=>!singles.includes(o));
    deferred.push(...singles.map(o=>({sourceIds:o.sourceIds,reason:'conflicts with an existing current value'})));
    for(const [k,v] of survivors)survivors.set(k,v<0?-1:rest.indexOf(operations[v]!));
    const retryExtra=(ts:string,items:ReceiptItem[]=[])=>[...bookkeeping(env,a,set.session_id,input.candidateSetId,mutationId,meta,deferred,new Set(rest.flatMap(o=>o.sourceIds)),ts),...scenesFor(ts,items)];
    if(rest.length){
     const receipt=await commitMemoryMutation(env,a,{mutationId,operations:rest},retryExtra);
     return {...receipt,deferred:deferred.length,applied:rest.length};
    }
    return await emptyCommit(retryExtra);
   }
  }
  return await emptyCommit(extra);
 }catch(error){
  if(error instanceof MemoryError&&error.code==='STALE_REVISION')throw new MemoryError('STALE_CANDIDATES');
  // A scene renamed, created or deleted concurrently: rebuild candidates, never a raw 5xx.
  if(/UNIQUE constraint failed: memory_scenes|FOREIGN KEY constraint failed/i.test(String(error instanceof Error?error.message:error)))throw new MemoryError('STALE_CANDIDATES');
  throw error;
 }
}

function enforcePolicy(operations:ReturnType<typeof curatorPlan>['operations'],sources:Map<string,SourceRow>,entries:Map<string,{type:string;freshness:string;title:string;normative_force:PolicyTarget['normativeForce'];time_json:string}>,
 evidence:{entry_id:string;source_id:string;basis:string;actor_id:string;creator:string|null}[]){
 const keep:typeof operations=[],deferred:{sourceIds:string[];reason:string}[]=[];
 for(const op of operations){
  const cited=op.sourceIds.map(id=>{const s=sources.get(id);return s&&{id:s.id,basis:s.basis,actorId:s.actor_id??''};});
  let target:PolicyTarget|undefined;
  if('targetId'in op){
   const meta=entries.get(op.targetId);
   // A vanished target is the store's concern (not found / stale), never a policy pass.
   if(!meta){keep.push(op);continue;}
   const end=op.op==='supersede'?(op.time?.start.kind==='known'?op.time.start.at:undefined):op.op==='invalidate'?op.validUntil:undefined;
   if(invertsInterval(intervalSchema.parse(JSON.parse(meta.time_json)),end)){deferred.push({sourceIds:op.sourceIds,reason:'new validity does not start after the current value'});continue;}
   const prior=evidence.filter(e=>e.entry_id===op.targetId);
   target={type:meta.type,freshness:meta.freshness,title:meta.title,normativeForce:meta.normative_force,evidence:new Set(prior.map(e=>e.source_id)),
    creator:prior[0]?.creator??null};
  }
  const decision=evaluateOperation(op,cited,target);
  if(decision.ok)keep.push(op);else deferred.push({sourceIds:op.sourceIds,reason:decision.reason});
 }
 return {keep,deferred};
}

const identityOf=(o:ReturnType<typeof curatorPlan>['operations'][number])=>o.op==='create'?[o.subjectId,o.attributeKey,o.qualifierKey??''].join('\u001f'):'';

async function deferIdentityCollisions(env:Env,a:MemoryAccess,operations:ReturnType<typeof curatorPlan>['operations']){
 const keep:typeof operations=[],deferred:{sourceIds:string[];reason:string}[]=[];
 const creates=operations.filter(o=>o.op==='create'&&o.cardinality==='single'&&o.subjectId&&o.attributeKey&&!o.historical);
 // Unit separator, not NUL: SQLite text comparison stops at an embedded NUL.
 const existing=creates.length?new Set((await q(env,`SELECT subject_id||char(31)||attribute_key||char(31)||ifnull(qualifier_key,'') AS k FROM memory_entries WHERE scope_id=? AND status='active' AND identity_key IS NOT NULL
  AND subject_id||char(31)||attribute_key||char(31)||ifnull(qualifier_key,'') IN (SELECT value FROM json_each(?))`,a.scopeId,JSON.stringify(creates.map(identityOf)))
  .all<{k:string}>()).results.map(r=>r.k)):new Set<string>();
 for(const o of operations){
  if(o.op==='create'&&o.cardinality==='single'&&!o.historical&&existing.has(identityOf(o)))
   deferred.push({sourceIds:o.sourceIds,reason:'new value for an existing current attribute was not shown as a candidate'});
  else keep.push(o);
 }
 return {keep,deferred};
}

/** Statements committed together with the memory changes: deferred items, offered-deferred
 * lifecycle, processed marks, session watermark (contiguous) and the candidate set. */
function bookkeeping(env:Env,a:MemoryAccess,session:string,setId:string,mutationId:string,meta:{batch:string[];deferred:string[]},
 deferred:{sourceIds:string[];reason:string}[],handled:Set<string>,ts:string):D1PreparedStatement[]{
 const S=a.scopeId,expired=new Date(Date.now()-DEFER_MAX_AGE_MS).toISOString();
 return [
  guard(env,"EXISTS(SELECT 1 FROM memory_candidate_sets WHERE scope_id=? AND id=? AND committed_mutation IS NULL)",S,setId),
  // Two candidate sets for the same messages: only the first commit may apply them.
  guard(env,"NOT EXISTS(SELECT 1 FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?)) AND processed_at IS NOT NULL)",S,JSON.stringify(meta.batch)),
  // Re-offered deferred items: resolved when the model acted on their evidence,
  // otherwise counted; dropped (kept as evidence, no longer offered) at the limit.
  q(env,`UPDATE memory_deferred SET offered=offered+1,updated_at=?,state=CASE
    WHEN EXISTS(SELECT 1 FROM json_each(memory_deferred.source_ids) v WHERE v.value IN (SELECT value FROM json_each(?))) THEN 'resolved'
    WHEN offered+1>=? OR created_at<? THEN 'dropped' ELSE 'open' END
   WHERE scope_id=? AND id IN (SELECT value FROM json_each(?)) AND state='open'`,ts,JSON.stringify([...handled]),DEFER_OFFERS,expired,S,JSON.stringify(meta.deferred)),
  // Evidence still tracked by a re-offered item keeps that item's age and offer count.
  ...deferred.filter(d=>d.sourceIds.length).map((d,i)=>q(env,`INSERT INTO memory_deferred(scope_id,id,session_id,source_ids,reason,state,created_at,updated_at)
   SELECT ?,?,?,json_group_array(n.value),?,'open',?,? FROM json_each(?) n WHERE n.value NOT IN
    (SELECT v.value FROM memory_deferred o,json_each(o.source_ids) v WHERE o.scope_id=? AND o.id IN (SELECT value FROM json_each(?)) AND o.state<>'resolved')
   HAVING count(*)>0`,S,setId+':'+i,session,d.reason.slice(0,500),ts,ts,JSON.stringify(d.sourceIds),S,JSON.stringify(meta.deferred))),
  q(env,"UPDATE memory_sources SET processed_at=? WHERE scope_id=? AND id IN (SELECT value FROM json_each(?)) AND processed_at IS NULL",ts,S,JSON.stringify(meta.batch)),
  q(env,`UPDATE memory_sessions SET processed_seq=COALESCE((SELECT MIN(seq)-1 FROM memory_sources WHERE scope_id=? AND session_id=? AND processed_at IS NULL),captured_seq),
   updated_at=? WHERE scope_id=? AND id=?`,S,session,ts,S,session),
  q(env,'UPDATE memory_candidate_sets SET committed_mutation=? WHERE scope_id=? AND id=?',mutationId,S,setId)
 ];
}

export async function readReceipt(env:Env,a:MemoryAccess,mutationId:string){
 const [result]=await readScopeBatch(env,a,[q(env,'SELECT actor_id,receipt_json,committed_at FROM memory_mutations WHERE scope_id=? AND mutation_id=?',a.scopeId,mutationId)]);
 const row=result!.results[0] as {actor_id:string;receipt_json:string;committed_at:string}|undefined;
 if(!row||row.actor_id!==a.actorId)throw new MemoryError('MUTATION_NOT_FOUND');
 return {...JSON.parse(row.receipt_json) as Receipt,committedAt:row.committed_at};
}

/** Retention: processed interaction text that no memory cites is removed after `days`.
 * Unprocessed messages and cited evidence are kept. Runs from Cron. */
export async function pruneProcessedInteractions(env:Env,days=30){
 const cutoff=new Date(Date.now()-days*86400_000).toISOString();
 const r=await q(env,`DELETE FROM memory_sources WHERE rowid IN (SELECT s.rowid FROM memory_sources s WHERE s.session_id IS NOT NULL AND s.processed_at IS NOT NULL AND s.processed_at<?
  AND NOT EXISTS(SELECT 1 FROM memory_evidence v WHERE v.scope_id=s.scope_id AND v.source_id=s.id)
  AND NOT EXISTS(SELECT 1 FROM memory_deferred d,json_each(d.source_ids) j WHERE d.scope_id=s.scope_id AND d.state='open' AND j.value=s.id)
  AND NOT EXISTS(SELECT 1 FROM memory_checkpoints c,json_each(c.source_ids) j WHERE c.scope_id=s.scope_id AND j.value=s.id) LIMIT 500)`,cutoff).run();
 await q(env,"DELETE FROM memory_candidate_sets WHERE expires_at<?",new Date(Date.now()-86400_000).toISOString()).run();
 return {pruned:r.meta.changes??0};
}

/** Scene creation, membership and checkpoint patches for one commit. New memories are
 * referenced by plan position and resolved through the receipt items of the same batch. */
function sceneStatements(env:Env,a:MemoryAccess,session:string,plan:ScenePlan,survivors:Map<number,number>,items:ReceiptItem[],ids:Map<string,string>,
 real:(ids:string[])=>string[],ts:string,sceneHandles:CuratorScene[]):D1PreparedStatement[]{
 const S=a.scopeId,out:D1PreparedStatement[]=[];
 const existingIds=[...new Set([...plan.attach,...plan.checkpoints].flatMap(x=>'existing' in x.scene?[x.scene.existing]:[]))];
 for(const id of existingIds){const scene=sceneHandles.find(s=>s.id===id);if(!scene||scene.stateRevision===undefined)throw new MemoryError('STALE_CANDIDATES');out.push(guard(env,"EXISTS(SELECT 1 FROM memory_scenes WHERE scope_id=? AND id=? AND state_revision=? AND status<>'archived')",S,id,scene.stateRevision));}
 for(const c of plan.creates){
  const key=c.name.toLowerCase();
  if(!ids.has(key)){ids.set(key,crypto.randomUUID());}
  out.push(guard(env,'NOT EXISTS(SELECT 1 FROM memory_scene_terms WHERE scope_id=? AND term=lower(trim(?)))',S,c.name),insertScene(env,S,ids.get(key)!,c.kind,c.name,ts));
 }
 const sceneId=(ref:SceneRef)=>'existing' in ref?ref.existing:ids.get(ref.create.toLowerCase())!;
 const entryOf=(ref:MemoryRef)=>{
  if('entry' in ref)return ref.entry;
  const at=survivors.get(ref.op);return at===undefined||at<0?undefined:items[at]?.id;
 };
 const touched=new Set<string>(plan.creates.map(c=>ids.get(c.name.toLowerCase())!));
 for(const x of plan.attach){
  const entries=x.memories.map(entryOf).filter((e):e is string=>Boolean(e));
  if(entries.length){out.push(attachMembers(env,S,sceneId(x.scene),entries,ts));touched.add(sceneId(x.scene));}
 }
 for(const c of plan.checkpoints){
  const id=sceneId(c.scene),constraints=c.constraintRefs.map(entryOf).filter((e):e is string=>Boolean(e));
  const mapItem=<T extends {sourceIds:string[]}>(x:T)=>({...x,sourceIds:real(x.sourceIds)});
  out.push(...patchCheckpoint(env,S,id,'create' in c.scene?null:c.expectedRevision,{
   ...(c.approval!==undefined?{approval:c.approval?mapItem(c.approval):null}:{}),...(c.verified?{verified:c.verified.map(mapItem)}:{}),
   ...(c.next?{next:c.next.map(mapItem)}:{}),constraintRefs:constraints,sourceIds:real(c.sourceIds)},ts));
  if(constraints.length)out.push(attachMembers(env,S,id,constraints,ts));
  touched.add(id);
 }
 for(const id of new Set([...existingIds,...plan.attach.map(x=>sceneId(x.scene)),...plan.checkpoints.map(x=>sceneId(x.scene))]))out.push(q(env,'UPDATE memory_scenes SET state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id=?',ts,S,id));
 // A single explicitly handled scene can become the session target (including
 // a newly created empty scene). Multiple targets are ambiguous, not last-wins.
 if(touched.size)out.push(q(env,'UPDATE memory_sessions SET current_scene_id=? WHERE scope_id=? AND id=?',touched.size===1?[...touched][0]:null,S,session));
 return out;
}
