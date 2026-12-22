import { prepareDocumentTags } from './tags/engine.js';
import type { Env } from './types.js';
import { StorageError } from './types.js';
import { paragraphChunks,paragraphChunkSpans } from './search-ranking.js';
import { sha256 } from './version.js';
import { tagBatch, tagGuard } from './tags/catalog.js';
import { autoTaggingEnabled, indexQueuePaused } from './background-controls.js';

export const EMBEDDING_MODEL = '@cf/google/embeddinggemma-2';
export const EMBEDDING_DIMENSIONS = 512;
export const splitText = paragraphChunks;

export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  const result = await env.AI.run(EMBEDDING_MODEL, {
    input: texts, dimensions: EMBEDDING_DIMENSIONS
  }) as unknown as { data?: Array<{ embedding?: unknown }> };
  if (!Array.isArray(result.data) || result.data.length !== texts.length)
    throw new StorageError('EMBEDDING_FAILED');
  return result.data.map(item => {
    const vector = item?.embedding;
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS ||
        !vector.every(value => typeof value === 'number' && Number.isFinite(value)))
      throw new StorageError('EMBEDDING_FAILED');
    return vector as number[];
  });
}

type Job = {
  id: string; record_id: string; revision: number;
  generation: number; attempts: number; stage: string;
  indexed_revision: number | null; vector_generation: number | null;
};
const iso = () => new Date().toISOString();
const MIN_NEXT_JOB_BUDGET_MS = 20_000;
const EMBEDDING_BATCH_SIZE = 8;
// Keep D1 calls bounded per invocation, even for a document with hundreds of chunks.
const MAX_EMBEDDING_BATCHES = 12;
const VECTOR_BATCH_SIZE = 32;
// Actual Vectorize Worker getByIds API accepts at most 20 IDs.
const VECTOR_READ_BATCH_SIZE = 20;
const MAX_VECTOR_BATCHES = 8;
// Index propagation can take minutes during Vectorize backlog. Do not treat
// ordinary not-yet-readable uploads like five consecutive execution failures.
const MAX_VISIBILITY_ATTEMPTS = 15;
class IndexYield extends Error {}
const validVector=(value:unknown):value is number[]=>Array.isArray(value)&&
  value.length===EMBEDDING_DIMENSIONS&&value.every(x=>typeof x==='number'&&Number.isFinite(x));
export async function embeddingInputHash(input:string){
  return sha256(JSON.stringify([EMBEDDING_MODEL,EMBEDDING_DIMENSIONS,1,input]));
}
export async function cleanupIndexVectors(env: Env) {
  const rows = (await env.DB.prepare(
    `SELECT g.id,g.chunk_ids FROM index_vector_garbage g WHERE g.not_before<=?
      AND NOT EXISTS(SELECT 1 FROM index_upload_checkpoints p JOIN index_jobs j ON j.record_id=p.record_id
        WHERE p.plan_id=g.id AND p.generation=j.generation) LIMIT 10`
  ).bind(iso()).all<{ id: string; chunk_ids: string }>()).results;
  for (const row of rows) try {
    const ids = JSON.parse(row.chunk_ids) as string[];
    if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'))throw Error('Invalid index garbage manifest');
    // Protect published IDs even if a legacy or interrupted writer left a bad
    // garbage manifest. Generation-local IDs are never recycled.
    const live=(await env.DB.prepare(
      'SELECT chunk_id FROM search_chunks WHERE chunk_id IN (SELECT value FROM json_each(?))'
    ).bind(JSON.stringify(ids)).all<{chunk_id:string}>()).results;
    const liveIds=new Set(live.map(x=>x.chunk_id));
    const obsolete=ids.filter(id=>!liveIds.has(id));
    let pending=false;
    for (let i = 0; i < obsolete.length; i += VECTOR_READ_BATCH_SIZE){
      const batch=obsolete.slice(i,i+VECTOR_READ_BATCH_SIZE);
      await env.VECTORIZE.deleteByIds(batch);
      if((await env.VECTORIZE.getByIds(batch)).length)pending=true;
    }
    // Delete is asynchronous. Keep the durable responsibility until the IDs
    // are actually absent; late submissions are protected by the plan grace.
    if(pending){
      await env.DB.prepare('UPDATE index_vector_garbage SET chunk_ids=?,not_before=?,last_error=NULL WHERE id=?')
        .bind(JSON.stringify(obsolete),new Date(Date.now()+60_000).toISOString(),row.id).run();
    }else await env.DB.prepare('DELETE FROM index_vector_garbage WHERE id=?').bind(row.id).run();
  } catch (error) {
    await env.DB.prepare('UPDATE index_vector_garbage SET last_error=? WHERE id=?')
      .bind(String(error).slice(0, 800), row.id).run();
  }
}

