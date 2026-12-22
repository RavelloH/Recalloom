import type {Env} from '../types.js';
import {embed,embeddingInputHash} from '../indexing.js';
import {paragraphChunks} from '../search-ranking.js';
import {now,q} from './access.js';

/* Memory vector indexing. Separate tables and a separate Vectorize index
 * (MEMORY_VECTORIZE); shares only the embedding model, hashing and the wake queue
 * with Knowledge. One logical document per entry: "title: subject / title | text: body".
 * Vector IDs are m:<entry>:<generation>:<chunk>; metadata is minimal (scope, entry, gen)
 * and never authoritative — recall re-reads D1 for status, body and permissions. */

export type MemoryVectorize=Pick<VectorizeIndex,'upsert'|'query'|'deleteByIds'|'getByIds'>;
const EMBED_BATCH=8,UPSERT_BATCH=32,DELETE_BATCH=20,LEASE_MS=60_000,MAX_ATTEMPTS=8,VISIBILITY_ATTEMPTS=15,FAILED_COOLDOWN_MS=6*3600_000;
// One projection chunk covers typical memories; long episodes are split, never truncated.
const CHUNK_CHARS=1200;

/** Outbox statement for the same D1 batch as a content/title change. Bumping generation
 * makes any in-flight indexing of the previous text unpublishable (CAS on generation). */
export const enqueueMemoryIndex=(env:Env,scopeId:string,entryId:string,ts:string)=>q(env,
 `INSERT INTO memory_index_jobs(scope_id,entry_id,state,generation,updated_at) VALUES(?,?,'pending',1,?)
  ON CONFLICT(scope_id,entry_id) DO UPDATE SET state='pending',generation=generation+1,attempts=0,next_retry_at=NULL,last_error=NULL,updated_at=excluded.updated_at`,
 scopeId,entryId,ts);
/** Statement for forgetting: move the entry's published vectors to garbage before the
 * entry (and, by cascade, its job row) is deleted. */
export const retireMemoryVectors=(env:Env,scopeId:string,entryId:string,ts:string)=>q(env,
 `INSERT OR IGNORE INTO memory_vector_garbage(vector_id,scope_id,created_at)
  SELECT v.value,j.scope_id,? FROM memory_index_jobs j,json_each(j.vector_ids) v WHERE j.scope_id=? AND j.entry_id=?`,ts,scopeId,entryId);

export function memoryProjection(entry:{subject_id:string|null;title:string;content:string}){
 const title=(entry.subject_id?entry.subject_id+' / ':'')+entry.title;
 const chunks=entry.content.length<=CHUNK_CHARS?[entry.content]:paragraphChunks(entry.content,CHUNK_CHARS);
 return chunks.map(chunk=>'title: '+title+' | text: '+chunk);
}
export const memoryQueryProjection=(query:string)=>'task: search result | query: '+query;

type Job={scope_id:string;entry_id:string;generation:number;attempts:number;published_hash:string|null;vector_ids:string;lease_token:string};
type Plan={projection_hash:string;vector_ids:string;embeddings:string;uploaded:number;verified:number};
const backoff=(attempts:number)=>new Date(Date.now()+Math.min(3600_000,30_000*2**attempts)).toISOString();
const grace=()=>new Date(Date.now()+3600_000).toISOString();
const live="EXISTS(SELECT 1 FROM memory_index_jobs j WHERE j.scope_id=? AND j.entry_id=? AND j.generation=? AND j.lease_token=? AND j.state='running')";
class Yield extends Error{}
class VisibilityPending extends Error{}
class LostLease extends Error{}

/** Persist each stage before progressing. External writes are at-least-once with
 * immutable generation IDs; the durable garbage ledger precedes every upload.
 * A lease loss can leave only an orphan, never a published stale generation. */
