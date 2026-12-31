import type {Env} from './types.js';
import type {SearchCandidate} from './search-passage.js';
import {lexicalMatch} from './search-lexical-tokens.js';

type LexicalRow={
  id:string;name:string;kind:string;status:string;revision:number;
  ordinal:number;source_start:number;source_end:number;rawScore:number;may_lag:number;raw_count?:number;
};

const publicationJoins=`JOIN search_lexical_publications p ON p.record_id=l.record_id AND p.generation=l.generation
    JOIN records r ON r.id=p.record_id JOIN record_contents c ON c.record_id=r.id`;
const currentPublication='p.revision=c.revision AND p.name=r.name AND p.projection=1';
const state=`SELECT COALESCE((SELECT complete=0 FROM search_lexical_backfill WHERE id=1),1)
        OR EXISTS (SELECT 1 FROM search_lexical_jobs LIMIT 1) AS may_lag`;

export async function searchLexical(env:Env,query:string,scope:string,scopeValues:(string|number)[],limit:number){
  const match=lexicalMatch(query);
  if(!match)return {candidates:[],indexMayLag:false};
  const wanted=Math.min(90,Math.max(30,limit*3));
  const rawLimit=wanted+16;
  let rows:LexicalRow[]=[];
  if(!scopeValues.length){
    // The cheap chunk lookup supplies the same tie break as the authoritative
    // query. A complete valid prefix can stop before joining the whole index.
    rows=(await env.DB.prepare(`WITH ranked AS MATERIALIZED (
      SELECT l.record_id,l.generation,l.ordinal,l.source_start,l.source_end,bm25(search_lexical_fts,2.0,1.0) AS rawScore
      FROM search_lexical_fts CROSS JOIN search_lexical_chunks l ON l.id=search_lexical_fts.rowid
      WHERE search_lexical_fts MATCH ? ORDER BY rawScore,l.record_id,l.ordinal LIMIT ?
    ), matches AS MATERIALIZED (
      SELECT r.id,r.name,r.kind,r.status,c.revision,l.ordinal,l.source_start,l.source_end,l.rawScore
      FROM ranked l ${publicationJoins} WHERE ${currentPublication} AND ${scope}
      ORDER BY l.rawScore,l.record_id,l.ordinal LIMIT ?
    ), state AS (${state})
    SELECT matches.*,state.may_lag,(SELECT count(*) FROM ranked) AS raw_count FROM state LEFT JOIN matches ON 1
    ORDER BY matches.rawScore,matches.id,matches.ordinal`)
    .bind(match,rawLimit,wanted).all<LexicalRow>()).results;
  }
  // Selective scope and stale-heavy prefixes must still consider all eligible
  // postings. A global pre-limit cannot hide a valid in-scope passage.
  if(!rows.length || (rows[0]?.raw_count===rawLimit && rows.length<wanted))rows=(await env.DB.prepare(`WITH matches AS MATERIALIZED (SELECT r.id,r.name,r.kind,r.status,c.revision,l.ordinal,
      l.source_start,l.source_end,bm25(search_lexical_fts,2.0,1.0) AS rawScore
    FROM search_lexical_fts JOIN search_lexical_chunks l ON l.id=search_lexical_fts.rowid
    ${publicationJoins}
    WHERE search_lexical_fts MATCH ? AND ${currentPublication}
      AND ${scope} ORDER BY rawScore,r.id,l.ordinal LIMIT ?
    ), state AS (${state})
    SELECT matches.*,state.may_lag FROM state LEFT JOIN matches ON 1
    ORDER BY matches.rawScore,matches.id,matches.ordinal`)
    .bind(match,...scopeValues,wanted).all<LexicalRow>()).results;
  const candidates=rows.filter(row=>row.id!=null).map((row,rank):SearchCandidate=>({
    id:row.id,name:row.name,kind:row.kind,status:row.status,revision:row.revision,
    source:'bm25',sourceText:row.name,score:1/(rank+1),lexicalScore:row.rawScore,
    sourceSpan:row.source_start<row.source_end?{start:row.source_start,end:row.source_end}:undefined,
    chunkIndex:row.ordinal,
  }));
  return {candidates,indexMayLag:Boolean(rows[0]?.may_lag)};
}
