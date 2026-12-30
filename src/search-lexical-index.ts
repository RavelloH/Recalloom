import type {Env} from './types.js';
import {paragraphChunkSpans} from './search-ranking.js';
import {lexicalProjection} from './search-lexical-tokens.js';

const PROJECTION=1;
const CHUNKS_PER_BATCH=12;
const MAX_GARBAGE=24;
const guard=`SELECT 1 FROM search_lexical_jobs j
  JOIN records r ON r.id=j.record_id JOIN record_contents c ON c.record_id=r.id
  WHERE j.record_id=? AND j.generation=? AND j.next_ordinal=? AND j.projection=${PROJECTION}
    AND j.revision=c.revision AND j.name=r.name AND r.status<>'archived'`;
const now=()=>new Date().toISOString();

type Job={record_id:string;name:string;revision:number;generation:string;next_ordinal:number;attempts:number;content:string};
export async function lexicalIndexDue(env:Env){
  return Boolean(await env.DB.prepare(
    'SELECT 1 FROM search_lexical_jobs WHERE attempts<5 AND retry_at<=? LIMIT 1'
  ).bind(now()).first());
}

export async function processLexicalIndex(env:Env,batches=1){
  let advanced=0,published=0,failures=0;
  for(let i=0;i<Math.min(3,Math.max(1,batches));i++){
    const job=await env.DB.prepare(
      `SELECT j.record_id,j.name,j.revision,j.generation,j.next_ordinal,j.attempts,c.content FROM search_lexical_jobs j
        JOIN records r ON r.id=j.record_id JOIN record_contents c ON c.record_id=r.id
        WHERE j.retry_at<=? AND j.attempts<5 AND j.name=r.name AND j.revision=c.revision AND r.status<>'archived'
        ORDER BY j.retry_at,j.record_id LIMIT 1`
    ).bind(now()).first<Job>();
    if(!job)break;
    const args=[job.record_id,job.generation,job.next_ordinal];
    try{
      const prefix=job.name.length+1;
      const source=job.name+'\n'+job.content;
      const page=paragraphChunkSpans(source,1200,job.next_ordinal+CHUNKS_PER_BATCH+1)
        .slice(job.next_ordinal);
      const slice=page.slice(0,CHUNKS_PER_BATCH);
      const statements:D1PreparedStatement[]=[];
      for(const [index,span] of slice.entries()){
        const ordinal=job.next_ordinal+index;
        const start=Math.max(0,span.start-prefix),end=Math.max(0,span.end-prefix);
        statements.push(
          env.DB.prepare(`INSERT INTO search_lexical_chunks(record_id,generation,ordinal,source_start,source_end)
             SELECT ?,?,?,?,? WHERE EXISTS (${guard}) ON CONFLICT(generation,ordinal) DO NOTHING`)
            .bind(job.record_id,job.generation,ordinal,start,end,...args),
          env.DB.prepare(`INSERT OR REPLACE INTO search_lexical_fts(rowid,title,body)
             SELECT l.id,?,? FROM search_lexical_chunks l WHERE l.generation=? AND l.ordinal=? AND EXISTS (${guard})`)
            .bind(ordinal===0?lexicalProjection(job.name):'',lexicalProjection(job.content.slice(start,end)),job.generation,ordinal,...args)
        );
      }
      const complete=page.length<=CHUNKS_PER_BATCH;
      if(complete){
        statements.push(
          env.DB.prepare(`INSERT INTO search_lexical_publications(record_id,revision,name,generation,projection)
            SELECT ?,?,?,?,? WHERE EXISTS (${guard})
            ON CONFLICT(record_id) DO UPDATE SET revision=excluded.revision,name=excluded.name,
              generation=excluded.generation,projection=excluded.projection`)
            .bind(job.record_id,job.revision,job.name,job.generation,PROJECTION,...args),
          env.DB.prepare('DELETE FROM search_lexical_jobs WHERE record_id=? AND generation=? AND next_ordinal=?')
            .bind(...args),
        );
      }else{
        statements.push(env.DB.prepare(`UPDATE search_lexical_jobs SET next_ordinal=?,attempts=0,error=NULL,retry_at=?
          WHERE record_id=? AND generation=? AND next_ordinal=?`)
          .bind(job.next_ordinal+slice.length,now(),...args));
      }
      const result=await env.DB.batch(statements);
      if(result.at(-1)?.meta.changes){
        advanced++;
        if(complete)published++;
      }
    }catch(error){
      const message=(error instanceof Error?error.message:String(error)).slice(0,300);
      const retry=new Date(Date.now()+Math.min(3600,15*2**job.attempts)*1000).toISOString();
      await env.DB.prepare(`UPDATE search_lexical_jobs SET attempts=attempts+1,error=?,retry_at=?
        WHERE record_id=? AND generation=? AND next_ordinal=? AND attempts=?`)
        .bind(message,retry,...args,job.attempts).run();
      failures++;
    }
  }
  return {advanced,published,failures};
}

