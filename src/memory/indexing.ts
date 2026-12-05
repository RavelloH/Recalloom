import type {Env} from '../types.js';
import {embed,embeddingInputHash} from '../indexing.js';
import {paragraphChunks} from '../search-ranking.js';
import {now,q} from './access.js';

/* Memory vector indexing. Separate tables and a separate Vectorize index
 * (MEMORY_VECTORIZE); shares only the embedding model, hashing and the wake queue
 * with Knowledge. One logical document per entry: "title: subject / title | text: body".
 * Vector IDs are m:<entry>:<generation>:<chunk>; metadata is minimal (scope, entry, gen)
 * and never authoritative — recall re-reads D1 for status, body and permissions. */

export type MemoryVectorize=Pick<VectorizeIndex,'upsert'|'query'|'deleteByIds'>;
const EMBED_BATCH=8,UPSERT_BATCH=32,DELETE_BATCH=100,LEASE_MS=60_000,MAX_ATTEMPTS=8;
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
const backoff=(attempts:number)=>new Date(Date.now()+Math.min(3600_000,30_000*2**attempts)).toISOString();

/** Claim and process due jobs until the deadline. A missing binding leaves jobs pending
 * (text reads and literal recall keep working); errors retry with bounded backoff. */
export async function processMemoryIndexJobs(env:Env,limit=8,deadline=Date.now()+20_000){
 const index=env.MEMORY_VECTORIZE;
 if(!index)return {processed:0,skipped:'MEMORY_VECTORIZE binding missing'};
 const token=crypto.randomUUID(),ts=now();
 const claimed=(await q(env,`UPDATE memory_index_jobs SET state='running',lease_token=?,lease_expires_at=?
  WHERE rowid IN (SELECT rowid FROM memory_index_jobs WHERE state='pending' OR (state='retry' AND next_retry_at<=?) OR (state='running' AND lease_expires_at<=?)
   ORDER BY updated_at LIMIT ?)
  RETURNING scope_id,entry_id,generation,attempts,published_hash,vector_ids,lease_token`,
  token,new Date(Date.now()+LEASE_MS).toISOString(),ts,ts,limit).all<Job>()).results;
 let processed=0,published=0,failed=0;
 for(const job of claimed){
  if(Date.now()>deadline){
   // Yield, not failure: release the lease so the next slice picks it up immediately.
   await q(env,"UPDATE memory_index_jobs SET state='pending',lease_token=NULL WHERE scope_id=? AND entry_id=? AND lease_token=?",job.scope_id,job.entry_id,token).run();
   continue;
  }
  processed++;
  try{
   const entry=await q(env,`SELECT e.subject_id,e.title,r.content FROM memory_entries e JOIN memory_revisions r
    ON r.scope_id=e.scope_id AND r.entry_id=e.id AND r.semantic_revision=e.semantic_revision WHERE e.scope_id=? AND e.id=?`,job.scope_id,job.entry_id)
    .first<{subject_id:string|null;title:string;content:string}>();
   if(!entry)continue; // forgotten meanwhile; cascade removed the job
   const inputs=memoryProjection(entry),hash=await embeddingInputHash(JSON.stringify(inputs));
   if(hash===job.published_hash){
    await q(env,"UPDATE memory_index_jobs SET state='done',lease_token=NULL,updated_at=? WHERE scope_id=? AND entry_id=? AND lease_token=? AND generation=?",now(),job.scope_id,job.entry_id,token,job.generation).run();
    continue;
   }
   const vectors:number[][]=[];
   for(let i=0;i<inputs.length;i+=EMBED_BATCH)vectors.push(...await embed(env,inputs.slice(i,i+EMBED_BATCH)));
   const ids=vectors.map((_,k)=>`m:${job.entry_id}:${job.generation}:${k}`);
   for(let i=0;i<ids.length;i+=UPSERT_BATCH)
    await index.upsert(ids.slice(i,i+UPSERT_BATCH).map((id,j)=>({id,values:vectors[i+j]!,metadata:{scope:job.scope_id,entry:job.entry_id,gen:job.generation}})));
   const previous=JSON.parse(job.vector_ids) as string[],stale=previous.filter(id=>!ids.includes(id)),at=now();
   // Publish only if no newer commit bumped the generation while we embedded.
   const results=await env.DB.batch([
    q(env,`UPDATE memory_index_jobs SET state='done',published_generation=generation,published_hash=?,vector_ids=?,attempts=0,last_error=NULL,
     lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE scope_id=? AND entry_id=? AND lease_token=? AND generation=?`,
     hash,JSON.stringify(ids),at,job.scope_id,job.entry_id,token,job.generation),
    q(env,`INSERT OR IGNORE INTO memory_vector_garbage(vector_id,scope_id,created_at) SELECT value,?,? FROM json_each(?)
     WHERE EXISTS(SELECT 1 FROM memory_index_jobs WHERE scope_id=? AND entry_id=? AND generation=? AND published_hash=?)`,
     job.scope_id,at,JSON.stringify(stale),job.scope_id,job.entry_id,job.generation,hash),
    q(env,`INSERT OR IGNORE INTO memory_vector_garbage(vector_id,scope_id,created_at) SELECT value,?,? FROM json_each(?)
     WHERE NOT EXISTS(SELECT 1 FROM memory_index_jobs WHERE scope_id=? AND entry_id=? AND generation=? AND published_hash=?)`,
     job.scope_id,at,JSON.stringify(ids),job.scope_id,job.entry_id,job.generation,hash)
   ]);
   if(results[0]!.meta.changes)published++;
  }catch(error){
   failed++;
   const attempts=job.attempts+1,message=String(error instanceof Error?error.message:error).slice(0,300);
   await q(env,`UPDATE memory_index_jobs SET state=?,attempts=?,next_retry_at=?,last_error=?,lease_token=NULL,updated_at=?
    WHERE scope_id=? AND entry_id=? AND lease_token=?`,attempts>=MAX_ATTEMPTS?'failed':'retry',attempts,backoff(attempts),message,now(),job.scope_id,job.entry_id,token).run();
  }
 }
 return {processed,published,failed};
}

