import type {Env} from './types.js';
import {paragraphChunkPage,paragraphChunkSpans} from './search-ranking.js';
import {lexicalProjection} from './search-lexical-tokens.js';

const PROJECTION=1;
const CHUNKS_PER_BATCH=12;
const CHUNK_CHARS=1200;
const WINDOW_CODEPOINTS=(CHUNKS_PER_BATCH+1)*CHUNK_CHARS+8;
const TRIM_CHARS='\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const MAX_GARBAGE=24;
const guard=`SELECT 1 FROM search_lexical_jobs j
  JOIN records r ON r.id=j.record_id JOIN record_contents c ON c.record_id=r.id
  WHERE j.record_id=? AND j.generation=? AND j.next_ordinal=? AND j.projection=${PROJECTION}
    AND j.revision=c.revision AND j.name=r.name AND r.status<>'archived'`;
const now=()=>new Date().toISOString();

type Job={record_id:string;name:string;revision:number;generation:string;next_ordinal:number;attempts:number;content:string;
  legacy:number;has_nul:number;point:number;utf16:number;tail:number};

function lexicalBatch(job:Job){
 const prefix=job.name.length+1;
 if(job.legacy){
  // A partially processed pre-0048 generation has no persisted cursor.
  // Recover its exact prior boundary from the unchanged projection once.
  const page=paragraphChunkSpans(job.name+'\n'+job.content,CHUNK_CHARS,job.next_ordinal+CHUNKS_PER_BATCH+1).slice(job.next_ordinal);
  const following=page[CHUNKS_PER_BATCH];
  const next=following?Math.max(0,following.start-prefix):null;
  return {
   chunks:page.slice(0,CHUNKS_PER_BATCH).map(span=>({
    start:Math.max(0,span.start-prefix),end:Math.max(0,span.end-prefix),
    text:job.content.slice(Math.max(0,span.start-prefix),Math.max(0,span.end-prefix)),
   })),
   next,nextPoint:next===null?0:Array.from(job.content.slice(0,next)).length,
  };
 }
 const initial=job.next_ordinal===0;
 const hasSuffix=!job.has_nul&&job.point+WINDOW_CODEPOINTS<job.tail;
 const body=job.has_nul?job.content.slice(job.utf16).trimEnd():job.content;
 const projected=initial?(body?job.name+'\n'+body:job.name.trimEnd()):body;
 const source=initial?projected.trimStart():projected;
 const skipped=projected.length-source.length;
 const origin=initial?skipped-prefix:job.utf16;
 const page=paragraphChunkPage(source,CHUNK_CHARS,CHUNKS_PER_BATCH,hasSuffix);
 const chunks=page.chunks.map(span=>({
  start:Math.max(0,origin+span.start),end:Math.max(0,origin+span.end),
  text:span.text.slice(Math.max(0,-origin-span.start)),
 }));
 const next=page.next===null?null:origin+page.next;
 if(next!==null && (next<=job.utf16||chunks.length!==CHUNKS_PER_BATCH))throw new Error('Invalid lexical resume window');
 const nextPoint=next===null?0:job.point+Array.from(body.slice(0,next-job.utf16)).length;
 return {chunks,next,nextPoint};
}
export async function lexicalIndexDue(env:Env){
  return Boolean(await env.DB.prepare(
    'SELECT 1 FROM search_lexical_jobs WHERE attempts<5 AND retry_at<=? LIMIT 1'
  ).bind(now()).first());
}

export async function processLexicalIndex(env:Env,batches=1){
  let advanced=0,published=0,failures=0,sourceCodeUnits=0,legacyRecoveries=0;
  for(let i=0;i<Math.min(3,Math.max(1,batches));i++){
    const job=await env.DB.prepare(
      `WITH ready AS MATERIALIZED (
        SELECT j.record_id,j.name,j.revision,j.generation,j.next_ordinal,j.attempts,
          j.resume_codepoint,j.resume_utf16,j.resume_tail,
          j.next_ordinal>0 AND j.resume_generation IS j.generation AS resumed
        FROM search_lexical_jobs j JOIN records r ON r.id=j.record_id JOIN record_contents c ON c.record_id=r.id
        WHERE j.retry_at<=? AND j.attempts<5 AND j.name=r.name AND j.revision=c.revision AND r.status<>'archived'
        ORDER BY j.retry_at,j.record_id LIMIT 1
      ), window AS MATERIALIZED (
        SELECT j.*,j.next_ordinal>0 AND NOT resumed AS legacy,
          CASE WHEN resumed THEN resume_codepoint ELSE 0 END AS point,
          CASE WHEN resumed THEN resume_utf16 ELSE 0 END AS utf16,
          instr(c.content,char(0))>0 AS has_nul,
          CASE WHEN resumed THEN resume_tail ELSE length(rtrim(c.content,?)) END AS tail
        FROM ready j JOIN record_contents c ON c.record_id=j.record_id
      )
      SELECT j.*,CASE WHEN legacy OR has_nul THEN c.content
        ELSE substr(c.content,point+1,min(?,tail-point)) END AS content
      FROM window j JOIN record_contents c ON c.record_id=j.record_id`
    ).bind(now(),TRIM_CHARS,WINDOW_CODEPOINTS).first<Job>();
    if(!job)break;
    const args=[job.record_id,job.generation,job.next_ordinal];
    try{
      sourceCodeUnits+=job.content.length;
      if(job.legacy)legacyRecoveries++;
      const {chunks,next,nextPoint}=lexicalBatch(job);
      const statements:D1PreparedStatement[]=[];
      for(const [index,span] of chunks.entries()){
        const ordinal=job.next_ordinal+index;
        statements.push(
          env.DB.prepare(`INSERT INTO search_lexical_chunks(record_id,generation,ordinal,source_start,source_end)
             SELECT ?,?,?,?,? WHERE EXISTS (${guard}) ON CONFLICT(generation,ordinal) DO NOTHING`)
            .bind(job.record_id,job.generation,ordinal,span.start,span.end,...args),
          env.DB.prepare(`INSERT OR REPLACE INTO search_lexical_fts(rowid,title,body)
             SELECT l.id,?,? FROM search_lexical_chunks l WHERE l.generation=? AND l.ordinal=? AND EXISTS (${guard})`)
            .bind(ordinal===0?lexicalProjection(job.name):'',lexicalProjection(span.text),job.generation,ordinal,...args)
        );
      }
      const complete=next===null;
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
        statements.push(env.DB.prepare(`UPDATE search_lexical_jobs SET next_ordinal=?,attempts=0,error=NULL,retry_at=?,
          resume_generation=generation,resume_codepoint=?,resume_utf16=?,resume_tail=?
          WHERE record_id=? AND generation=? AND next_ordinal=?`)
          .bind(job.next_ordinal+chunks.length,now(),nextPoint,next,job.tail,...args));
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
  return {advanced,published,failures,sourceCodeUnits,legacyRecoveries};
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