export async function retireLexicalChunks(env:Env){
  const retired=await env.DB.prepare('SELECT generation FROM search_lexical_retired ORDER BY generation LIMIT 1').first<{generation:string}>();
  if(!retired)return 0;
  const eligible=`SELECT l.id FROM search_lexical_chunks l WHERE l.generation=?
    AND NOT EXISTS (SELECT 1 FROM search_lexical_publications p WHERE p.generation=l.generation)
    AND NOT EXISTS (SELECT 1 FROM search_lexical_jobs j WHERE j.generation=l.generation)
    ORDER BY l.ordinal LIMIT ${MAX_GARBAGE}`;
  const result=await env.DB.batch([
    env.DB.prepare('DELETE FROM search_lexical_fts WHERE rowid IN ('+eligible+')').bind(retired.generation),
    env.DB.prepare('DELETE FROM search_lexical_chunks WHERE id IN ('+eligible+')').bind(retired.generation),
    env.DB.prepare(`DELETE FROM search_lexical_retired WHERE generation=? AND NOT EXISTS
      (SELECT 1 FROM search_lexical_chunks l WHERE l.generation=?)`).bind(retired.generation,retired.generation),
  ]);
  return result[1]?.meta.changes??0;
}

type Backfill={cursor:string;complete:number;rebuild:number};
export async function enqueueLexicalBackfill(env:Env,limit=20,rebuild=false){
  if(rebuild)await env.DB.prepare('UPDATE search_lexical_backfill SET cursor=\'\',complete=0,rebuild=1 WHERE id=1 AND complete=1').run();
  const state=(await env.DB.prepare('SELECT cursor,complete,rebuild FROM search_lexical_backfill WHERE id=1').first<Backfill>())!;
  if(state.complete)return {enqueued:0,complete:true};
  const size=Math.max(1,Math.min(30,Math.floor(limit)));
  const page=(await env.DB.prepare('SELECT id FROM records WHERE id>? ORDER BY id LIMIT ?').bind(state.cursor,size)
    .all<{id:string}>()).results;
  const last=page.at(-1)?.id??state.cursor;
  const complete=page.length<size;
  const statements=await env.DB.batch([
    env.DB.prepare(`INSERT INTO search_lexical_jobs(record_id,revision,name,generation,projection)
      SELECT r.id,c.revision,r.name,lower(hex(randomblob(16))),? FROM records r
      JOIN record_contents c ON c.record_id=r.id WHERE r.id>? AND r.id<=? AND r.status<>'archived'
        AND EXISTS(SELECT 1 FROM search_lexical_backfill WHERE id=1 AND cursor=? AND complete=0)
        AND (?=1 OR NOT EXISTS(SELECT 1 FROM search_lexical_publications p WHERE p.record_id=r.id
          AND p.revision=c.revision AND p.name=r.name AND p.projection=?))
      ON CONFLICT(record_id) DO NOTHING`).bind(PROJECTION,state.cursor,last,state.cursor,state.rebuild,PROJECTION),
    env.DB.prepare('UPDATE search_lexical_backfill SET cursor=?,complete=? WHERE id=1 AND cursor=? AND complete=0')
      .bind(last,Number(complete),state.cursor),
  ]);
  return {enqueued:statements[0]?.meta.changes??0,complete:Boolean(complete && statements[1]?.meta.changes)};
}

export async function retryLexicalIndex(env:Env,recordId:string){
  const result=await env.DB.prepare(`UPDATE search_lexical_jobs SET attempts=0,retry_at='',error=NULL
    WHERE record_id=? AND attempts>0`).bind(recordId).run();
  return {queued:Boolean(result.meta.changes)};
}

export async function lexicalIndexDiagnostics(env:Env){
  const [queue,backfill,coverage]=await env.DB.batch([
    env.DB.prepare(`SELECT count(*) AS pending,
      count(*) FILTER (WHERE attempts>=5) AS failed,
      max(error) AS sample_error FROM search_lexical_jobs`),
    env.DB.prepare('SELECT cursor,complete,rebuild FROM search_lexical_backfill WHERE id=1'),
    env.DB.prepare(`SELECT count(*) AS records,
      count(p.record_id) AS published FROM records r JOIN record_contents c ON c.record_id=r.id
      LEFT JOIN search_lexical_publications p ON p.record_id=r.id AND p.revision=c.revision AND p.name=r.name
      AND p.projection=${PROJECTION} WHERE r.status<>'archived'`),
  ]);
  return {projection:PROJECTION,queue:queue?.results[0],backfill:backfill?.results[0],coverage:coverage?.results[0]};
}
