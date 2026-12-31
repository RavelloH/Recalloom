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
import {loadPassageSources,type PassageReadBudget} from './search-source.js';
import {planPassageSources,renderPassages,searchGranularities,type PassageEvidenceCache,type SearchCandidate,type SearchGranularity,type SearchHit} from './search-passage.js';
import {searchLexical} from './search-lexical.js';
import {workersAiReranker} from './search-rerank.js';
import {defaultSearchSettings,readSearchSettings} from './search-settings.js';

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
  partialResults?:{sourceBudget?:true;snippetBudget?:true};
  navigation?:{match:'exact'|'ambiguous'|'missing';candidateCount?:number};
};
type BoundedSearchResult=SearchResult&{appliedLimit:number;limitClamped?:true;searchSettingsUnavailable?:true};

type PassagePreview={sources?:Awaited<ReturnType<typeof loadPassageSources>>;snippets:NonNullable<Parameters<typeof renderPassages>[9]>};
type ObserveSearch=(stage:'sourceFetch'|'sourceRender',elapsedMs:number)=>void;

export async function search(env:Env,input:SearchInput,observe?:ObserveSearch):Promise<BoundedSearchResult> {
  const query=input.query.trim(),mode=input.mode??'auto';
  const granularity=input.granularity??'document',groupLimit=input.passagesPerDocument??3;
  const minScore=input.minScore??DEFAULT_MIN_SEMANTIC_SCORE;
  if(!query)throw new StorageError('EMPTY_QUERY');
  if(query.length>4000)throw new StorageError('INVALID_QUERY');
  const requested=input.limit;
  if(requested!==undefined&&(!Number.isInteger(requested)||requested<1||requested>30))throw new StorageError('INVALID_LIMIT');
  if(!searchGranularities.includes(granularity))throw new StorageError('INVALID_GRANULARITY');
  if(!Number.isInteger(groupLimit)||groupLimit<1||groupLimit>8)throw new StorageError('INVALID_PASSAGE_LIMIT');
  if(!Number.isFinite(minScore)||minScore<0||minScore>1)throw new StorageError('INVALID_MIN_SCORE');
  let settingsUnavailable=false;
  const settings=await readSearchSettings(env).catch(error=>{
    console.warn('Search settings unavailable; applying default limits',error);
    settingsUnavailable=true;
    return defaultSearchSettings;
  });
  const desired=requested??settings.defaultResultLimit;
  const limit=Math.min(desired,settings.maxResultLimit);
  const result=await executeSearch(env,input,query,mode,granularity,groupLimit,minScore,limit,observe);
  return {...result,appliedLimit:limit,...(desired>limit?{limitClamped:true}:{}),
    ...(settingsUnavailable?{searchSettingsUnavailable:true}:{})};
}