export async function processMemoryIndexJobs(env:Env,limit=8,deadline=Date.now()+20_000){
 const index=env.MEMORY_VECTORIZE;
 if(!index)return {processed:0,skipped:'MEMORY_VECTORIZE binding missing'};
 const token=crypto.randomUUID(),ts=now();
 const claimed=(await q(env,`UPDATE memory_index_jobs SET state='running',lease_token=?,lease_expires_at=?,attempts=CASE WHEN state='failed' THEN 0 ELSE attempts END
  WHERE rowid IN (SELECT rowid FROM memory_index_jobs WHERE state='pending' OR (state='retry' AND next_retry_at<=?) OR (state='running' AND lease_expires_at<=?) OR (state='failed' AND next_retry_at<=?)
   ORDER BY state='failed',updated_at LIMIT ?)
  RETURNING scope_id,entry_id,generation,attempts,published_hash,vector_ids,lease_token`,
  token,new Date(Date.now()+LEASE_MS).toISOString(),ts,ts,ts,limit).all<Job>()).results;
 let processed=0,published=0,failed=0;
 for(const job of claimed){
  const key=[job.scope_id,job.entry_id,job.generation] as const;
  const lease=[...key,token] as const;
  const check=()=>{if(Date.now()+250>=deadline)throw new Yield();};
  const within=async<T>(call:()=>Promise<T>)=>{
   check();let timer:ReturnType<typeof setTimeout>;
   return Promise.race([call(),new Promise<T>((_,reject)=>{timer=setTimeout(()=>reject(new Yield()),Math.max(1,deadline-Date.now()-100));})]).finally(()=>clearTimeout(timer));
  };
  const assertLease=async()=>{
   check();
   if(!await q(env,'SELECT 1 AS ok WHERE '+live,...lease).first())throw new LostLease();
  };
  const updatePlan=async(field:'embeddings'|'uploaded'|'verified',value:string|number)=>{
   const result=await q(env,'UPDATE memory_index_checkpoints SET '+field+'=? WHERE scope_id=? AND entry_id=? AND generation=? AND '+live,value,...key,...lease).run();
   if(!result.meta.changes)throw new LostLease();
  };
  try{
   check();processed++;
   const entry=await q(env,`SELECT e.subject_id,e.title,r.content FROM memory_entries e JOIN memory_revisions r
    ON r.scope_id=e.scope_id AND r.entry_id=e.id AND r.semantic_revision=e.semantic_revision WHERE e.scope_id=? AND e.id=?`,job.scope_id,job.entry_id)
    .first<{subject_id:string|null;title:string;content:string}>();
   if(!entry)continue;
   const inputs=memoryProjection(entry),hash=await embeddingInputHash(JSON.stringify(inputs));
   await assertLease();
   // Reuse the existing confirmed manifest, including its actual generation.
   if(hash===job.published_hash&&JSON.parse(job.vector_ids).length){
    await env.DB.batch([
     q(env,"UPDATE memory_index_jobs SET state='done',attempts=0,last_error=NULL,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE scope_id=? AND entry_id=? AND generation=? AND lease_token=?",now(),...lease),
     q(env,"DELETE FROM memory_index_checkpoints WHERE scope_id=? AND entry_id=? AND generation<=? AND EXISTS(SELECT 1 FROM memory_index_jobs j WHERE j.scope_id=? AND j.entry_id=? AND j.generation=? AND j.state='done' AND j.published_hash=?)",...key,...key,hash)
    ]);
    continue;
   }
   const ids=inputs.map((_,k)=>`m:${job.entry_id}:${job.generation}:${k}`);
   const idsJson=JSON.stringify(ids);
   await env.DB.batch([
    q(env,`INSERT OR IGNORE INTO memory_index_checkpoints(scope_id,entry_id,generation,projection_hash,vector_ids)
     SELECT ?,?,?,?,? WHERE `+live,...key,hash,idsJson,...lease),
    q(env,`INSERT OR IGNORE INTO memory_vector_garbage(vector_id,scope_id,created_at,next_retry_at)
     SELECT value,?,?,? FROM json_each(?) WHERE `+live,job.scope_id,now(),grace(),idsJson,...lease),
    q(env,'DELETE FROM memory_index_checkpoints WHERE scope_id=? AND entry_id=? AND generation<>? AND '+live,...key,...lease)
   ]);
   const plan=await q(env,'SELECT projection_hash,vector_ids,embeddings,uploaded,verified FROM memory_index_checkpoints WHERE scope_id=? AND entry_id=? AND generation=?',...key).first<Plan>();
   if(!plan)throw new LostLease();
   if(plan.projection_hash!==hash||plan.vector_ids!==idsJson)throw Error('Memory projection changed without generation bump');
   const vectors=JSON.parse(plan.embeddings) as number[][];
   for(let i=vectors.length;i<inputs.length;i+=EMBED_BATCH){
    await assertLease();
    vectors.push(...await within(()=>embed(env,inputs.slice(i,i+EMBED_BATCH))));
    await updatePlan('embeddings',JSON.stringify(vectors));
   }
   for(let i=plan.uploaded;i<ids.length;i+=UPSERT_BATCH){
    await assertLease();
    const batch=ids.slice(i,i+UPSERT_BATCH);
    // Extend the orphan grace period before sending (a timed-out request may still complete).
    await q(env,'UPDATE memory_vector_garbage SET next_retry_at=? WHERE vector_id IN (SELECT value FROM json_each(?)) AND '+live,grace(),JSON.stringify(batch),...lease).run();
    await assertLease();
    await within(()=>index.upsert(batch.map((id,j)=>({id,values:vectors[i+j]!,metadata:{scope:job.scope_id,entry:job.entry_id,gen:job.generation}}))));
    await updatePlan('uploaded',Math.min(i+UPSERT_BATCH,ids.length));
   }
   for(let i=plan.verified;i<ids.length;i+=DELETE_BATCH){
    await assertLease();
    const batch=ids.slice(i,i+DELETE_BATCH),stored=await within(()=>index.getByIds(batch));
    if(!batch.every(id=>stored.some(v=>v.id===id&&v.values.length===512&&v.metadata?.scope===job.scope_id&&v.metadata?.entry===job.entry_id&&v.metadata?.gen===job.generation)))throw new VisibilityPending();
    await updatePlan('verified',Math.min(i+DELETE_BATCH,ids.length));
   }
   await assertLease();
   const previous=JSON.parse(job.vector_ids) as string[],stale=previous.filter(id=>!ids.includes(id)),at=now();
   // All side effects, including garbage responsibility transfer, follow the same
   // winning publication. A losing worker leaves its pre-registered orphan ledger.
   const winning="EXISTS(SELECT 1 FROM memory_index_jobs j WHERE j.scope_id=? AND j.entry_id=? AND j.generation=? AND j.state='done' AND j.published_generation=j.generation AND j.published_hash=? AND j.vector_ids=?)";
   const win=[...key,hash,idsJson] as const;
   const results=await env.DB.batch([
    q(env,`UPDATE memory_index_jobs SET state='done',published_generation=generation,published_hash=?,vector_ids=?,attempts=0,last_error=NULL,
     lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE scope_id=? AND entry_id=? AND generation=? AND lease_token=? AND
     EXISTS(SELECT 1 FROM memory_index_checkpoints c WHERE c.scope_id=? AND c.entry_id=? AND c.generation=? AND c.verified=?)`,
     hash,idsJson,at,...lease,...key,ids.length),
    q(env,`INSERT OR IGNORE INTO memory_vector_garbage(vector_id,scope_id,created_at) SELECT value,?,? FROM json_each(?) WHERE `+winning,
     job.scope_id,at,JSON.stringify(stale),...win),
    q(env,'DELETE FROM memory_vector_garbage WHERE vector_id IN (SELECT value FROM json_each(?)) AND '+winning,idsJson,...win),
    q(env,'DELETE FROM memory_index_checkpoints WHERE scope_id=? AND entry_id=? AND generation=? AND '+winning,...key,...win)
   ]);
   if(results[0]!.meta.changes)published++;
  }catch(error){
   if(error instanceof LostLease)continue;
   if(error instanceof Yield){
    await q(env,"UPDATE memory_index_jobs SET state='pending',lease_token=NULL,lease_expires_at=NULL WHERE scope_id=? AND entry_id=? AND generation=? AND lease_token=?",...lease).run();
    continue;
   }
   const visibility=error instanceof VisibilityPending;
   if(!visibility)failed++;
   const attempts=job.attempts+1,terminal=attempts>=(visibility?VISIBILITY_ATTEMPTS:MAX_ATTEMPTS);
   const message=visibility?'INDEX_VECTORS_PENDING':String(error instanceof Error?error.message:error).slice(0,300);
   // A terminal job cools down, then gets fresh attempts, so outages heal unattended.
   const retry=terminal?new Date(Date.now()+FAILED_COOLDOWN_MS).toISOString():visibility?new Date(Date.now()+Math.min(60,15*2**Math.min(2,job.attempts))*1000).toISOString():backoff(attempts);
   await env.DB.batch([
    q(env,`UPDATE memory_index_jobs SET state=?,attempts=?,next_retry_at=?,last_error=?,lease_token=NULL,lease_expires_at=NULL,updated_at=?
     WHERE scope_id=? AND entry_id=? AND generation=? AND lease_token=?`,terminal?'failed':'retry',attempts,retry,message,now(),...lease),
    ...(terminal?[q(env,`DELETE FROM memory_index_checkpoints WHERE scope_id=? AND entry_id=? AND generation=?
     AND EXISTS(SELECT 1 FROM memory_index_jobs j WHERE j.scope_id=? AND j.entry_id=? AND j.generation=? AND j.state='failed')`,...key,...key)]:[])
   ]);
  }
 }
 return {processed,published,failed};
}

