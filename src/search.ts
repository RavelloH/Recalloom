import {ensureTagCatalog} from './tags/catalog.js';
import {normalizeTagKey} from './tag-model.js';
import type { Env } from './types.js';
import { StorageError } from './types.js';
import { DEFAULT_MIN_SEMANTIC_SCORE, reciprocalRankFusion, prepareSemanticIntent,prepareTitleMatch } from './search-ranking.js';
import {firstMarkdownHeading} from './outline.js';
import {searchExcerpt,type SearchDocument} from './search-excerpt.js';
import {documentCollectionScope} from './collection-filters.js';
import type {DocumentCollectionRule} from './collection-model.js';
import {isFullUuid,isShortIdRef} from './short-id.js';
import {resolvePath} from './storage/folders.js';
import {recordPaths} from './record-paths.js';
import {renderPassages,searchGranularities,type SearchCandidate,type SearchGranularity,type SearchHit} from './search-passage.js';
import {searchLexical} from './search-lexical.js';
import {workersAiReranker} from './search-rerank.js';

export {EMBEDDING_MODEL,EMBEDDING_DIMENSIONS,splitText,processIndexJobs} from './indexing.js';
import {embed} from './indexing.js';
type SearchRow=SearchCandidate;
export const searchModes=['metadata','literal','semantic','hybrid','auto','lexical'] as const;
export {searchGranularities};
export type SearchMode=typeof searchModes[number];
export type SearchInput={
  query:string;mode?:SearchMode;granularity?:SearchGranularity;passagesPerDocument?:number;rerank?:boolean;
  folderId?:string;status?:string;tag?:string;limit?:number;minScore?:number;includeFolderName?:boolean;collectionRule?:DocumentCollectionRule;
};
type SearchResult={
  results:SearchHit[];count:number;mode:SearchMode;indexMayLag:boolean;
  granularity?:SearchGranularity;documentCount?:number;passageCount?:number;
  passagesPerDocument?:number;degraded?:true;unavailableChannels?:Array<'bm25'|'literal'|'semantic'|'rerank'>;
  rerankState?:'applied'|'unavailable';
  lexicalIndexMayLag?:boolean;semanticIndexMayLag?:boolean;
  semanticExpansionUnavailable?:true;
  navigation?:{match:'exact'|'ambiguous'|'missing';candidateCount?:number};
};
type Original=SearchDocument&{id:string;status:string;folderName?:string|null;path?:string};
const MAX_SOURCE_READ_BYTES=4*1024*1024;

