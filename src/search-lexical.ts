import type {Env} from './types.js';
import type {SearchCandidate} from './search-passage.js';
import {lexicalMatch} from './search-lexical-tokens.js';

type LexicalRow={
  id:string;name:string;kind:string;status:string;revision:number;
  ordinal:number;source_start:number;source_end:number;rawScore:number;may_lag:number;
};
export async function searchLexical(env:Env,query:string,scope:string,scopeValues:(string|number)[],limit:number){
  const match=lexicalMatch(query);
  if(!match)return {candidates:[],indexMayLag:false};
  // The authoritative scope and publication join run before LIMIT and are also
  // rechecked when fetching the original body for display.
  const rows=(await env.DB.prepare(`WITH matches AS MATERIALIZED (SELECT r.id,r.name,r.kind,r.status,c.revision,l.ordinal,
      l.source_start,l.source_end,bm25(search_lexical_fts,2.0,1.0) AS rawScore
    FROM search_lexical_fts JOIN search_lexical_chunks l ON l.id=search_lexical_fts.rowid
    JOIN search_lexical_publications p ON p.record_id=l.record_id AND p.generation=l.generation
    JOIN records r ON r.id=p.record_id JOIN record_contents c ON c.record_id=r.id
    WHERE search_lexical_fts MATCH ? AND p.revision=c.revision AND p.name=r.name AND p.projection=1
      AND ${scope} ORDER BY rawScore,r.id,l.ordinal LIMIT ?
    ), state AS (
      SELECT COALESCE((SELECT complete=0 FROM search_lexical_backfill WHERE id=1),1)
        OR EXISTS (SELECT 1 FROM search_lexical_jobs LIMIT 1) AS may_lag
    )
    SELECT matches.*,state.may_lag FROM state LEFT JOIN matches ON 1
    ORDER BY matches.rawScore,matches.id,matches.ordinal`)
    .bind(match,...scopeValues,Math.min(90,Math.max(30,limit*3))).all<LexicalRow>()).results;
  const candidates=rows.filter(row=>row.id!=null).map((row,rank):SearchCandidate=>({
    id:row.id,name:row.name,kind:row.kind,status:row.status,revision:row.revision,
    source:'bm25',sourceText:row.name,score:1/(rank+1),lexicalScore:row.rawScore,
    sourceSpan:row.source_start<row.source_end?{start:row.source_start,end:row.source_end}:undefined,
    chunkIndex:row.ordinal,
  }));
  return {candidates,indexMayLag:Boolean(rows[0]?.may_lag)};
}
