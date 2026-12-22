import type {Env} from './types.js';
import {StorageError} from './types.js';
import {EMBEDDING_DIMENSIONS,EMBEDDING_MODEL} from './indexing.js';
import {INDEX_JOB_UPSERT} from './index-queue.js';
import {sha256} from './version.js';
import {indexQueuePaused} from './background-controls.js';

export async function indexOverview(env:Env,nowMs=Date.now()){
 const [counts,coverage,ages,cleanup]=await Promise.all([
  env.DB.prepare('SELECT state,COUNT(*) AS count FROM index_jobs GROUP BY state').all(),
  env.DB.prepare("SELECT COUNT(*) AS total,SUM(CASE WHEN j.state='done' AND j.indexed_revision=c.revision THEN 1 ELSE 0 END) AS indexed FROM records r JOIN record_contents c ON c.record_id=r.id LEFT JOIN index_jobs j ON j.record_id=r.id WHERE r.status<>'archived'").first(),
  env.DB.prepare("WITH queued AS (SELECT state,? - CAST(strftime('%s',COALESCE(updated_at,created_at)) AS INTEGER) AS age FROM index_jobs WHERE state IN ('pending','retry')) SELECT CASE WHEN age IS NULL THEN 4 WHEN age<60 THEN 0 WHEN age<300 THEN 1 WHEN age<1800 THEN 2 ELSE 3 END AS bucket,SUM(state='pending') AS pending,SUM(state='retry') AS retry FROM queued GROUP BY bucket").bind(Math.floor(nowMs/1000)).all<{bucket:number;pending:number;retry:number}>(),
  env.DB.prepare("SELECT (SELECT COUNT(*) FROM vector_delete_jobs) AS records,(SELECT COUNT(*) FROM index_vector_garbage) AS batches").first()
 ]);
 const last=await env.DB.prepare("SELECT MAX(finished_at) AS completedAt,MIN(CASE WHEN state IN ('pending','retry') THEN COALESCE(updated_at,created_at) END) AS waitingSince FROM index_jobs").first();
 const labels=['<1 分钟','1–5 分钟','5–30 分钟','≥30 分钟'];
 const ageBuckets=labels.map((time,bucket)=>({time,pending:ages.results.find(r=>r.bucket===bucket)?.pending??0,retry:ages.results.find(r=>r.bucket===bucket)?.retry??0}));
 const unknown=ages.results.find(r=>r.bucket===4);if(unknown)ageBuckets.push({time:'时间未知',pending:unknown.pending,retry:unknown.retry});
 return {paused:await indexQueuePaused(env),counts:counts.results,coverage,ageBuckets,cleanup,last,model:EMBEDDING_MODEL,dimensions:EMBEDDING_DIMENSIONS,sampledAt:new Date(nowMs).toISOString()};
}

/** Queue length and oldest wait per kind of outstanding work. Counts only, no error text. */
export async function indexHealth(env:Env,nowMs=Date.now()){
 const [knowledge,memory]=await Promise.all([
  env.DB.prepare("SELECT CASE WHEN state IN ('retry','failed') THEN state WHEN stage='tagging' THEN 'tagging' ELSE 'indexing' END AS kind,COUNT(*) AS count,MIN(COALESCE(queued_at,updated_at,created_at)) AS oldest FROM index_jobs WHERE state<>'done' GROUP BY kind").all<{kind:string;count:number;oldest:string|null}>(),
  env.DB.prepare("SELECT state,COUNT(*) AS count FROM memory_index_jobs WHERE state<>'done' GROUP BY state").all<{state:string;count:number}>()
 ]);
 const queue=(kind:string)=>{
  const row=knowledge.results.find(r=>r.kind===kind),oldest=row?.oldest??null;
  return {count:row?.count??0,oldestQueuedAt:oldest,oldestAgeSeconds:oldest?Math.max(0,Math.floor((nowMs-Date.parse(oldest))/1000)):null};
 };
 const memoryCounts={pending:0,running:0,retry:0,failed:0};
 for(const row of memory.results)memoryCounts[row.state as keyof typeof memoryCounts]=row.count;
 return {indexing:queue('indexing'),tagging:queue('tagging'),retry:queue('retry'),failed:queue('failed'),memoryIndex:memoryCounts};
}