async function executeSearch(env:Env,input:SearchInput,query:string,mode:SearchMode,granularity:SearchGranularity,
  groupLimit:number,minScore:number,limit:number,observe?:ObserveSearch):Promise<SearchResult>{
  const intentScore=prepareSemanticIntent(query);
  const titleMatch=prepareTitleMatch(query);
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
    return rows.flatMap(({sourceText,folderName,sourceSpan,matchPosition,...row})=>{
      const document=documents.get(row.id);
      if((document&&document.revision!==row.revision)||(missing.some(candidate=>candidate.id===row.id)&&!document))return [];
      return [{...row,...(input.includeFolderName?{folderName:folderName??null}:{}),...searchExcerpt(query,sourceText,document,row.chunkIndex,sourceSpan)}];
    });
  };
  const semanticCandidates:SearchRow[]=[];
  let semanticExpansionUnavailable=false;
  let expandSemantic:(()=>Promise<boolean>)|undefined;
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
  const passages=async(rows:SearchRow[],indexMayLag:boolean,hybrid=false,rerankRequested=false,preview?:PassagePreview):Promise<SearchResult>=>{
    const fetchSources=async(selected:SearchRow[],budget?:PassageReadBudget)=>{
      const started=observe?performance.now():0;
      const result=await loadPassageSources(env,query,selected,scope,bind,preview?.sources?.current,budget);
      observe?.('sourceFetch',performance.now()-started);
      return result;
    };
    const plan=!input.rerank&&rows.length>limit+2&&rows.every(row=>row.source==='bm25'||row.source==='semantic')?
      planPassageSources(rows,hybrid):[];
    const batchSize=Math.max(8,limit+(granularity==='passage'?3:1),mode==='semantic'?limit*3:0);
    const staged=plan.length>batchSize&&plan.length<=90;
    const snippets=preview?.snippets??(staged?new Map():undefined);
    const evidence:PassageEvidenceCache|undefined=staged?new Map():undefined;
    const render=async(source:Awaited<ReturnType<typeof loadPassageSources>>)=>{
      const started=observe?performance.now():0;
      const result=await renderPassages(query,rows,source.current,granularity,limit,groupLimit,hybrid,input.includeFolderName,
        rerankRequested&&input.rerank?workersAiReranker(env):undefined,snippets,evidence);
      observe?.('sourceRender',performance.now()-started);
      return result;
    };
    const selected=(from:number,to:number)=>plan.slice(from,to).flatMap(document=>document.rows);
    const budget={full:0,windows:0};
    let source=await fetchSources(staged?selected(0,batchSize):rows,budget);
    let result=await render(source);
    if(staged){
      let cursor=batchSize;
      let step=batchSize;
      while(cursor<plan.length&&!source.truncated){
        const located=result.results.every(hit=>(hit.passages??[hit]).some(passage=>!passage.locationDegraded));
        const floor=Math.min(...result.results.map(hit=>hit.score))-(granularity==='passage'?.012:0);
        // A skipped document cannot outrank these verified results, even if
        // all its best channels agree. Read ties and possible diversifiers.
        if(result.results.length>=limit && located && plan[cursor]!.ceiling<floor)break;
        step=Math.min(step*2,30);
        const next=await fetchSources(selected(cursor,cursor+step),budget);
        cursor+=step;
        source.truncated ||= next.truncated;
        for(const [id,document] of next.current)source.current.set(id,document);
        result=await render(source);
      }
      // Budget exhaustion with legacy candidates keeps the original read
      // order and partial-result semantics instead of making order depend on staging.
      if(source.truncated){
        source=await fetchSources(rows);
        result=await render(source);
      }
    }
    if(preview){
      source.truncated ||= preview.sources?.truncated??false;
      preview.sources=source;
    }
    const {truncated:snippetBudget,...rendered}=result;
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
      ...(rendered.results.some(hit=>(hit.passages??[hit]).some(passage=>passage.locationDegraded))?{degraded:true}:{}),
      ...(source.truncated||snippetBudget?{degraded:true,partialResults:{
        ...(source.truncated?{sourceBudget:true}:{}),...(snippetBudget?{snippetBudget:true}:{})
      }}:{}),
      ...(rendered.rerankState==='unavailable'?{degraded:true,unavailableChannels:['rerank']}:{}),
      ...(granularity==='grouped'?{passagesPerDocument:groupLimit}:{})};
  };
  if(mode==='lexical'){
    const lexical=await searchLexical(env,query,scope,bind,limit);
    return {...await passages(lexical.candidates,lexical.indexMayLag,false,true),lexicalIndexMayLag:lexical.indexMayLag};
  }
  if(mixed&&!/[\p{L}\p{N}\p{S}]/u.test(query))return resultFor([],false);
  const navigationReference=mixed&&(isFullUuid(query)||isShortIdRef(query)||query.startsWith('/'));
  if(navigationReference){
    let clause:string,params:string[];
    if(query.startsWith('/')){
      let resolved;
      try { resolved=await resolvePath(env,query); }
      catch(error){
        if(!(error instanceof StorageError)||!['PATH_NOT_FOUND','INVALID_VIRTUAL_PATH'].includes(error.code))throw error;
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
    if(rows.length){
      const exact=await passages(rows,false);
      if(exact.count)return {...exact,navigation:{match:matches.length>1?'ambiguous':'exact',
        ...(matches.length>1?{candidateCount:matches.length}:{})}};
    }
  }
  const retrieveLiteral=async(onlyUnpublished=false)=>{
    if(metadata){
      const nonAsciiQuery=query.replace(/[\x00-\x7f]/g,'');
      const unicodeCaseFold=nonAsciiQuery.toLowerCase()!==nonAsciiQuery.toUpperCase();
      // SQLite lower() folds ASCII. Preserve JS scoring for case-bearing Unicode.
      const candidateContent='substr(c.content,1,8192)';
      const bodyComplete='CASE WHEN length(c.content)<=8192 THEN 1 ELSE 0 END';
      const folderMatch="(lower(r.name) IN ('readme','readme.md') AND instr(lower(COALESCE(f.name,'')),lower(?))>0)";
      const pending=onlyUnpublished?
        ' AND NOT EXISTS (SELECT 1 FROM search_lexical_publications p WHERE p.record_id=r.id AND p.revision=c.revision AND p.name=r.name AND p.projection=1)':'';
      const clause=mode==='metadata'
        ?'(instr(lower(r.name),lower(?))>0 OR instr(lower(r.description),lower(?))>0 OR '+folderMatch+')'
        :'(instr(lower(r.name),lower(?))>0 OR instr(lower(c.content),lower(?))>0'+(mode==='literal'?'':' OR '+folderMatch)+')';
      const records=(await env.DB.prepare(
        'SELECT r.id,r.name,r.kind,r.status,c.revision,'+candidateContent+' AS content,instr(lower(c.content),lower(?)) AS matchPosition,'+bodyComplete+' AS bodyComplete,f.name AS folderName FROM records r JOIN record_contents c ON c.record_id=r.id LEFT JOIN folders f ON f.id=r.folder_id WHERE '
        +scope+pending+' AND '+clause+" ORDER BY CASE WHEN lower(r.name)=lower(?) OR lower(r.name)=lower(?)||'.md' OR (lower(r.name) IN ('readme','readme.md') AND lower(f.name)=lower(?)) THEN 0 ELSE 1 END,r.updated_at DESC LIMIT ?"
      ).bind(query,...bind,query,query,...(mode==='literal'?[]:[query]),query,query,query,Math.min(90,Math.max(30,limit*3))).all()).results as Array<{
        id:string;name:string;kind:string;status:string;revision:number;content:string;bodyComplete?:number;matchPosition?:number;folderName?:string|null
      }>;
      for(const row of records){
        if(row.bodyComplete!==0)documents.set(row.id,row);
        const heading=firstMarkdownHeading(row.content.slice(0,8192));
        const titles=[row.name,heading?.level===1?heading.title:''];
        if(/^readme(?:\.md)?$/i.test(row.name)&&row.folderName)titles.push(row.folderName);
        titleMatches.set(row.id,titleMatch(titles));
        const pos=(unicodeCaseFold&&row.bodyComplete!==0)||row.matchPosition===undefined
          ?row.content.toLowerCase().indexOf(query.toLowerCase()):row.matchPosition-1;
        const candidate:SearchRow={id:row.id,name:row.name,kind:row.kind,status:row.status,revision:row.revision,
          score:mode==='metadata'?0.8:pos<0?0.8:1,
          source:mode==='metadata'?'metadata':'literal',
          sourceText:row.content,folderName:row.folderName,matchPosition:row.matchPosition};
        lexicalResults.push(candidate);
        const title=query.toLowerCase().replace(/\.md$/,'');
        if(titles.some(name=>name.toLowerCase().replace(/\.md$/,'')===title))exactTitles.push({...candidate,score:1,source:'exact'});
      }
      // Own titles rank above body mentions, with recency preserved for ties.
      lexicalResults.sort((a,b)=>(titleMatches.get(b.id)!-titleMatches.get(a.id)!)||b.score-a.score);
    }
  };
  const structured=mixed && (navigationReference ||
    /^(?:[a-f\d]{7,64}|[#@][\p{L}\p{N}_][\w./-]*|[a-z\d]+(?:[_-][a-z\d]+)+|[^\s]+[/\\][^\s]+|[^\s]+\.[a-z\d]{1,12})$/iu.test(query));
  if(passageHybrid && !navigationReference){
    // Probe only names and README aliases. No full-text scan precedes ANN/BM25.
    const records=(await env.DB.prepare(
      `WITH candidates AS (
        SELECT id FROM records WHERE status<>'archived' AND lower(name) IN (?,?)
        UNION SELECT a.id FROM folders f JOIN records a ON a.folder_id=f.id
        WHERE lower(f.name)=? AND lower(a.name) IN ('readme','readme.md')
      )
      SELECT r.id,r.name,r.kind,r.status,c.revision FROM candidates n JOIN records r ON r.id=n.id
        JOIN record_contents c ON c.record_id=r.id WHERE ${scope} ORDER BY r.id LIMIT 31`
    ).bind(query.toLowerCase(),query.toLowerCase().replace(/\.md$/,'')+'.md',query.toLowerCase(),...bind)
      .all<Omit<SearchRow,'score'|'source'|'sourceText'>>()).results;
    if(records.length){
      const exact=await passages(records.map(row=>({...row,score:1,source:'exact',sourceText:''})),false);
      if(exact.count)return {...exact,navigation:records.length===1?{match:'exact'}:
        {match:'ambiguous',candidateCount:records.length}};
    }
  }
  if(structured){
    const unavailableChannels:NonNullable<SearchResult['unavailableChannels']>=[];
    const literalAvailable=await retrieveLiteral().then(()=>true,()=>false);
    if(!literalAvailable)unavailableChannels.push('literal');
    const matches=literalAvailable?lexicalResults.filter(row=>row.score===1):[];
    const literal=matches.length?await passages(matches,false):undefined;
    if(literal?.count)return literal;
    let lexical:SearchResult|undefined;
    // Token matches alone do not identify the referenced record or symbol.
    // Allow a normalized spelling only when it is present in verified text.
    if(passageHybrid){
      const alternate=await searchLexical(env,query,scope,bind,limit).catch(()=>undefined);
      if(!alternate)unavailableChannels.push('bm25');
      else{
        lexical=await passages(alternate.candidates,alternate.indexMayLag);
        lexical.lexicalIndexMayLag=alternate.indexMayLag;
      }
    }
    const normalized=query.normalize('NFKC').toLowerCase();
    const verified=(hit:SearchHit)=>hit.snippet.slice(hit.snippetContext?.prefix?.length??0).normalize('NFKC').toLowerCase().includes(normalized);
    const results=lexical?.results.flatMap(hit=>{
      if(!hit.passages)return verified(hit)?[hit]:[];
      const matches=hit.passages.filter(verified);
      return matches.length?[{...matches[0]!,passages:matches}]:[];
    })??[];
    const response={...resultFor([],false),...lexical,...resultFor(results,lexical?.indexMayLag??false),granularity,
      documentCount:new Set(results.map(hit=>hit.id)).size,
      passageCount:results.reduce((count,hit)=>count+(hit.passages?.length??1),0),
      ...(granularity==='grouped'?{passagesPerDocument:groupLimit}:{})};
    if(literal?.partialResults)response.partialResults={...literal.partialResults,...lexical?.partialResults};
    if(unavailableChannels.length)return {...response,degraded:true,unavailableChannels};
    if(response.partialResults)return {...response,degraded:true};
    return {...response,...(!results.length&&navigationReference?{navigation:{match:'missing'}}:{})};
  }
  const lexicalTask=passageHybrid?undefined:retrieveLiteral();
  if(mixed && lexicalTask){
    // Retain exact-heading behavior on the legacy reader.
    const literalAvailable=await lexicalTask.then(()=>true,()=>false);
    if(literalAvailable && exactTitles.length){
      const exact=await passages(exactTitles,false);
      if(exact.count)return {...exact,navigation:exactTitles.length===1
        ?{match:'exact'}:{match:'ambiguous',candidateCount:exactTitles.length}};
    }
  }
  const semanticTask=(async()=>{
    if(semantic){
      const vector=(await embed(env,['task: search result | query: '+query]))[0]!;
      const idOnly=Boolean(input.granularity)||passageHybrid||Boolean(input.rerank);
      const cap=idOnly?100:50;
      let topK=Math.min(cap,Math.max(20,limit*5));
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
      let received=await retrieve(topK);
      const schedule=()=>{
        expandSemantic=received>=topK && topK<cap?async()=>{
          topK=Math.min(cap,topK*2);
          try{
            received=await retrieve(topK);
            schedule();
            return true;
          }catch{
            semanticExpansionUnavailable=true;
            expandSemantic=undefined;
            return false;
          }
        }:undefined;
      };
      schedule();
    }
  })();
  const withExpansion=async(getRows:()=>SearchRow[],indexMayLag:boolean,hybrid=false,rerankRequested=false)=>{
    const nextExpansion=()=>expandSemantic;
    let expand=nextExpansion();
    if(expand){
      const cache:PassagePreview={snippets:new Map()};
      let preview=await passages(getRows(),indexMayLag,hybrid,false,cache);
      const located=(response:SearchResult)=>response.results.filter(hit=>
        (hit.passages??[hit]).some(candidate=>candidate.sourceStart!==undefined&&!candidate.locationDegraded)).length;
      while(expand && located(preview)<limit){
        const expanded=await expand();
        preview=await passages(getRows(),indexMayLag,hybrid,false,cache);
        if(!expanded)break;
        expand=nextExpansion();
      }
      if(!input.rerank||!rerankRequested)return preview;
      return passages(getRows(),indexMayLag,hybrid,rerankRequested,cache);
    }
    return passages(getRows(),indexMayLag,hybrid,rerankRequested);
  };
  if(passageHybrid){
    const [lexical,vector]=await Promise.allSettled([searchLexical(env,query,scope,bind,limit),semanticTask]);
    if(lexical.status==='rejected'&&vector.status==='rejected')throw lexical.reason;
    const lexicalCandidates=lexical.status==='fulfilled'?lexical.value.candidates:[];
    const lexicalIndexMayLag=lexical.status==='fulfilled'&&lexical.value.indexMayLag;
    let literalFailed=false;
    if(lexical.status==='rejected'||lexicalIndexMayLag||!lexicalCandidates.length){
      await retrieveLiteral(lexical.status==='fulfilled'&&lexicalIndexMayLag&&lexicalCandidates.length>0)
        .catch(()=>{literalFailed=true;});
      if(exactTitles.length){
        const exact=await passages(exactTitles,false);
        if(exact.count)return {...exact,navigation:exactTitles.length===1?{match:'exact'}:
          {match:'ambiguous',candidateCount:exactTitles.length}};
      }
    }
    const getRows=()=>{
      const semanticRows=vector.status==='fulfilled'?semanticCandidates.sort((a,b)=>b.score-a.score):[];
      const literalRows=literalFailed?[]:lexicalResults;
      const interleaved:SearchRow[]=[];
      for(let index=0;index<Math.max(lexicalCandidates.length,semanticRows.length,literalRows.length);index++){
        for(const channel of [literalRows,lexicalCandidates,semanticRows])if(channel[index])interleaved.push(channel[index]!);
      }
      return interleaved;
    };
    const unavailableChannels:Array<'bm25'|'literal'|'semantic'|'rerank'>=[];
    if(lexical.status==='rejected')unavailableChannels.push('bm25');
    if(vector.status==='rejected')unavailableChannels.push('semantic');
    if(literalFailed)unavailableChannels.push('literal');
    const semanticIndexMayLag=vector.status==='fulfilled';
    const response=await withExpansion(getRows,lexicalIndexMayLag||semanticIndexMayLag,true,true);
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
  if(input.granularity||(semantic&&input.rerank)||(mode==='semantic'&&(expandSemantic||semanticCandidates.some(row=>row.chunkIndex!==undefined)))||
     (mode==='literal'&&lexicalResults.some(row=>!documents.has(row.id)))){
    const response=await withExpansion(()=>[...lexicalResults,...semanticCandidates.sort((a,b)=>b.score-a.score)],semantic,mixed,semantic);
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