export async function processIndexJobs(
  env: Env, limit = 3, recordId?: string, deadline = Date.now() + 75_000
) {
  const timestamp = iso();
  await env.DB.prepare(
    `UPDATE index_jobs SET state=CASE WHEN attempts>=5 THEN 'failed' ELSE 'retry' END,
    stage=CASE WHEN vector_generation=generation AND indexed_revision=revision
      THEN 'tagging' ELSE 'queued' END,
    lease_token=NULL,lease_expires_at=NULL,next_retry_at=CASE WHEN attempts>=5 THEN NULL ELSE ? END,
    last_error='Background execution timed out'
    WHERE state='running' AND lease_expires_at<?`
  ).bind(timestamp, timestamp).run();
  // Naming one record is an explicit request; only queue consumption pauses.
  const paused = !recordId && await indexQueuePaused(env);
  const jobs = (await env.DB.prepare(
    `SELECT id,record_id,revision,generation,attempts,stage,indexed_revision,vector_generation
     FROM index_jobs WHERE (state='pending' OR (state='retry' AND next_retry_at<=?))
     AND (? IS NULL OR record_id=?) AND (?=0 OR manual=1) ORDER BY COALESCE(started_at,updated_at,created_at),created_at LIMIT ?`
  ).bind(timestamp, recordId ?? null, recordId ?? null, Number(paused),
    Math.max(1, Math.min(10, limit))).all<Job>()).results;
  const results: Array<{ id: string; chunks?: number; skipped?: string; error?: string }> = [];
  for (const job of jobs) {
    if (Date.now() >= deadline ||
        (results.length > 0 && deadline - Date.now() < MIN_NEXT_JOB_BUDGET_MS)) break;
    const token = crypto.randomUUID(), start = Date.now();
    const lease = new Date(start + 90_000).toISOString();
    const claimed = await env.DB.prepare(
      `UPDATE index_jobs SET state='running',started_at=?,lease_token=?,lease_expires_at=?,
       attempts=attempts+1 WHERE id=? AND generation=? AND state IN ('pending','retry')`
    ).bind(iso(), token, lease, job.id, job.generation).run();
    if (!claimed.meta.changes) {
      results.push({ id: job.id, skipped: 'claimed_elsewhere' });
      continue;
    }
    let total = 0;
    let madeProgress = false;
    let expired = false;
    const budget = new AbortController();
    const checkBudget = () => {
      if (expired || Date.now() >= deadline) {
        expired = true;
        const error = Error('Index execution budget expired');
        budget.abort(error);
        throw error;
      }
    };
    const withinBudget = async <T>(work: () => Promise<T>): Promise<T> => {
      checkBudget();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => {
                expired = true;
                const error = Error('Index execution budget expired');
                budget.abort(error);
                reject(error);
              },
              Math.max(1, deadline - Date.now())
            );
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const guardCondition =
      `EXISTS(SELECT 1 FROM index_jobs WHERE id=? AND generation=? AND lease_token=?
        AND lease_expires_at>? AND state='running')
       AND EXISTS(SELECT 1 FROM records r JOIN record_contents c ON c.record_id=r.id
        WHERE r.id=? AND r.name=? AND c.revision=?)`;
    const guardArgs = (name: string) => [
      job.id, job.generation, token, iso(), job.record_id, name, job.revision
    ];
    const progress = async (stage: string, completed: number) => {
      checkBudget();
      const result = await env.DB.prepare(
        `UPDATE index_jobs SET stage=?,completed_chunks=?,total_chunks=?
         WHERE id=? AND generation=? AND lease_token=? AND state='running'`
      ).bind(stage, completed, total, job.id, job.generation, token).run();
      if (!result.meta.changes) throw new StorageError('INDEX_SUPERSEDED');
    };
    try {
      const record = await env.DB.prepare(
        `SELECT r.id,r.name,r.status,c.content,c.revision FROM records r
         JOIN record_contents c ON c.record_id=r.id WHERE r.id=?`
      ).bind(job.record_id).first<{
        id: string; name: string; status: string; content: string; revision: number;
      }>();
      if (!record || record.revision !== job.revision)
        throw new StorageError('INDEX_SUPERSEDED');
      const reuse = job.vector_generation === job.generation &&
        job.indexed_revision === job.revision && job.stage === 'tagging';
      let vectors: number[][] = [];
      if (reuse) {
        const rows = (await env.DB.prepare(
          `SELECT chunk_id AS id FROM search_chunks WHERE record_id=? AND revision=?
           ORDER BY chunk_index`
        ).bind(job.record_id, job.revision).all<{ id: string }>()).results;
        total = rows.length;
        // Tag classification uses a bounded leading sample, not every vector.
        const sample=await autoTaggingEnabled(env)?rows.slice(0,3):[];
        const stored = sample.length ? await withinBudget(() => env.VECTORIZE.getByIds(sample.map(row => row.id))) : [];
        const byId = new Map(stored.map(row => [row.id, row]));
        if (stored.length !== sample.length || sample.some(row => !validVector(Array.from(byId.get(row.id)?.values??[]))))
          throw new StorageError('INDEX_VECTORS_PENDING');
        vectors = sample.map(row => Array.from(byId.get(row.id)!.values) as number[]);
      } else {
        const oldRows = (await env.DB.prepare(
          'SELECT chunk_id,embedding_hash FROM search_chunks WHERE record_id=?'
        ).bind(record.id).all<{chunk_id:string;embedding_hash:string|null}>()).results;
        const old=oldRows.map(row=>row.chunk_id);
        const spans = record.status === 'archived'
          ? [] : paragraphChunkSpans(record.name + '\n' + record.content);
        const chunks = spans.map(span=>span.text);
        const bodyOffset=record.name.length+1;
        total = chunks.length;
        const inputs=chunks.map(chunk=>'title: '+record.name.replace(/\.md$/i,'')+' | text: '+chunk);
        const hashes=await Promise.all(inputs.map(embeddingInputHash));
        const byHash=new Map<string,number[]>();
        const previous=new Map<string,string>();
        for(const row of oldRows)if(row.embedding_hash)previous.set(row.embedding_hash,row.chunk_id);
        // Remove superseded checkpoints only under the current job's lease.
        await tagBatch(env,[
          tagGuard(env,guardCondition,guardArgs(record.name)),
          env.DB.prepare('DELETE FROM index_embedding_checkpoints WHERE record_id=? AND generation<>?').bind(record.id,job.generation),
          env.DB.prepare('DELETE FROM index_upload_checkpoints WHERE record_id=? AND generation<>?').bind(record.id,job.generation)
        ]);
        const staged=(await env.DB.prepare(
          'SELECT embedding_hash,vector FROM index_embedding_checkpoints WHERE record_id=? AND generation=?'
        ).bind(record.id,job.generation).all<{embedding_hash:string;vector:string}>()).results;
        for(const row of staged){
          try{const vector:unknown=JSON.parse(row.vector);if(validVector(vector))byHash.set(row.embedding_hash,vector);}catch{/* Recompute corrupt temporary data. */}
        }
        let completed=hashes.filter(hash=>byHash.has(hash)).length;
        await progress('embedding',completed);
        const missing=[...new Map(hashes.map((hash,i)=>[hash,inputs[i]!])).entries()].filter(([hash])=>!byHash.has(hash));
        let batchCount=0;
        for(let i=0;i<missing.length;i+=EMBEDDING_BATCH_SIZE){
          if(batchCount>=MAX_EMBEDDING_BATCHES||(batchCount>0&&deadline-Date.now()<1500))
            throw new IndexYield('Embedding checkpoint saved; continuation required');
          checkBudget();
          const batch=missing.slice(i,i+EMBEDDING_BATCH_SIZE);
          const reusable=batch.filter(([hash])=>previous.has(hash));
          if(reusable.length){
            try{
              const stored=await withinBudget(()=>env.VECTORIZE.getByIds(reusable.map(([hash])=>previous.get(hash)!)));
              const values=new Map(stored.map(row=>[row.id,Array.from(row.values??[])]));
              for(const [hash] of reusable){
                const vector=values.get(previous.get(hash)!);
                if(validVector(vector))byHash.set(hash,vector);
              }
            }catch(error){if(expired)throw error;/* Missing old values are safe to recompute. */}
          }
          const fresh=batch.filter(([hash])=>!byHash.has(hash));
          if(fresh.length){
            const computed=await withinBudget(()=>embed(env,fresh.map(([,input])=>input)));
            for(const [j,[hash]] of fresh.entries())byHash.set(hash,computed[j]!);
          }
          checkBudget();
          completed=hashes.filter(hash=>byHash.has(hash)).length;
          await tagBatch(env,[
            tagGuard(env,guardCondition,guardArgs(record.name)),
            ...batch.map(([hash])=>env.DB.prepare(
              'INSERT INTO index_embedding_checkpoints(record_id,generation,embedding_hash,vector) VALUES(?,?,?,?) ON CONFLICT(record_id,generation,embedding_hash) DO UPDATE SET vector=excluded.vector'
            ).bind(record.id,job.generation,hash,JSON.stringify(byHash.get(hash)!))),
            env.DB.prepare('UPDATE index_jobs SET stage=?,completed_chunks=?,total_chunks=? WHERE id=? AND generation=? AND lease_token=?')
              .bind('embedding',completed,total,job.id,job.generation,token)
          ]);
          madeProgress=true;
          batchCount++;
        }
        if(batchCount>=MAX_EMBEDDING_BATCHES&&total>96)throw new IndexYield('Embedding materialized; continuation required');
        vectors=hashes.map(hash=>byHash.get(hash)!);
        let uploadPlan=await env.DB.prepare(
          'SELECT plan_id,prefix,total,uploaded,verified FROM index_upload_checkpoints WHERE record_id=? AND generation=?'
        ).bind(record.id,job.generation).first<{plan_id:string;prefix:string;total:number;uploaded:number;verified:number}>();
        if(!uploadPlan){
          const prefix=(await sha256(record.id+':'+job.generation+':'+token)).slice(0,40);
          uploadPlan={plan_id:token,prefix,total,uploaded:0,verified:0};
          const plannedIds=chunks.map((_,i)=>prefix+':'+i);
          await tagBatch(env,[
            tagGuard(env,guardCondition,guardArgs(record.name)),
            env.DB.prepare('INSERT INTO index_upload_checkpoints(record_id,generation,plan_id,prefix,total) VALUES(?,?,?,?,?)')
              .bind(record.id,job.generation,token,prefix,total),
            ...(plannedIds.length?[env.DB.prepare('INSERT INTO index_vector_garbage(id,chunk_ids,not_before) VALUES(?,?,?)')
              .bind(token,JSON.stringify(plannedIds),new Date(start+3_600_000).toISOString())]:[])
          ]);
        }
        if(uploadPlan.total!==total)throw new StorageError('INDEX_SUPERSEDED');
        const activePlan=uploadPlan;
        const ids=chunks.map((_,i)=>activePlan.prefix+':'+i);
        const saveWatermark=async (column:'uploaded'|'verified',count:number)=>{
          checkBudget();
          await tagBatch(env,[
            tagGuard(env,guardCondition,guardArgs(record.name)),
            env.DB.prepare('UPDATE index_upload_checkpoints SET '+column+'=? WHERE record_id=? AND generation=? AND plan_id=?')
              .bind(count,record.id,job.generation,activePlan.plan_id),
            env.DB.prepare('UPDATE index_jobs SET stage=?,completed_chunks=?,total_chunks=? WHERE id=? AND generation=? AND lease_token=?')
              .bind(column==='uploaded'?'uploading':'verifying',count,total,job.id,job.generation,token)
          ]);
          madeProgress=true;
        };
        const upload = async () => {
          await progress('uploading',activePlan.uploaded);
          let vectorBatches=0;
          const nextBatch=()=>{
            if(vectorBatches>=MAX_VECTOR_BATCHES||(vectorBatches>0&&ids.length>VECTOR_BATCH_SIZE&&deadline-Date.now()<1500))
              throw new IndexYield('Vector checkpoint saved; continuation required');
            checkBudget();vectorBatches++;
          };
          for(let i=activePlan.uploaded;i<ids.length;i+=VECTOR_BATCH_SIZE){
            nextBatch();
            await tagBatch(env,[
              tagGuard(env,guardCondition,guardArgs(record.name)),
              env.DB.prepare('UPDATE index_vector_garbage SET not_before=? WHERE id=?')
                .bind(new Date(Date.now()+3_600_000).toISOString(),activePlan.plan_id)
            ]);
            await withinBudget(()=>env.VECTORIZE.upsert(ids.slice(i,i+VECTOR_BATCH_SIZE).map((id,j)=>({
              id,values:vectors[i+j]!,
              metadata:{record_id:record.id,revision:record.revision,chunk_index:i+j}
            }))));
            await saveWatermark('uploaded',Math.min(i+VECTOR_BATCH_SIZE,total));
          }
          await progress('verifying',activePlan.verified);
          for(let i=activePlan.verified;i<ids.length;i+=VECTOR_READ_BATCH_SIZE){
            nextBatch();
            const expected=ids.slice(i,i+VECTOR_READ_BATCH_SIZE);
            const stored=await withinBudget(()=>env.VECTORIZE.getByIds(expected));
            const byId=new Map(stored.map(item=>[item.id,item]));
            if(expected.some((id,j)=>{
              const item=byId.get(id);
              return !item||!validVector(Array.from(item.values??[]))||
                (item.metadata!=null&&(item.metadata.record_id!==record.id||
                  Number(item.metadata.revision)!==record.revision||Number(item.metadata.chunk_index)!==i+j));
            }))throw new StorageError('INDEX_VECTORS_PENDING');
            await saveWatermark('verified',Math.min(i+VECTOR_READ_BATCH_SIZE,total));
          }
          checkBudget();
          const statements = [
            tagGuard(env, guardCondition, guardArgs(record.name)),
            env.DB.prepare('DELETE FROM search_chunks WHERE record_id=?').bind(record.id)
          ];
          for (let i = 0; i < chunks.length; i++)
            statements.push(env.DB.prepare(
              'INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end,embedding_hash) VALUES(?,?,?,?,?,?,?,?)'
            ).bind(ids[i], record.id, record.revision, i, chunks[i],
              Math.max(0,spans[i]!.start-bodyOffset),Math.max(0,spans[i]!.end-bodyOffset),hashes[i]));
          if (old.length) statements.push(env.DB.prepare(
            'INSERT INTO index_vector_garbage(id,chunk_ids,not_before) VALUES(?,?,?)'
          ).bind(token + '-old', JSON.stringify(old), iso()));
          if (ids.length) statements.push(
            env.DB.prepare('DELETE FROM index_vector_garbage WHERE id=?').bind(activePlan.plan_id)
          );
          statements.push(env.DB.prepare(
            'DELETE FROM index_embedding_checkpoints WHERE record_id=? AND generation=?'
          ).bind(record.id,job.generation));
          statements.push(env.DB.prepare(
            'DELETE FROM index_upload_checkpoints WHERE record_id=? AND generation=?'
          ).bind(record.id,job.generation));
          statements.push(env.DB.prepare(
            `UPDATE index_jobs SET stage='tagging',indexed_revision=?,
             vector_generation=?,completed_chunks=?,total_chunks=? WHERE id=? AND lease_token=?`
          ).bind(record.revision, job.generation, total, total, job.id, token));
          await tagBatch(env, statements);
        };
        // Publish the semantic index independently before preparing tags.
        // A tag failure retains the existing tagging retry stage.
        await upload();
        const plan=record.status==='archived'?null:
          await withinBudget(()=>prepareDocumentTags(env,record.id,vectors,{},budget.signal));
        checkBudget();
        await completeIndex(env, job, token, record.name, guardCondition, guardArgs, plan);
        await logRun(env, token, job, 'done', total, Date.now() - start, null);
        results.push({ id: job.id, chunks: total });
        continue;
      }
      // Retry after a successful upload: reuse persisted vectors, skip Embedding.
      const plan = record.status === 'archived'
        ? null : await withinBudget(() => prepareDocumentTags(env, record.id, vectors, {}, budget.signal));
      checkBudget();
      await completeIndex(env, job, token, record.name, guardCondition, guardArgs, plan);
      await logRun(env, token, job, 'done', total, Date.now() - start, null);
      results.push({ id: job.id, chunks: total });
    } catch (error) {
      if(error instanceof IndexYield){
        await env.DB.prepare(
          `UPDATE index_jobs SET state='pending',attempts=0,last_error=NULL,next_retry_at=NULL,
           lease_token=NULL,lease_expires_at=NULL WHERE id=? AND lease_token=?`
        ).bind(job.id,token).run();
        results.push({id:job.id,skipped:'yielded'});
        continue;
      }
      const superseded = error instanceof StorageError &&
        (error.code === 'INDEX_SUPERSEDED' || error.code === 'METADATA_CONFLICT');
      const message = error instanceof Error ? error.message : String(error);
      const waitingForVisibility=error instanceof StorageError&&error.code==='INDEX_VECTORS_PENDING';
      const maxAttempts=waitingForVisibility?MAX_VISIBILITY_ATTEMPTS:5;
      const delaySeconds=waitingForVisibility
        ? Math.min(60,15*2**Math.min(2,madeProgress?0:job.attempts))
        : Math.min(3600,30*2**(madeProgress?0:job.attempts));
      await env.DB.prepare(
        `UPDATE index_jobs SET
         state=CASE WHEN generation<>? THEN 'pending'
           WHEN ?=0 AND attempts>=? THEN 'failed' ELSE 'retry' END,
         attempts=CASE WHEN generation<>? THEN 0 WHEN ?=1 THEN 1 ELSE attempts END,
         stage=CASE WHEN generation=? AND vector_generation=generation
           AND indexed_revision=revision THEN 'tagging' ELSE 'queued' END,
         next_retry_at=CASE WHEN generation<>? OR (?=0 AND attempts>=?) THEN NULL ELSE ? END,
         last_error=?,lease_token=NULL,lease_expires_at=NULL WHERE id=? AND lease_token=?`
      ).bind(job.generation, Number(madeProgress), maxAttempts, job.generation, Number(madeProgress), job.generation, job.generation, Number(madeProgress), maxAttempts,
        new Date(Date.now()+delaySeconds*1000).toISOString(),
        superseded ? null : message.slice(0, 800), job.id, token).run();
      await logRun(env, token, job, superseded ? 'superseded' : 'failed',
        total, Date.now() - start, superseded ? null : message.slice(0, 800));
      results.push({ id: job.id, ...(superseded ?
        { skipped: 'superseded' } : { error: message }) });
    }
  }
  return { processed: results.length, results, ...(paused ? { paused } : {}) };
}

