import {drainIndexJobs,processIndexJobs} from './indexing.js';
import {processMemoryIndexJobs,collectMemoryVectorGarbage,memoryIndexDueDelay} from './memory/indexing.js';
import {indexQueuePaused} from './background-controls.js';
import type {Env} from './types.js';
import {refreshNeighbors} from './neighbors.js';
import {lexicalIndexDue,processLexicalIndex,retireLexicalChunks} from './search-lexical-index.js';

export type IndexWakeMessage={token:string};
const iso=()=>new Date().toISOString();
const WAKE_LEASE_MS=120_000;
const CONSUMER_SLICE_MS=30_000;
const MEMORY_SLICE_MS=15_000;

async function nextWakeDelay(env:Env){
 const now=iso();
 // Paused knowledge jobs must not count as due, or the consumer would keep waking itself.
 // Explicit retries and expired-lease recovery still need a wake.
 const row=await env.DB.prepare(`SELECT MIN(CASE WHEN state='pending' THEN ?
    WHEN state='retry' THEN next_retry_at ELSE lease_expires_at END) AS due FROM index_jobs
    WHERE state IN ('pending','retry','running') AND (?=0 OR manual=1 OR state='running')`)
  .bind(now,Number(await indexQueuePaused(env))).first<{due:string|null}>();
 const knowledge=row?.due?Math.max(0,Math.ceil((Date.parse(row.due)-Date.now())/1000)):null;
 // Memory jobs share the wake lease only when the Memory index is bound.
 const memory=env.MEMORY_VECTORIZE?await memoryIndexDueDelay(env):null;
 const lexical=env.SEARCH_V2_LEXICAL_BACKGROUND!=='false'&&await lexicalIndexDue(env).catch(()=>false);
 const delays=[knowledge,memory,lexical?1:null].filter((d):d is number=>d!==null&&Number.isFinite(d));
 const delay=delays.length?Math.min(...delays):null;
 // Long retry/lease recovery is still handled by Cron; no idle polling.
 return delay!==null&&delay<=60?delay:null;
}
async function releaseWake(env:Env,token:string){
 await env.DB.prepare("UPDATE index_wake SET state='idle',token=NULL,expires_at=NULL WHERE id=1 AND token=?").bind(token).run();
}

/** Coalesce producer notifications by a durable, expiring singleton wake lease.
 * No queue usage API, no per-chunk messages. A missing binding uses the legacy drain.
 */
export async function scheduleIndexWork(env:Env){
 if(env.INDEX_BACKGROUND_ENABLED==='false')return;
 if(!env.INDEX_QUEUE){await drainLexicalIndex(env);await drainIndexJobs(env);await drainMemoryIndex(env);return;}
 // A live wake already guarantees another scheduling pass after consumption.
 // Avoid expensive due-work inspection for redundant producer notifications.
 const active=await env.DB.prepare("SELECT 1 AS active FROM index_wake WHERE id=1 AND state<>'idle' AND expires_at>?").bind(iso()).first();
 if(active)return;
 const delay=await nextWakeDelay(env);
 if(delay===null)return;
 const token=crypto.randomUUID(),now=iso();
 const claimed=await env.DB.prepare(`UPDATE index_wake SET token=?,state='queued',expires_at=?
   WHERE id=1 AND (state='idle' OR expires_at<=?)`)
  .bind(token,new Date(Date.now()+WAKE_LEASE_MS+delay*1000).toISOString(),now).run();
 if(!claimed.meta.changes)return;
 try{
  await env.INDEX_QUEUE.send({token},delay?{delaySeconds:delay}:undefined);
 }catch(error){
  await releaseWake(env,token);
  console.warn('Index queue unavailable; using bounded local drain',String(error).slice(0,200));
  await drainLexicalIndex(env);await drainIndexJobs(env);await drainMemoryIndex(env);
 }
}

/** Bounded Memory index slice plus vector garbage collection; never throws. */
export async function drainMemoryIndex(env:Env,budgetMs=MEMORY_SLICE_MS){
 if(env.INDEX_BACKGROUND_ENABLED==='false'||!env.MEMORY_VECTORIZE)return;
 try{
  await processMemoryIndexJobs(env,8,Date.now()+budgetMs);
  await collectMemoryVectorGarbage(env);
 }catch(error){console.error('Memory index slice failed',error);}
}

export async function drainLexicalIndex(env:Env,sweep=false){
 if(env.INDEX_BACKGROUND_ENABLED==='false'||env.SEARCH_V2_LEXICAL_BACKGROUND==='false')return;
 try{
  await processLexicalIndex(env,2);
  if(sweep)await retireLexicalChunks(env);
 }catch(error){console.error('Lexical index slice failed',error);}
}

export async function consumeIndexWake(env:Env,message:unknown){
 if(env.INDEX_BACKGROUND_ENABLED==='false')return;
 if(!message||typeof message!=='object'||!('token' in message)||typeof message.token!=='string'||!message.token)return;
 const token=message.token;
 const claim=await env.DB.prepare(`UPDATE index_wake SET state='running',expires_at=?
   WHERE id=1 AND token=? AND state='queued'`)
  .bind(new Date(Date.now()+WAKE_LEASE_MS).toISOString(),token).run();
 if(!claim.meta.changes)return;
 // An expired notification can be replaced by a later wake; job leases protect
 // the actual work even if the old external request is still completing.
 try{
  // Keep separate bounded slices so slow model work cannot block lexical writes.
  await drainLexicalIndex(env,true);
  await processIndexJobs(env,2,undefined,Date.now()+CONSUMER_SLICE_MS).catch(e=>console.error('Knowledge index slice failed',e));
  await refreshNeighbors(env,8,Date.now()+5_000).catch(e=>console.error('Neighbour refresh failed',e));
  await drainMemoryIndex(env,MEMORY_SLICE_MS);
 }finally{
  await releaseWake(env,token);
 }
 // Release before checking due work: a concurrent writer can claim the wake,
 // or this consumer can notify the next slice. The CAS prevents duplicates.
 await scheduleIndexWork(env);
}