export async function search(env:Env,input:SearchInput):Promise<SearchResult> {
  const query=input.query.trim(),mode=input.mode??'auto',limit=input.limit??10;
  const granularity=input.granularity??'document',groupLimit=input.passagesPerDocument??3;
  const intentScore=prepareSemanticIntent(query);
  const titleMatch=prepareTitleMatch(query);
  const minScore=input.minScore??DEFAULT_MIN_SEMANTIC_SCORE;
  if(!query)throw new StorageError('EMPTY_QUERY');
  if(query.length>4000)throw new StorageError('INVALID_QUERY');
  if(!Number.isInteger(limit)||limit<1||limit>30)throw new StorageError('INVALID_LIMIT');
  if(!searchGranularities.includes(granularity))throw new StorageError('INVALID_GRANULARITY');
  if(!Number.isInteger(groupLimit)||groupLimit<1||groupLimit>8)throw new StorageError('INVALID_PASSAGE_LIMIT');
  if(!Number.isFinite(minScore)||minScore<0||minScore>1)throw new StorageError('INVALID_MIN_SCORE');
  const metadata=mode!=='semantic';
  const mixed=mode==='hybrid'||mode==='auto';
  const passageHybrid=mixed&&env.SEARCH_V2_HYBRID!=='false';
  const semantic=mode==='semantic'||mixed;
  const lexicalResults:SearchRow[]=[];
  const titleMatches=new Map<string,number>();
  const exactTitles:SearchRow[]=[];
  const documents=new Map<string,SearchDocument>();
  const finish=async(rows:SearchRow[])=>{
    const missing=rows.filter(row=>(row.source!=='semantic'||row.chunkIndex!==undefined)&&!documents.has(row.id));
    if(missing.length){
      const originals=(await env.DB.prepare("SELECT r.id,r.name,c.revision,c.content FROM records r JOIN record_contents c ON c.record_id=r.id WHERE r.status<>'archived' AND r.id IN ("+missing.map(()=>'?').join(',')+")").bind(...missing.map(row=>row.id)).all()).results as Array<SearchDocument&{id:string}>;
      for(const document of originals)documents.set(document.id,document);
    }
    return rows.flatMap(({sourceText,folderName,sourceSpan,...row})=>{
      const document=documents.get(row.id);
      if((document&&document.revision!==row.revision)||(missing.some(candidate=>candidate.id===row.id)&&!document))return [];
      return [{...row,...(input.includeFolderName?{folderName:folderName??null}:{}),...searchExcerpt(query,sourceText,document,row.chunkIndex,sourceSpan)}];
    });
  };
  const semanticCandidates:SearchRow[]=[];
  let semanticExpansionUnavailable=false;
  const filterSql=["r.status != 'archived'"];
  const bind:(string|number)[]=[];
  if(input.collectionRule){
    const scope=documentCollectionScope(input.collectionRule,new Date());
    filterSql.push(...scope.clauses);
    bind.push(...scope.values);
  }
  if(input.folderId){filterSql.push('r.folder_id=?');bind.push(input.folderId);}
  if(input.status){filterSql.push('r.status=?');bind.push(input.status);}
  if(input.tag){
    await ensureTagCatalog(env);
    filterSql.push('EXISTS(SELECT 1 FROM record_tags rt JOIN tag_names n ON n.tag_id=rt.tag_id WHERE rt.record_id=r.id AND n.normalized_name=?)');
    bind.push(normalizeTagKey(input.tag));
  }
  const scope=filterSql.join(' AND ');
  const resultFor=(results:SearchHit[],indexMayLag:boolean):SearchResult=>({results,count:results.length,mode,indexMayLag});
  const passages=async(rows:SearchRow[],indexMayLag:boolean,hybrid=false,rerankRequested=false):Promise<SearchResult>=>{
    const budget=Math.min(60,Math.max(12,limit*2));
    const ids=[...new Set(rows.map(row=>row.id))].slice(0,budget);
    const current=new Map<string,Original>();
    if(ids.length){
      const originals=(await env.DB.prepare(
        `WITH bounded AS (
          SELECT r.id,r.name,r.status,c.revision,r.folder_id,
            sum(length(CAST(c.content AS BLOB))) OVER (ORDER BY CAST(j.key AS INTEGER)) AS bytes
          FROM json_each(?) j JOIN records r ON r.id=j.value JOIN record_contents c ON c.record_id=r.id
          WHERE ${scope}
        )
        SELECT b.id,b.name,b.status,b.revision,c.content,f.name AS folderName FROM bounded b
        JOIN record_contents c ON c.record_id=b.id LEFT JOIN folders f ON f.id=b.folder_id WHERE b.bytes<=?`
      ).bind(JSON.stringify(ids),...bind,MAX_SOURCE_READ_BYTES).all<Original>()).results;
      const paths=await recordPaths(env,originals.map(row=>row.id));
      for(const row of originals)current.set(row.id,{...row,path:paths.get(row.id)});
    }
    const rendered=await renderPassages(query,rows,current,granularity,limit,groupLimit,hybrid,input.includeFolderName,
      rerankRequested&&input.rerank?workersAiReranker(env):undefined);
    if(rendered.rerankState){
      const ids=[...new Set(rendered.results.map(hit=>hit.id))];
      const eligible=(await env.DB.prepare(`SELECT r.id,c.revision FROM records r
        JOIN record_contents c ON c.record_id=r.id WHERE r.id IN (SELECT value FROM json_each(?)) AND ${scope}`)
        .bind(JSON.stringify(ids),...bind).all<{id:string;revision:number}>()).results;
      const revisions=new Map(eligible.map(row=>[row.id,row.revision]));
      rendered.results=rendered.results.filter(hit=>revisions.get(hit.id)===hit.revision);
      rendered.documentCount=new Set(rendered.results.map(hit=>hit.id)).size;
      rendered.passageCount=rendered.results.reduce((sum,hit)=>sum+(hit.passages?.length??1),0);
    }
    return {...resultFor(rendered.results,indexMayLag),...rendered,granularity,
      ...(rendered.rerankState==='unavailable'?{degraded:true,unavailableChannels:['rerank']}:{}),
      ...(granularity==='grouped'?{passagesPerDocument:groupLimit}:{})};
  };
  if(mode==='lexical'){
    const lexical=await searchLexical(env,query,scope,bind,limit);
    return {...await passages(lexical.candidates,lexical.indexMayLag,false,true),lexicalIndexMayLag:lexical.indexMayLag};
  }
  if(mixed&&!/[\p{L}\p{N}\p{S}]/u.test(query))return resultFor([],false);
  if(mixed && (isFullUuid(query)||isShortIdRef(query)||query.startsWith('/'))){
    let clause:string,params:string[];
    if(query.startsWith('/')){
      let resolved;
      try { resolved=await resolvePath(env,query); }
      catch(error){
        if(!(error instanceof StorageError)||error.code!=='PATH_NOT_FOUND')throw error;
      }
      clause='r.id=?';
      params=[resolved?.kind==='record'?resolved.id!:''];
    }else if(isFullUuid(query)){
      clause='r.id IN (?,?)';params=[query.toLowerCase(),query.toUpperCase()];
    }else{
      const lower=query.toLowerCase(),upper=query.toUpperCase();
      clause='((r.id>=? AND r.id<?) OR (r.id>=? AND r.id<?))';
      params=[lower,lower+'g',upper,upper+'g'];
    }
    const matches=(await env.DB.prepare(
      'SELECT r.id,r.name,r.kind,r.status,c.revision FROM records r JOIN record_contents c ON c.record_id=r.id WHERE '+
      clause+' AND '+scope+' ORDER BY r.id LIMIT 31'
    ).bind(...params,...bind).all<Omit<SearchRow,'score'|'source'|'sourceText'>>()).results;
    const rows=matches.map(row=>({...row,score:1,source:'exact' as const,sourceText:''}));
    const exact=await passages(rows,false);
    return {...exact,navigation:{match:matches.length>1?'ambiguous':matches.length?'exact':'missing',
      ...(matches.length>1?{candidateCount:matches.length}:{})}};
  }
  const lexicalTask=(async()=>{
    if(metadata){
      const nonAsciiQuery=query.replace(/[\x00-\x7f]/g,'');
      const unicodeCaseFold=nonAsciiQuery.toLowerCase()!==nonAsciiQuery.toUpperCase();
      // SQLite lower() folds ASCII. Preserve JS scoring for case-bearing Unicode.
      const candidateContent=unicodeCaseFold?'c.content':'substr(c.content,1,8192)';
      const bodyComplete=unicodeCaseFold?'1':'CASE WHEN length(c.content)<=8192 THEN 1 ELSE 0 END';
      const folderMatch="(lower(r.name) IN ('readme','readme.md') AND instr(lower(COALESCE(f.name,'')),lower(?))>0)";
      const clause=mode==='metadata'
        ?'(instr(lower(r.name),lower(?))>0 OR instr(lower(r.description),lower(?))>0 OR '+folderMatch+')'
        :'(instr(lower(r.name),lower(?))>0 OR instr(lower(c.content),lower(?))>0'+(mode==='literal'?'':' OR '+folderMatch)+')';
      const records=(await env.DB.prepare(
        'SELECT r.id,r.name,r.kind,r.status,c.revision,'+candidateContent+' AS content,instr(lower(c.content),lower(?)) AS matchPosition,'+bodyComplete+' AS bodyComplete,f.name AS folderName FROM records r JOIN record_contents c ON c.record_id=r.id LEFT JOIN folders f ON f.id=r.folder_id WHERE '
        +scope+' AND '+clause+" ORDER BY CASE WHEN lower(r.name)=lower(?) OR lower(r.name)=lower(?)||'.md' OR (lower(r.name) IN ('readme','readme.md') AND lower(f.name)=lower(?)) THEN 0 ELSE 1 END,r.updated_at DESC LIMIT ?"
      ).bind(query,...bind,query,query,...(mode==='literal'?[]:[query]),query,query,query,Math.min(90,Math.max(30,limit*3))).all()).results as Array<{
        id:string;name:string;kind:string;status:string;revision:number;content:string;bodyComplete?:number;matchPosition?:number;folderName?:string|null
      }>;
      for(const row of records){
        if(row.bodyComplete!==0)documents.set(row.id,row);
        const heading=firstMarkdownHeading(row.content.slice(0,8192));
        const titles=[row.name,heading?.level===1?heading.title:''];
        if(/^readme(?:\.md)?$/i.test(row.name)&&row.folderName)titles.push(row.folderName);
        titleMatches.set(row.id,titleMatch(titles));
        const pos=unicodeCaseFold||row.matchPosition===undefined?row.content.toLowerCase().indexOf(query.toLowerCase()):row.matchPosition-1;
        const candidate:SearchRow={id:row.id,name:row.name,kind:row.kind,status:row.status,revision:row.revision,
          score:mode==='metadata'?0.8:pos<0?0.8:1,
          source:mode==='metadata'?'metadata':'literal',
          sourceText:row.content,folderName:row.folderName};
        lexicalResults.push(candidate);
        const title=query.toLowerCase().replace(/\.md$/,'');
        if(titles.some(name=>name.toLowerCase().replace(/\.md$/,'')===title))exactTitles.push({...candidate,score:1,source:'exact'});
      }
      // Own titles rank above body mentions, with recency preserved for ties.
      lexicalResults.sort((a,b)=>(titleMatches.get(b.id)!-titleMatches.get(a.id)!)||b.score-a.score);
    }
  })();
  if(mixed){
    // Complete the exact-title probe before requesting an embedding. Literal
    // and semantic failures still have independent outcomes below.
    const literalAvailable=await lexicalTask.then(()=>true,()=>false);
    if(exactTitles.length){
      const exact=await passages(exactTitles,false);
      if(exact.count)return {...exact,navigation:exactTitles.length===1
        ?{match:'exact'}:{match:'ambiguous',candidateCount:exactTitles.length}};
    }
    if(literalAvailable && (input.granularity||passageHybrid) && /^(?:[a-f\d]{10,64}|[#@][\p{L}\p{N}_][\w./-]*|[a-z\d]+(?:[_-][a-z\d]+)+)$/iu.test(query)){
      const matches=lexicalResults.filter(row=>row.score===1);
      return passages(matches,false);
    }
  }
  const semanticTask=(async()=>{
    if(semantic){
      const vector=(await embed(env,['task: search result | query: '+query]))[0]!;
      const idOnly=Boolean(input.granularity)||passageHybrid||Boolean(input.rerank);
      const topK=Math.min(idOnly?100:50,Math.max(20,limit*5));
      const seen=new Set<string>();
      const retrieve=async(size:number)=>{
        const result=await env.VECTORIZE.query(vector,{topK:size,returnMetadata:idOnly?'none':'all'});
        const candidates=result.matches.filter(m=>
          !seen.has(m.id) && Number.isFinite(m.score) && m.score>=minScore && (idOnly || (m.metadata && typeof m.metadata.record_id==='string'))
        );
        if(candidates.length){
          // One D1 read instead of a separate record and chunk query per vector hit.
          const chunkIds=[...new Set(candidates.map(c=>c.id))];
          const where=[idOnly?'s.chunk_id IN (SELECT value FROM json_each(?))':"s.chunk_id IN ("+chunkIds.map(()=>'?').join(',')+")",
            's.revision=c.revision',...filterSql];
          const rows=(await env.DB.prepare(
            'SELECT s.chunk_id,s.content,r.id,r.name,r.kind,r.status,c.revision,s.chunk_index,s.source_start,s.source_end '+(input.includeFolderName?',f.name AS folderName ':'')+
            'FROM search_chunks s JOIN records r ON r.id=s.record_id '+
            'JOIN record_contents c ON c.record_id=r.id '+(input.includeFolderName?'LEFT JOIN folders f ON f.id=r.folder_id ':'')+'WHERE '+where.join(' AND ')
          ).bind(...(idOnly?[JSON.stringify(chunkIds)]:chunkIds),...bind).all()).results as Array<{
            chunk_id:string;chunk_index?:number;source_start?:number|null;source_end?:number|null;content:string;id:string;name:string;kind:string;status:string;revision:number;folderName?:string|null
          }>;
          const byChunk=new Map(rows.map(row=>[row.chunk_id,row]));
          for(const hit of candidates){
            if(seen.has(hit.id))continue;
            seen.add(hit.id);
            const row=byChunk.get(hit.id);
            if(!row||(!idOnly&&(row.id!==hit.metadata!.record_id||row.revision!==Number(hit.metadata!.revision))))continue;
            const score=intentScore(row.name+'\n'+row.content,hit.score);
            if(score<minScore)continue;
            semanticCandidates.push({
              id:row.id,name:row.name,kind:row.kind,status:row.status,revision:row.revision,
              score,semanticScore:hit.score,source:'semantic',sourceText:row.content,chunkIndex:row.chunk_index,sourceSpan:row.source_start!=null&&row.source_end!=null?{start:row.source_start,end:row.source_end}:undefined,folderName:row.folderName
            });
          }
        }
        return result.matches.length;
      };
      const received=await retrieve(topK);
      if(idOnly && received===topK && topK<100 && bind.length && semanticCandidates.length<limit){
        // Search a larger bounded window once when the global results filled
        // topK but the authoritative D1 scope rejected most candidates.
        try{await retrieve(Math.min(100,topK*2));}
        catch(error){
          if(!semanticCandidates.length)throw error;
          semanticExpansionUnavailable=true;
        }
      }
    }
  })();
  if(passageHybrid){
    const [literal,lexical,vector]=await Promise.allSettled([lexicalTask,searchLexical(env,query,scope,bind,limit),semanticTask]);
    if(lexical.status==='rejected'&&vector.status==='rejected')throw lexical.reason;
    const lexicalCandidates=lexical.status==='fulfilled'?lexical.value.candidates:[];
    const semanticRows=vector.status==='fulfilled'?semanticCandidates.sort((a,b)=>b.score-a.score):[];
    const literalRows=literal.status==='fulfilled'?lexicalResults:[];
    const inRankOrder:SearchRow[]=[];
    for(let index=0;index<Math.max(lexicalCandidates.length,semanticRows.length,literalRows.length);index++){
      for(const channel of [literalRows,lexicalCandidates,semanticRows]){
        if(channel[index])inRankOrder.push(channel[index]!);
      }
    }
    const unavailableChannels:Array<'bm25'|'literal'|'semantic'|'rerank'>=[];
    if(lexical.status==='rejected')unavailableChannels.push('bm25');
    if(vector.status==='rejected')unavailableChannels.push('semantic');
    if(literal.status==='rejected')unavailableChannels.push('literal');
    const lexicalIndexMayLag=lexical.status==='fulfilled'&&lexical.value.indexMayLag;
    const semanticIndexMayLag=vector.status==='fulfilled';
    const response=await passages(inRankOrder,lexicalIndexMayLag||semanticIndexMayLag,true,true);
    if(response.rerankState==='unavailable')unavailableChannels.push('rerank');
    return {...response,lexicalIndexMayLag,semanticIndexMayLag,
      ...(semanticExpansionUnavailable?{degraded:true,semanticExpansionUnavailable:true}:{}),
      ...(unavailableChannels.length?{degraded:true,unavailableChannels}:{})};
  }
  const unavailableChannels:Array<'literal'|'semantic'>=[];
  if(mode==='hybrid'||mode==='auto'){
    const [lexical,vector]=await Promise.allSettled([lexicalTask,semanticTask]);
    if(lexical.status==='rejected'&&vector.status==='rejected')throw lexical.reason;
    if(lexical.status==='rejected'){lexicalResults.length=0;titleMatches.clear();unavailableChannels.push('literal');}
    if(vector.status==='rejected'){semanticCandidates.length=0;unavailableChannels.push('semantic');}
  }else await Promise.all([lexicalTask,semanticTask]);
  if(input.granularity||(semantic&&input.rerank)){
    semanticCandidates.sort((a,b)=>b.score-a.score);
    const response=await passages([...lexicalResults,...semanticCandidates],semantic,mixed,semantic);
    const channels=[...unavailableChannels,...(response.unavailableChannels??[])];
    return {...response,...(channels.length?{degraded:true,unavailableChannels:channels}:{}),
      ...(semanticExpansionUnavailable?{degraded:true,semanticExpansionUnavailable:true}:{})};
  }
  if(mode==='metadata'||mode==='literal'){
    const results=await finish(lexicalResults.slice(0,limit));
    return {results,count:results.length,mode,indexMayLag:false};
  }
  const semanticById=new Map<string,SearchRow>();
  for(const row of semanticCandidates){
    if(row.score>(semanticById.get(row.id)?.score??-Infinity))semanticById.set(row.id,row);
  }
  const vectorResults=[...semanticById.values()].sort((a,b)=>b.score-a.score);
  if(mode==='semantic'){
    const results=await finish(vectorResults.slice(0,limit));
    return {results,count:results.length,mode,indexMayLag:true};
  }
  // Reciprocal Rank Fusion puts lexical and semantic rankings on the same
  // scale, rather than comparing "literal = 1" against raw cosine scores.
  const combined=new Map<string,SearchRow & {lexicalRank?:number;semanticRank?:number}>();
  for(const [i,row] of lexicalResults.entries())combined.set(row.id,{...row,lexicalRank:i+1});
  for(const [i,row] of vectorResults.entries()){
    const existing=combined.get(row.id);
    if(existing)combined.set(row.id,{...row,source:'hybrid',lexicalRank:existing.lexicalRank,semanticRank:i+1,
      sourceText:existing.sourceText,chunkIndex:existing.chunkIndex,sourceSpan:existing.sourceSpan});
    else combined.set(row.id,{...row,semanticRank:i+1});
  }
  const ranked=[...combined.values()].map(({lexicalRank,semanticRank,...row})=>({
    ...row,score:titleMatches.get(row.id)===3?1:reciprocalRankFusion(lexicalRank,semanticRank)
  })).sort((a,b)=>b.score-a.score || (b.semanticScore??0)-(a.semanticScore??0)).slice(0,limit);
  const results=await finish(ranked);
  return {results,count:results.length,mode,indexMayLag:true,
    ...(unavailableChannels.length?{degraded:true,unavailableChannels}:{})};
}