async function completeIndex(
  env: Env, job: Job, token: string, name: string,
  guardCondition: string, guardArgs: (name: string) => unknown[],
  plan: Awaited<ReturnType<typeof prepareDocumentTags>> | null
) {
  const writes = [
    tagGuard(env, guardCondition +
      ` AND EXISTS(SELECT 1 FROM index_jobs WHERE id=? AND vector_generation=?
         AND stage='tagging' AND indexed_revision=?)`,
      [...guardArgs(name), job.id, job.generation, job.revision]),
    ...(plan?.guards ?? []),
    ...(plan?.statements ?? []),
    env.DB.prepare(
      `UPDATE index_jobs SET state='done',stage='completed',
       finished_at=?,last_error=NULL,lease_token=NULL,lease_expires_at=NULL
       WHERE id=? AND generation=? AND lease_token=?`
    ).bind(iso(), job.id, job.generation, token)
  ];
  await tagBatch(env, writes);
}

async function logRun(
  env: Env, id: string, job: Job, outcome: string,
  chunks: number, duration: number, error: string | null
) {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO index_runs
     (id,record_id,revision,outcome,chunks,duration_ms,created_at,error)
     VALUES(?,?,?,?,?,?,?,?)`
  ).bind(id, job.record_id, job.revision, outcome, chunks, duration, iso(), error).run();
}

export async function drainIndexJobs(env: Env) {
  if (env.INDEX_BACKGROUND_ENABLED === 'false') return;
  const deadline = Date.now() + 24_000;
  do {
    const result = await processIndexJobs(env, 1, undefined, deadline);
    if (!result.processed) break;
  } while (deadline - Date.now() >= MIN_NEXT_JOB_BUDGET_MS);
}
