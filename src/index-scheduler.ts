import {drainIndexJobs,processIndexJobs} from './indexing.js';
import type {Env} from './types.js';

export type IndexWakeMessage={token:string};
const iso=()=>new Date().toISOString();
const WAKE_LEASE_MS=120_000;
const CONSUMER_SLICE_MS=30_000;

async function nextWakeDelay(env:Env){
 const now=iso();
 const row=await env.DB.prepare(`SELECT MIN(CASE WHEN state='pending' THEN ?
    WHEN state='retry' THEN next_retry_at ELSE lease_expires_at END) AS due FROM index_jobs
    WHERE state IN ('pending','retry','running')`).bind(now).first<{due:string|null}>();
 if(!row?.due)return null;
 const delay=Math.max(0,Math.ceil((Date.parse(row.due)-Date.now())/1000));
 // Long retry/lease recovery is still handled by Cron; no idle polling.
 return Number.isFinite(delay)&&delay<=60?delay:null;
}
async function releaseWake(env:Env,token:string){
 await env.DB.prepare("UPDATE index_wake SET state='idle',token=NULL,expires_at=NULL WHERE id=1 AND token=?").bind(token).run();
}

/** Coalesce producer notifications by a durable, expiring singleton wake lease.
 * No queue usage API, no per-chunk messages. A missing binding uses the legacy drain.
 */
export async function scheduleIndexWork(env:Env){
 if(env.INDEX_BACKGROUND_ENABLED==='false')return;
 if(!env.INDEX_QUEUE){await drainIndexJobs(env);return;}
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
  await drainIndexJobs(env);
 }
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
  await processIndexJobs(env,2,undefined,Date.now()+CONSUMER_SLICE_MS);
 }finally{
  await releaseWake(env,token);
 }
 // Release before checking due work: a concurrent writer can claim the wake,
 // or this consumer can notify the next slice. The CAS prevents duplicates.
 await scheduleIndexWork(env);
}