// All Memory vector IDs are generated as m:<entry UUID>:<generation>:<chunk>.
// Resolve the owner by ID first; retain the manifest membership checks (including
// reused published generations). Unknown/legacy ID formats use the conservative
// original scope-wide lookup rather than risking deletion of a live vector.
const canonicalGarbageId="substr(g.vector_id,1,2)='m:' AND substr(g.vector_id,39,1)=':'";
const garbageProtection=(owner:string)=>`NOT EXISTS(SELECT 1 FROM memory_index_jobs j,json_each(j.vector_ids) v
   WHERE j.scope_id=g.scope_id ${owner?'AND j.entry_id='+owner:''} AND v.value=g.vector_id)
  AND NOT EXISTS(SELECT 1 FROM memory_index_checkpoints c JOIN memory_index_jobs j
   ON j.scope_id=c.scope_id AND j.entry_id=c.entry_id AND j.generation=c.generation,json_each(c.vector_ids) v
   WHERE c.scope_id=g.scope_id ${owner?'AND c.entry_id='+owner:''}
   AND j.state IN ('pending','running','retry') AND v.value=g.vector_id)`;
const garbageUnprotected=`CASE WHEN ${canonicalGarbageId} THEN (${garbageProtection('substr(g.vector_id,3,36)')})
  ELSE (${garbageProtection('')}) END`;

