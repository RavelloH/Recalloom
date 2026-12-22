import type {Env} from './types.js';
import {semanticNeighbours} from './tags/engine.js';

const KEPT=8;
const CONCURRENCY=4;

/** Indexed, active documents whose stored neighbours are missing or older than their index. */
export const STALE_NEIGHBORS_FROM=`FROM search_chunks s
 JOIN records r ON r.id=s.record_id
 JOIN record_contents c ON c.record_id=s.record_id AND c.revision=s.revision
 LEFT JOIN record_neighbor_state n ON n.record_id=s.record_id
 WHERE s.chunk_index=0 AND r.status!='archived' AND (n.record_id IS NULL OR n.chunk_id<>s.chunk_id)`;

function saveState(env:Env,id:string,chunkId:string){
 return env.DB.prepare(
  `INSERT INTO record_neighbor_state(record_id,chunk_id,computed_at) SELECT id,?,? FROM records WHERE id=?
   ON CONFLICT(record_id) DO UPDATE SET chunk_id=excluded.chunk_id,computed_at=excluded.computed_at`
 ).bind(chunkId,new Date().toISOString(),id);
}

async function refreshOne(env:Env,id:string,chunkId:string):Promise<boolean>{
 const chunks=(await env.DB.prepare(
  `SELECT s.chunk_id AS id FROM search_chunks s
   JOIN record_contents c ON c.record_id=s.record_id AND c.revision=s.revision
   WHERE s.record_id=? ORDER BY s.chunk_index LIMIT 3`
 ).bind(id).all<{id:string}>()).results;
 const stored=await env.VECTORIZE.getByIds(chunks.map(chunk=>chunk.id));
 if(stored.length!==chunks.length||stored.some(vector=>!vector.values?.length)){
  // Still stale, but moved to the back so it cannot block the sweep.
  await saveState(env,id,'').run();
  return false;
 }
 const {current}=await semanticNeighbours(env,id,stored.map(vector=>Array.from(vector.values!) as number[]),false);
 const found=JSON.stringify(current),kept=JSON.stringify(current.slice(0,KEPT));
 await env.DB.batch([
  env.DB.prepare('DELETE FROM record_neighbors WHERE record_id=?').bind(id),
  // Rows pointing here were scored against the previous content.
  env.DB.prepare(
   `DELETE FROM record_neighbors WHERE related_id=?
    AND record_id NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?))`
  ).bind(id,found),
  env.DB.prepare(
   `UPDATE record_neighbors SET score=(SELECT json_extract(value,'$.score') FROM json_each(?)
     WHERE json_extract(value,'$.id')=record_neighbors.record_id) WHERE related_id=?`
  ).bind(found,id),
  env.DB.prepare(
   `INSERT INTO record_neighbors(record_id,related_id,score)
    SELECT source.id,target.id,json_extract(hit.value,'$.score') FROM json_each(?) hit
    JOIN records target ON target.id=json_extract(hit.value,'$.id')
    JOIN records source ON source.id=?`
  ).bind(kept,id),
  saveState(env,id,chunkId)
 ]);
 return true;
}

/** One path for both backfill and newly indexed documents. Vector reads only, no AI calls. */
export async function refreshNeighbors(env:Env,limit=40,deadline=Date.now()+20_000){
 if(env.INDEX_BACKGROUND_ENABLED==='false')return {processed:0};
 const stale=(await env.DB.prepare(
  'SELECT s.record_id AS id,s.chunk_id AS chunkId '+STALE_NEIGHBORS_FROM+
  " ORDER BY COALESCE(n.computed_at,''),s.record_id LIMIT ?"
 ).bind(limit).all<{id:string;chunkId:string}>()).results;
 let processed=0;
 for(let start=0;start<stale.length&&Date.now()<deadline;start+=CONCURRENCY){
  const results=await Promise.allSettled(stale.slice(start,start+CONCURRENCY).map(row=>refreshOne(env,row.id,row.chunkId)));
  processed+=results.filter(result=>result.status==='fulfilled'&&result.value).length;
  const failed=results.find(result=>result.status==='rejected');
  // An unavailable index fails for every document; the next run retries.
  if(failed){console.warn('Recalloom neighbour refresh stopped',String(failed.reason).slice(0,200));break;}
 }
 return {processed};
}