type RemoteIndexInfo={status:string;count:number|null;dimensions:number|null;processedAt:string|null;sampledAt:string};
async function readRemoteIndex(env:Env):Promise<RemoteIndexInfo>{
 let remote:RemoteIndexInfo={status:'unavailable',count:null,dimensions:null,processedAt:null,sampledAt:new Date().toISOString()};
 try{
  const index=env.VECTORIZE as unknown as {describe:()=>Promise<{vectorCount?:number;vectorsCount?:number;dimensions?:number;config?:{dimensions:number};processedUpToDatetime?:string}>};
  let timer:ReturnType<typeof setTimeout>|undefined;
  const info=await Promise.race([index.describe(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Remote metrics timeout')),4000);})]).finally(()=>clearTimeout(timer));
  const count=info.vectorCount??info.vectorsCount;
  remote={...remote,status:typeof count==='number'?'ready':'unavailable',count:count??null,dimensions:info.dimensions??info.config?.dimensions??null,processedAt:info.processedUpToDatetime??null,sampledAt:new Date().toISOString()};
 }catch{/* Unavailable remote metrics do not fail the local storage report. */}
 return remote;
}

export async function storageOverview(env:Env){
 const [documents,chunks,histories]=await Promise.all([
  env.DB.prepare("WITH sizes AS (SELECT status,length(CAST(content AS BLOB)) AS bytes FROM records JOIN record_contents ON record_id=records.id) SELECT COUNT(*) AS count,COALESCE(SUM(status='archived'),0) AS archived,COALESCE(SUM(bytes),0) AS bytes,COALESCE(SUM(bytes<=10240),0) AS small,COALESCE(SUM(bytes>10240 AND bytes<=102400),0) AS medium,COALESCE(SUM(bytes>102400),0) AS large FROM sizes").all(),
  env.DB.prepare('SELECT COUNT(*) AS count,COUNT(DISTINCT record_id) AS documents,COALESCE(SUM(length(CAST(content AS BLOB))),0) AS bytes FROM search_chunks').first(),
  env.DB.prepare('SELECT (SELECT COUNT(*) FROM revisions) AS revisions,COALESCE(SUM(length(CAST(history_metadata AS BLOB))),0) AS bytes FROM record_histories').first()
 ]);
 const remote=await readRemoteIndex(env);
 const doc=documents.results[0] as {count:number;archived:number;bytes:number;small:number;medium:number;large:number};
 const sizeBuckets=[{time:'≤10 KiB',count:doc.small},{time:'10–100 KiB',count:doc.medium},{time:'>100 KiB',count:doc.large}];
 return {documents:doc,chunks,histories,databaseBytes:documents.meta.size_after??null,remote,sizeBuckets,sampledAt:new Date().toISOString()};
}

/** Event diagnostics are retained for 30 days; this performs no sampling. */
export async function pruneIndexRuns(env:Env){
 await env.DB.prepare('DELETE FROM index_runs WHERE created_at<?').bind(new Date(Date.now()-30*86400_000).toISOString()).run();
}

export async function indexTasks(env:Env,state?:string,query='',offset=0){
 const rows=await env.DB.prepare("SELECT j.*,r.name,r.status AS record_status,c.revision AS current_revision FROM index_jobs j JOIN records r ON r.id=j.record_id JOIN record_contents c ON c.record_id=r.id WHERE (? IS NULL OR j.state=? OR (?='waiting' AND j.state IN ('pending','retry'))) AND instr(lower(r.name),lower(?))>0 ORDER BY CASE j.state WHEN 'failed' THEN 0 WHEN 'running' THEN 1 WHEN 'retry' THEN 2 WHEN 'pending' THEN 3 ELSE 4 END,COALESCE(j.updated_at,j.created_at) DESC,j.id LIMIT 41 OFFSET ?").bind(state??null,state??null,state??null,query,offset).all();
 return {items:rows.results.slice(0,40),nextOffset:rows.results.length>40?offset+40:null};
}

export async function retryIndex(env:Env,id:string,rebuild=false,manual=false){
 const now=new Date().toISOString();
 const job=await env.DB.prepare('SELECT state,lease_expires_at AS lease FROM index_jobs WHERE record_id=?').bind(id).first<{state:string;lease:string|null}>();
 if(!job)throw new StorageError('RECORD_NOT_FOUND');
 if(job.state==='running'&&!(job.lease&&job.lease<now))throw new StorageError('INDEX_BUSY','任务正在执行，请等待完成或租约到期');
 if(job.state==='done'&&!rebuild)throw new StorageError('INDEX_ALREADY_DONE');
 const results=await env.DB.batch([
  // A failed job may hold watermarks for vectors that never became readable; upload them again.
  env.DB.prepare("DELETE FROM index_upload_checkpoints WHERE record_id=? AND EXISTS(SELECT 1 FROM index_jobs WHERE record_id=? AND state='failed')").bind(id,id),
  env.DB.prepare("UPDATE index_jobs SET state='pending',stage=CASE WHEN ?=0 AND vector_generation=generation AND indexed_revision=revision THEN 'tagging' ELSE 'queued' END,generation=generation+?,vector_generation=CASE WHEN ? THEN NULL ELSE vector_generation END,attempts=0,completed_chunks=CASE WHEN ? THEN 0 ELSE completed_chunks END,total_chunks=CASE WHEN ? THEN 0 ELSE total_chunks END,manual=?,lease_token=NULL,lease_expires_at=NULL,next_retry_at=NULL,last_error=NULL,updated_at=?,finished_at=NULL WHERE record_id=? AND (state<>'running' OR lease_expires_at<?)")
   .bind(Number(rebuild),Number(rebuild),Number(rebuild),Number(rebuild),Number(rebuild),Number(manual),now,id,now)
 ]);
 if(!results[1]!.meta.changes)throw new StorageError('INDEX_BUSY');
 return {queued:true};
}

async function rebuildRecords(env:Env){
 return (await env.DB.prepare("SELECT r.id,c.revision,r.metadata_revision FROM records r JOIN record_contents c ON c.record_id=r.id WHERE r.status<>'archived' ORDER BY r.id").all()).results;
}
export async function previewIndexRebuild(env:Env){
 const records=await rebuildRecords(env);
 return {count:records.length,token:await sha256(JSON.stringify(records))};
}
export async function rebuildAllIndexes(env:Env,token:string){
 const records=await rebuildRecords(env);
 if(await sha256(JSON.stringify(records))!==token)throw new StorageError('VERSION_CONFLICT','文稿范围已变化，请重新预览');
 if(!records.length)return {queued:0};
 const result=await env.DB.prepare("INSERT INTO index_jobs(id,record_id,revision,created_at) SELECT lower(hex(randomblob(16))),r.id,c.revision,? FROM records r JOIN record_contents c ON c.record_id=r.id WHERE r.status<>'archived' AND (SELECT COUNT(*) FROM records WHERE status<>'archived')=? AND NOT EXISTS(SELECT 1 FROM json_each(?) s LEFT JOIN records r2 ON r2.id=json_extract(s.value,'$.id') LEFT JOIN record_contents c2 ON c2.record_id=r2.id WHERE r2.id IS NULL OR r2.status='archived' OR c2.revision<>json_extract(s.value,'$.revision') OR r2.metadata_revision<>json_extract(s.value,'$.metadata_revision'))"+INDEX_JOB_UPSERT).bind(new Date().toISOString(),records.length,JSON.stringify(records)).run();
 if(!result.meta.changes)throw new StorageError('VERSION_CONFLICT','文稿范围已变化，请重新预览');
 return {queued:result.meta.changes??0};
}
