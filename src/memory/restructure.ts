import {z} from 'zod';
import type {Env} from '../types.js';
import {sha256} from '../version.js';
import {memoryTypes} from './model.js';
import {unknownInterval} from './time.js';
import {MemoryError,now,q,guard,requireScope,readScopeBatch,scopeGuard,batchOrExplain,requireMemoryManagement,type MemoryAccess} from './access.js';
import {containsCredential} from './evidence-policy.js';
import {enqueueMemoryIndex} from './indexing.js';

const original=z.object({id:z.string().uuid(),expectedStateRevision:z.number().int().positive()}).strict();
const output=z.object({type:z.enum(memoryTypes),title:z.string().trim().min(1).max(200),
 content:z.string().trim().min(1).refine(x=>!x.includes('\u0000')&&new TextEncoder().encode(x).length<=16384)}).strict();
/** The originals remain archived, not deleted; derived text is always explicitly unverified. */
export const memoryRestructureInput=z.object({
 requestId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
 mode:z.enum(['merge','split']),originals:z.array(original).min(1).max(5),outputs:z.array(output).min(1).max(5),
 reason:z.string().trim().min(1).max(500),dryRun:z.boolean().default(true),previewToken:z.string().regex(/^[0-9a-f]{64}$/).optional()
}).strict();
type OriginalRow={id:string;state_revision:number;semantic_revision:number;status:string;cardinality:string;identity_key:string|null;normative_force:string;core_policy:string;freshness:string;type:string;time_json:string;title:string};
type Link={entry_id:string;scene_id:string};
type Evidence={entry_id:string;source_id:string};
export async function restructureMemory(env:Env,a:MemoryAccess,raw:unknown){
 requireMemoryManagement(a);await requireScope(env,a);
 const x=memoryRestructureInput.parse(raw);
 const ids=x.originals.map(o=>o.id);
 if(new Set(ids).size!==ids.length||x.mode==='merge'&&(ids.length<2||x.outputs.length!==1)||x.mode==='split'&&(ids.length!==1||x.outputs.length<2))throw new MemoryError('INVALID_ARGUMENT','Merge needs 2–5 originals and one output; split needs one original and 2–5 outputs.');
 if(containsCredential(x.reason+'\n'+x.outputs.map(o=>o.title+'\n'+o.content).join('\n'))||new TextEncoder().encode(x.outputs.map(o=>o.content).join('\n')).length>24000)throw new MemoryError('INVALID_AGENT_MEMORY');
 const mutationId='restructure:'+await sha256(JSON.stringify([a.grantId??'owner',a.actorId,x.requestId]));
 const digest=await sha256(JSON.stringify([x.mode,x.originals,x.outputs,x.reason]));
 const lookup=async()=>{
  const [result]=await readScopeBatch(env,a,[q(env,'SELECT actor_id,payload_hash,receipt_json FROM memory_mutations WHERE scope_id=? AND mutation_id=?',a.scopeId,mutationId)]);
  const saved=result!.results[0] as {actor_id:string;payload_hash:string;receipt_json:string}|undefined;
  if(!saved)return null;
  if(saved.actor_id!==a.actorId||saved.payload_hash!==digest)throw new MemoryError('IDEMPOTENCY_CONFLICT');
  return JSON.parse(saved.receipt_json);
 };
 const saved=await lookup();if(saved)return saved;
 const S=a.scopeId,jsonIds=JSON.stringify(ids);
 const rows=(await q(env,"SELECT e.id,e.state_revision,e.semantic_revision,e.status,e.cardinality,e.identity_key,e.normative_force,e.core_policy,e.freshness,e.type,e.title,s.time_json FROM memory_entries e JOIN memory_assertions s ON s.scope_id=e.scope_id AND s.entry_id=e.id AND s.semantic_revision=e.semantic_revision WHERE e.scope_id=? AND e.id IN (SELECT value FROM json_each(?)) ORDER BY e.id",S,jsonIds).all<OriginalRow>()).results;
 if(rows.length!==ids.length)throw new MemoryError('MEMORY_NOT_FOUND');
 for(const row of rows){
  if(row.state_revision!==x.originals.find(o=>o.id===row.id)!.expectedStateRevision)throw new MemoryError('STALE_REVISION');
  if(row.status!=='active'||row.cardinality==='single'||row.identity_key!==null||row.normative_force!=='none'||row.core_policy==='pinned'||row.type==='constraint')throw new MemoryError('RESTRUCTURE_REQUIRES_EVIDENCE','Only active non-single, non-normative, non-pinned, non-constraint entries can be reorganized.');
 }
 if(x.outputs.some(o=>o.type==='constraint'))throw new MemoryError('RESTRUCTURE_REQUIRES_EVIDENCE','Use the evidence-based path for constraints.');
 const links=(await q(env,"SELECT m.entry_id,m.scene_id FROM memory_scene_members m JOIN memory_scenes s ON s.scope_id=m.scope_id AND s.id=m.scene_id WHERE m.scope_id=? AND m.entry_id IN (SELECT value FROM json_each(?)) AND s.status<>'archived' ORDER BY m.entry_id,m.scene_id",S,jsonIds).all<Link>()).results;
 const scenes=[...new Set(links.map(l=>l.scene_id))].sort();
 if(scenes.length>30)throw new MemoryError('INVALID_ARGUMENT','Too many affected scenes; reorganize manually.');
 // A checkpoint constraint reference is semantically stronger than a membership.
 // Never silently replace it, even if the source is currently non-normative.
 const cp=(await q(env,"SELECT scene_id FROM memory_checkpoints WHERE scope_id=? AND EXISTS(SELECT 1 FROM json_each(constraint_refs) WHERE value IN (SELECT value FROM json_each(?))) LIMIT 1",S,jsonIds).first());
 if(cp)throw new MemoryError('RESTRUCTURE_REQUIRES_EVIDENCE','Remove checkpoint constraint references explicitly first.');
 const evidence=(await q(env,"SELECT DISTINCT v.entry_id,v.source_id FROM memory_evidence v JOIN memory_entries e ON e.scope_id=v.scope_id AND e.id=v.entry_id AND e.semantic_revision=v.semantic_revision WHERE v.scope_id=? AND v.entry_id IN (SELECT value FROM json_each(?)) ORDER BY v.entry_id,v.source_id LIMIT 501",S,jsonIds).all<Evidence>()).results;
 if(evidence.length>500)throw new MemoryError('INVALID_ARGUMENT','Too many current evidence references.');
 const refs=[...new Set(evidence.map(v=>v.source_id))].sort();
 const previewToken=await sha256(JSON.stringify([S,a.scopeEpoch,a.grantId??null,a.actorId,digest,rows,links,evidence]));
 const preview={mode:x.mode,originals:rows.map(r=>({id:r.id,title:r.title,stateRevision:r.state_revision,freshness:r.freshness})),outputCount:x.outputs.length,sourceReferences:refs.length,sceneIds:scenes,previewToken,
  warnings:['Originals will be archived, retaining all history and evidence.','New text is unverified; original validity intervals remain on the originals.','Current source evidence is shared with all derived outputs as provenance, not confirmation.','Existing checkpoint references and original memberships are not moved.','Forgetting an original does not erase shared evidence or derived text; review and forget related entries separately.']};
 if(x.dryRun)return {dryRun:true,...preview};
 if(!x.previewToken)throw new MemoryError('PREVIEW_REQUIRED');
 if(x.previewToken!==previewToken)throw new MemoryError('PREVIEW_CHANGED');
 const ts=now(),time=unknownInterval(),statements=[scopeGuard(env,a)];
 for(const row of rows)statements.push(guard(env,"EXISTS(SELECT 1 FROM memory_entries WHERE scope_id=? AND id=? AND state_revision=? AND status='active')",S,row.id,row.state_revision));
 // Compare membership pairs at commit; scene archival changes the effective membership set.
 statements.push(guard(env,"(SELECT count(*) FROM memory_scene_members m JOIN memory_scenes s ON s.scope_id=m.scope_id AND s.id=m.scene_id WHERE m.scope_id=? AND m.entry_id IN (SELECT value FROM json_each(?)) AND s.status<>'archived')=? AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM memory_scene_members m JOIN memory_scenes s ON s.scope_id=m.scope_id AND s.id=m.scene_id WHERE m.scope_id=? AND m.entry_id=json_extract(j.value,'$.entry_id') AND m.scene_id=json_extract(j.value,'$.scene_id') AND s.status<>'archived'))",S,jsonIds,links.length,JSON.stringify(links),S),
 guard(env,"NOT EXISTS(SELECT 1 FROM memory_checkpoints WHERE scope_id=? AND EXISTS(SELECT 1 FROM json_each(constraint_refs) WHERE value IN (SELECT value FROM json_each(?))))",S,jsonIds),
 guard(env,"(SELECT count(*) FROM memory_sources WHERE scope_id=? AND id IN (SELECT value FROM json_each(?)))=?",S,JSON.stringify(refs),refs.length),
 guard(env,"(SELECT count(*) FROM memory_evidence v JOIN memory_entries e ON e.scope_id=v.scope_id AND e.id=v.entry_id AND e.semantic_revision=v.semantic_revision WHERE v.scope_id=? AND v.entry_id IN (SELECT value FROM json_each(?)))=? AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM memory_evidence v JOIN memory_entries e ON e.scope_id=v.scope_id AND e.id=v.entry_id AND e.semantic_revision=v.semantic_revision WHERE v.scope_id=? AND v.entry_id=json_extract(j.value,'$.entry_id') AND v.source_id=json_extract(j.value,'$.source_id')))",S,jsonIds,evidence.length,JSON.stringify(evidence),S));
 const created:string[]=[];
 for(const o of x.outputs){
  const id=crypto.randomUUID(),sourceId='derived:'+id,hash=await sha256(o.content);
  created.push(id);
  const snapshot={type:o.type,title:o.title,subjectId:null,attributeKey:null,qualifierKey:null,cardinality:'none',normativeForce:'none',corePolicy:'none',status:'active',time,freshness:'unverified',evidence:'derived',writeMode:a.grantId?'agent':'owner',management:x.mode,derivedFrom:rows.map(r=>({id:r.id,semanticRevision:r.semantic_revision}))};
  statements.push(q(env,"INSERT INTO memory_entries(scope_id,id,type,title,cardinality,origin,normative_force,status,freshness,body_revision,semantic_revision,state_revision,created_at,updated_at) VALUES(?,?,?,?,'none','derived','none','active','unverified',1,1,1,?,?)",S,id,o.type,o.title,ts,ts),
   q(env,"INSERT INTO memory_revisions(scope_id,entry_id,semantic_revision,body_revision,content,content_sha256,change_kind,snapshot_json,actor_id,reason,mutation_id,recorded_at) VALUES(?,?,1,1,?,?,'create',?,?,?,?,?)",S,id,o.content,hash,JSON.stringify(snapshot),a.actorId,x.reason,mutationId,ts),
   q(env,"INSERT INTO memory_assertions(scope_id,entry_id,semantic_revision,disposition,start_kind,end_kind,time_json) VALUES(?,?,1,'current','unknown','unknown',?)",S,id,JSON.stringify(time)),
   q(env,"INSERT INTO memory_sources(scope_id,id,actor_id,source_kind,basis,content,content_sha256,recorded_at) VALUES(?,?,?,'interaction','assistant-reported',?,?,?)",S,sourceId,a.actorId,o.content,hash,ts),
   q(env,"INSERT INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at) SELECT ?,?,1,value,? FROM json_each(?)",S,id,ts,JSON.stringify([...refs,sourceId])),
   q(env,"INSERT INTO memory_scene_members(scope_id,scene_id,entry_id,created_at) SELECT ?,value,?,? FROM json_each(?)",S,id,ts,JSON.stringify(scenes)),
   enqueueMemoryIndex(env,S,id,ts));
 }
 for(const row of rows)statements.push(q(env,"UPDATE memory_entries SET status='withdrawn',archived_from='active',state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id=?",ts,S,row.id),
  q(env,"INSERT INTO memory_events(scope_id,entry_id,kind,actor_id,reason,recorded_at) VALUES(?,?,'withdraw',?,?,?)",S,row.id,a.actorId,'Reorganized by '+x.mode+' ('+mutationId+')',ts));
 statements.push(q(env,"UPDATE memory_scenes SET state_revision=state_revision+1,updated_at=? WHERE scope_id=? AND id IN (SELECT value FROM json_each(?))",ts,S,JSON.stringify(scenes)));
 const result={dryRun:false,mutationId,mode:x.mode,created,archived:ids,items:[...created.map(id=>({id,op:'create',stateRevision:1,semanticRevision:1,bodyRevision:1,changed:true}))]};
 statements.push(q(env,"INSERT INTO memory_mutations(scope_id,mutation_id,actor_id,payload_hash,receipt_json,committed_at) VALUES(?,?,?,?,?,?)",S,mutationId,a.actorId,digest,JSON.stringify(result),ts));
 try{await batchOrExplain(env,a,statements);}catch(e){await requireScope(env,a);const replay=await lookup();if(replay)return replay;throw e;}
 return result;
}