/** Delete superseded or forgotten vectors. Text is already gone from D1, and recall never
 * trusts a vector without a live entry, so deletion lag cannot leak forgotten content. */
export async function collectMemoryVectorGarbage(env:Env){
 const index=env.MEMORY_VECTORIZE;if(!index)return {deleted:0};
 const rows=(await q(env,'SELECT vector_id FROM memory_vector_garbage WHERE next_retry_at IS NULL OR next_retry_at<=? ORDER BY created_at LIMIT ?',now(),DELETE_BATCH).all<{vector_id:string}>()).results;
 if(!rows.length)return {deleted:0};
 const ids=rows.map(r=>r.vector_id);
 try{
  await index.deleteByIds(ids);
  await q(env,'DELETE FROM memory_vector_garbage WHERE vector_id IN (SELECT value FROM json_each(?))',JSON.stringify(ids)).run();
  return {deleted:ids.length};
 }catch(error){
  await q(env,'UPDATE memory_vector_garbage SET attempts=attempts+1,next_retry_at=? WHERE vector_id IN (SELECT value FROM json_each(?))',backoff(1),JSON.stringify(ids)).run();
  return {deleted:0,error:String(error).slice(0,200)};
 }
}

/** Earliest due Memory job in seconds (null when none), for the shared wake scheduler. */
export async function memoryIndexDueDelay(env:Env){
 const ts=now();
 const row=await q(env,`SELECT MIN(CASE WHEN state='pending' THEN ? WHEN state='retry' THEN next_retry_at ELSE lease_expires_at END) AS due
  FROM memory_index_jobs WHERE state IN ('pending','retry','running')`,ts).first<{due:string|null}>();
 return row?.due?Math.max(0,Math.ceil((Date.parse(row.due)-Date.now())/1000)):null;
}