/** Keep deletion responsibility until Vectorize actually confirms absence.
 * Never delete a published vector or a live upload plan, even if a stale
 * garbage row was left behind. Abandoned uploads keep their pre-write grace. */
export async function collectMemoryVectorGarbage(env:Env){
 const index=env.MEMORY_VECTORIZE;if(!index)return {deleted:0};
 const rows=(await q(env,`SELECT g.vector_id FROM memory_vector_garbage g
  WHERE (g.next_retry_at IS NULL OR g.next_retry_at<=?)
  AND ${garbageUnprotected}
  ORDER BY g.created_at LIMIT ?`,now(),DELETE_BATCH).all<{vector_id:string}>()).results;
 if(!rows.length)return {deleted:0};
 const ids=rows.map(r=>r.vector_id);
 try{
  await index.deleteByIds(ids);
  const present=new Set((await index.getByIds(ids)).map(v=>v.id));
  const absent=ids.filter(id=>!present.has(id));
  await env.DB.batch([
   q(env,'DELETE FROM memory_vector_garbage WHERE vector_id IN (SELECT value FROM json_each(?))',JSON.stringify(absent)),
   q(env,'UPDATE memory_vector_garbage SET next_retry_at=? WHERE vector_id IN (SELECT value FROM json_each(?))',new Date(Date.now()+30_000).toISOString(),JSON.stringify([...present]))
  ]);
  return {deleted:absent.length};
 }catch(error){
  await q(env,'UPDATE memory_vector_garbage SET attempts=attempts+1,next_retry_at=? WHERE vector_id IN (SELECT value FROM json_each(?))',backoff(1),JSON.stringify(ids)).run();
  return {deleted:0,error:String(error).slice(0,200)};
 }
}

/** Earliest due Memory job in seconds (null when none), for the shared wake scheduler. */
export async function memoryIndexDueDelay(env:Env){
 const ts=now();
 // Indexed state-specific minima avoid scanning the entire job history.
 const row=await q(env,`SELECT MIN(due) AS due FROM (
  SELECT ? AS due WHERE EXISTS(SELECT 1 FROM memory_index_jobs WHERE state='pending')
  UNION ALL SELECT MIN(next_retry_at) FROM memory_index_jobs WHERE state='retry'
  UNION ALL SELECT MIN(next_retry_at) FROM memory_index_jobs WHERE state='failed'
  UNION ALL SELECT MIN(lease_expires_at) FROM memory_index_jobs WHERE state='running'
  UNION ALL
  SELECT (SELECT COALESCE(g.next_retry_at,?) FROM memory_vector_garbage g
    WHERE ${garbageUnprotected} ORDER BY COALESCE(g.next_retry_at,'') LIMIT 1)
 )`,ts,ts).first<{due:string|null}>();
 return row?.due?Math.max(0,Math.ceil((Date.parse(row.due)-Date.now())/1000)):null;
}
