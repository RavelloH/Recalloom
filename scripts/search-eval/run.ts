import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import type {Env} from '../../src/types.js';
import {embed, EMBEDDING_MODEL} from '../../src/indexing.js';
import {paragraphChunkSpans} from '../../src/search-ranking.js';
import {memoryFixture} from '../../test/memory-fixture.js';
import {baseline, cases, documentIds, documents, folders, type DocumentKey, type SearchCase} from './corpus.js';
import {enqueueLexicalBackfill,processLexicalIndex} from '../../src/search-lexical-index.js';
import {RERANK_MODEL} from '../../src/search-rerank.js';

const {values:options} = parseArgs({options:{
  cloud:{type:'boolean'}, validate:{type:'boolean'}, output:{type:'string'},
  implementation:{type:'string',default:'src/search.ts'},
  split:{type:'string'},
  cases:{type:'string'},
  granularity:{type:'string'},
  'with-lexical-index':{type:'boolean'},
  exact:{type:'boolean'},
  cache:{type:'string'},
  rerank:{type:'boolean'},
}});
assert.ok(!options.split || ['tune','locked'].includes(options.split));
assert.ok(!options.granularity || ['document','passage','grouped'].includes(options.granularity));
assert.ok(!options.exact||options.cloud,'Exact comparison requires cloud Gemma embeddings');
const checksum = (text:string)=>createHash('sha256').update(text).digest('hex');
const snapshot = (path:string)=>execFileSync('git',['show',`${baseline}:${path}`],{encoding:'utf8'});
const revisionOf = (id:string)=>corpus.get(id)?.revision;
const corpus = new Map(Object.entries(documents).map(([key, raw])=>{
  const doc = {...raw, status:'active',...('status' in raw ? {status:raw.status}:{}),
    body:'file' in raw ? snapshot(raw.file) : raw.content};
  return [documentIds[key as DocumentKey],doc];
}));
assert.equal(new Set(cases.map(test=>test.id)).size,cases.length);
for(const test of cases) for(const judg of test.evidence){
  const lines=corpus.get(documentIds[judg.doc])!.body.split(/\r\n|\r|\n/);
  if(judg.lines) assert.ok(judg.lines[0]>=1 && judg.lines[1]<=lines.length &&
    lines.slice(judg.lines[0]-1,judg.lines[1]).some(line=>line.trim()),test.id+' invalid evidence range');
}
assert.ok(cases.length>=100 && cases.length<=200);
const tuneDocs=new Set(cases.filter(test=>test.split==='tune').flatMap(test=>test.evidence.map(judg=>judg.doc)));
assert.ok(cases.filter(test=>test.split==='locked').every(test=>test.evidence.every(judg=>!tuneDocs.has(judg.doc))));
if(options.validate){
  console.log(JSON.stringify({baseline,documents:corpus.size,cases:cases.length,tune:cases.filter(test=>test.split==='tune').length},null,2));
  process.exit(0);
}

type Hit={id:string; revision:number; source:string; score:number; snippet:string; lineStart?:number; lineEnd?:number;
  sourceStart?:number; sourceEnd?:number; passageId?:string; passages?:Hit[];
  snippetContext?:{start:number;end:number;prefix?:string};rerankScore?:number;firstStageRank?:number};
type Trace={embeddingCalls:number;embeddingInputs:number;vectorCalls:number;d1Queries:number;vectorRanks:Array<{id:string;score:number}>;
  rerankCalls:number;rerankMs?:number;rerankTokens?:number;rerankNeurons?:number};
const trace=():Trace=>({embeddingCalls:0,embeddingInputs:0,vectorCalls:0,d1Queries:0,vectorRanks:[],rerankCalls:0});
const sqlFixture=memoryFixture();
let calls=trace();
const db={
  prepare(query:string) {
    const statement=sqlFixture.env.DB.prepare(query);
    return {
      bind(...values:unknown[]){statement.bind(...values);return this;},
      all(){calls.d1Queries++;return statement.all();},
      first(){calls.d1Queries++;return statement.first();},
      run(){calls.d1Queries++;return statement.run();},
    };
  },
};
const sql=sqlFixture.sql;
const date='2026-12-30T04:00:00.000Z';
for (const [name,id] of Object.entries(folders)) {
  sql.prepare('INSERT INTO folders(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(id,name,date,date);
}
sql.prepare('UPDATE tag_catalog_state SET normalized=1 WHERE id=1').run();
sql.prepare('INSERT INTO tags(id,name,normalized_name,created_at,updated_at) VALUES(?,?,?,?,?)').run('bench-examples','examples','examples',date,date);
sql.prepare('INSERT INTO tag_names(normalized_name,name,tag_id) VALUES(?,?,?)').run('examples','examples','bench-examples');

const namespace='search-v2-eval-'+crypto.randomUUID().slice(0,18);
// This is the existing isolated release-test knowledge index. Do not accept overrides.
const index='recalloom-memory-v2-rc1-knowledge';
const token=process.env.CLOUDFLARE_API_TOKEN;
if(options.cloud) assert.ok(token,'--cloud needs CLOUDFLARE_API_TOKEN');
async function cf<T>(route:string, body?:unknown, ndjson=false):Promise<T> {
  const response=await fetch('https://api.cloudflare.com/client/v4'+route,{
    method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(20_000),
    headers:{authorization:'Bearer '+token,...(body!==undefined?{'content-type':ndjson?'application/x-ndjson':'application/json'}:{})},
    body:body===undefined?undefined:ndjson?String(body):JSON.stringify(body),
  });
  const value=await response.json() as {success:boolean;result:T;errors?:{code:number}[]};
  if(!response.ok || !value.success) throw Error(`Cloudflare ${route.split('/').at(-1)} HTTP ${response.status} (${value.errors?.map(error=>error.code).join(',')})`);
  return value.result;
}
const accounts=options.cloud?await cf<Array<{id:string}>>('/accounts'):[];
const account=process.env.CLOUDFLARE_ACCOUNT_ID??(accounts.length===1?accounts[0]!.id:undefined);
if(options.cloud) assert.ok(account,'Select a single Cloudflare account with CLOUDFLARE_ACCOUNT_ID');
const vzRoute=`/accounts/${account}/vectorize/v2/indexes/${index}`;
const vectors:string[]=[];
const pool:Array<{id:string;values:number[];metadata:Chunk['metadata']}>=[];
const embeddingCache=new Map<string,number[]>();
if(options.cache){
  try{
    for(const [key,value] of Object.entries(JSON.parse(readFileSync(options.cache,'utf8')) as Record<string,number[]>))
      embeddingCache.set(key,value);
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
  }
}
function cosine(a:number[],b:number[]){
  let dot=0,x=0,y=0;
  for(let i=0;i<a.length;i++){dot+=a[i]!*b[i]!;x+=a[i]!**2;y+=b[i]!**2;}
  return dot/Math.sqrt(x*y);
}
const env = {DB:db,
  AI:{async run(model:string, input:{input:string[];dimensions:number}){
    if(model===RERANK_MODEL){
      calls.rerankCalls++;
      const own=calls,start=performance.now();
      const result=await cf<{meta?:{cost_metric_value_1?:number;neurons?:number}}>('/accounts/'+account+'/ai/run/'+model,input);
      own.rerankMs=performance.now()-start;
      own.rerankTokens=result.meta?.cost_metric_value_1;
      own.rerankNeurons=result.meta?.neurons;
      return result;
    }
    calls.embeddingCalls++;
    calls.embeddingInputs+=input.input.length;
    assert.equal(model,EMBEDDING_MODEL);
    const keys=input.input.map(text=>checksum(model+'\n'+text));
    const missing=keys.flatMap((key,index)=>embeddingCache.has(key)?[]:[{key,text:input.input[index]!}]);
    if(missing.length){
      const actual=await cf<{data:Array<{embedding:number[]}>}>('/accounts/'+account+'/ai/run/'+model,{...input,input:missing.map(item=>item.text)});
      assert.equal(actual.data.length,missing.length);
      for(const [index,item] of missing.entries())embeddingCache.set(item.key,actual.data[index]!.embedding);
    }
    return {data:keys.map(key=>({embedding:embeddingCache.get(key)!}))};
  }},
  VECTORIZE:{async query(vector:number[], config:VectorizeQueryOptions){
    calls.vectorCalls++;
    const result=options.exact?{matches:pool.map(({id,values,metadata})=>({
      id,score:cosine(vector,values),...(config.returnMetadata==='all'?{metadata}:{})
    })).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,config.topK)}
      :await cf<{matches:Array<{id:string;score:number}>}>(vzRoute+'/query',{...config,vector,namespace});
    calls.vectorRanks=result.matches.map(({id, score})=>({id,score}));
    return result;
  }},
} as unknown as Env;

type Chunk={id:string; input:string; metadata:{record_id:string;revision:number;chunk_index:number}};
const chunks:Chunk[]=[];
const published=sql.prepare('INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end) VALUES(?,?,?,?,?,?,?)');
for(const [id, doc] of corpus){
  const {name,body,folder,revision,status}=doc;
  sql.prepare("INSERT INTO records(id,name,kind,status,folder_id,created_at,updated_at) VALUES(?,?,'document',?,?,?,?)")
    .run(id,name,status,folders[folder],date,date);
  sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,?,?,?)")
    .run(id,body,revision,checksum(body));
  if('tag' in doc) sql.prepare('INSERT INTO record_tags(record_id,tag_id) VALUES(?,?)').run(id,'bench-examples');
  if(!body || status==='archived') continue;
  const text='indexRevision' in doc ? '# Index publication lag\n\nLaserFinch-Obsolete control is orange.' : body;
  const indexedRevision='indexRevision' in doc ? doc.indexRevision : revision;
  const projection=name+'\n'+text;
  for(const [ordinal, span] of paragraphChunkSpans(projection).entries()){
    const vectorId=namespace+'-'+id.slice(0,8)+'-'+String(chunks.length);
    const start=Math.max(0,span.start-name.length-1);
    const end=Math.max(0,span.end-name.length-1);
    // Matches the baseline semantic projection and its published source offsets.
    published.run(vectorId,id,indexedRevision,ordinal,span.text,start,end);
    chunks.push({id:vectorId,input:'title: '+name.replace(/\.md$/i,'')+' | text: '+span.text,
      metadata:{record_id:id,revision:indexedRevision,chunk_index:ordinal}});
  }
}
if(options['with-lexical-index']){
  await enqueueLexicalBackfill(sqlFixture.env,30);
  while(sqlFixture.count('search_lexical_jobs')){
    const tick=await processLexicalIndex(sqlFixture.env,3);
    assert.ok(tick.advanced && !tick.failures,'Lexical benchmark setup stalled');
  }
}

type Search = (env:Env, input:Omit<SearchCase,'id'|'intent'|'evidence'|'split'|'scope'> & SearchCase['scope'] & {
  limit:number; granularity?:string;rerank?:boolean;
})=>Promise<{results:Hit[];degraded?:boolean;unavailableChannels?:string[]}>;
const implementation = (await import(pathToFileURL(resolve(options.implementation!)).href)).search as Search;
const chosen=new Set(options.cases?.split(',')??[]);
const suite=cases.filter(test=>(!chosen.size || chosen.has(test.id)) && (!options.split || test.split===options.split) &&
  (options.cloud || test.mode==='literal'||test.mode==='metadata'||test.intent==='empty'));
assert.ok(suite.length,'No queries selected');
const kValues=[5,10,20] as const;
function score(test:SearchCase, hits:Hit[]) {
  const relevantIds = new Set(test.evidence.map(judg=>documentIds[judg.doc]));
  const covered = new Set<number>();
  const gains:number[]=[];
  let located=0, invalid=0, leaked=0;
  for(const hit of hits){
    const doc=corpus.get(hit.id);
    const stale=!doc || hit.revision!==revisionOf(hit.id) || doc.status==='archived' ||
      Boolean(test.scope?.folderId && folders[doc.folder]!==test.scope.folderId) ||
      Boolean(test.scope?.collectionRule?.folder && folders[doc.folder]!==test.scope.collectionRule.folder.id) ||
      Boolean(test.scope?.tag && (!('tag' in doc) || doc.tag!==test.scope.tag)) ||
      Boolean(test.scope?.status && doc.status!==test.scope.status);
    if(stale) leaked++;
    if(doc && hit.lineStart!==undefined && hit.lineEnd!==undefined){
      const lines=doc.body.split(/\r\n|\r|\n/);
      const available=lines.slice(hit.lineStart-1,hit.lineEnd).join('\n');
      const normalized=hit.snippet.replace(/\r\n|\r/g,'\n').trim();
      const validSpan=hit.sourceStart===undefined || (Number.isInteger(hit.sourceStart) &&
        hit.sourceStart>=0 && hit.sourceEnd!==undefined && hit.sourceEnd>hit.sourceStart && hit.sourceEnd<=doc.body.length &&
        doc.body.slice(0,hit.sourceStart).split(/\r\n|\r|\n/).length===hit.lineStart &&
        doc.body.slice(0,hit.sourceEnd-1).split(/\r\n|\r|\n/).length===hit.lineEnd);
      const context=hit.snippetContext;
      const validSnippet=context?context.start>=0 && context.end<=doc.body.length &&
        hit.snippet===(context.prefix??'')+doc.body.slice(context.start,context.end) &&
        (!context.prefix || doc.body.slice(0,context.start).replace(/\r\n|\r/g,'\n').includes(context.prefix))
        :available.includes(normalized);
      if(validSpan && hit.lineStart>=1 && hit.lineEnd<=lines.length && normalized && validSnippet) located++;
      else invalid++;
    }
    const matches = stale ? [] : test.evidence.flatMap((judg,index)=>{
      if(covered.has(index)||hit.id!==documentIds[judg.doc]) return [];
      if(!judg.lines || (hit.lineStart!==undefined && hit.lineEnd!==undefined &&
        hit.lineStart<=judg.lines[0] && hit.lineEnd>=judg.lines[1])) return [{index,grade:judg.grade}];
      return [];
    });
    // A single large highlight cannot claim several independent answer slots.
    const chosen=matches.sort((a,b)=>b.grade-a.grade)[0];
    if(chosen) covered.add(chosen.index);
    gains.push(chosen?.grade??0);
  }
  const answerCount=test.evidence.filter(judg=>judg.grade===2).length;
  const ideal=test.evidence.map(judg=>judg.grade).sort((a,b)=>b-a);
  const dcg=(scores:number[],k:number)=>scores.slice(0,k).reduce((sum,grade,i)=>sum+(2**grade-1)/Math.log2(i+2),0);
  const at=kValues.map(k=>{
    const distinct=gains.slice(0,k).filter(grade=>grade===2).length;
    return {k,distinct,recall:answerCount?distinct/answerCount:null,
      ndcg:ideal.length?dcg(gains,k)/dcg(ideal,k):null};
  });
  const first=gains.indexOf(2);
  return {at,mrr:answerCount?(first===-1?0:1/(first+1)):null,located,invalid,leaked,returned:hits.length,
    noAnswerReturned:!test.evidence.length?hits.length>0:null,
    docRecall:relevantIds.size?new Set(hits.slice(0,10).filter(hit=>relevantIds.has(hit.id)&&hit.revision===revisionOf(hit.id)).map(hit=>hit.id)).size/relevantIds.size:null};
}
const entries=[];
try {
  if(options.cloud){
    if(!options.exact){
      const remote=await cf<{name:string;config:{dimensions:number}}>(vzRoute);
      assert.equal(remote.name,index);
      assert.equal(remote.config.dimensions,512);
    }
    for(let i=0;i<chunks.length;i+=8){
      const batch=chunks.slice(i,i+8);
      const embedded=await embed(env,batch.map(chunk=>chunk.input));
      if(options.exact){
        pool.push(...batch.map(({id,metadata},j)=>({id,metadata,values:embedded[j]!})));
        continue;
      }
      // Keep the list before the write. A successful upload can precede a network timeout.
      vectors.push(...batch.map(chunk=>chunk.id));
      await cf(vzRoute+'/upsert',batch.map(({id,metadata},j)=>JSON.stringify({id,metadata,namespace,values:embedded[j]})).join('\n'),true);
    }
    if(options.exact){
      const prompts=suite.filter(test=>test.query.trim() && !['literal','metadata'].includes(test.mode))
        .map(test=>'task: search result | query: '+test.query.trim());
      for(let i=0;i<prompts.length;i+=8)await embed(env,prompts.slice(i,i+8));
    }
    const [probe]=await embed(env,['task: search result | query: Kestrel snapshots']);
    let ready=false;
    for(let i=0;i<65;i++){
      const all=await env.VECTORIZE.query(probe!,{topK:50,returnMetadata:'all'});
      const idOnly=await env.VECTORIZE.query(probe!,{topK:100,returnMetadata:'none'});
      ready=all.matches.length===Math.min(50,chunks.length) && idOnly.matches.length===Math.min(100,chunks.length);
      if(ready){
        console.error(JSON.stringify({annReady:true,full:all.matches.length,idOnly:idOnly.matches.length,chunks:chunks.length,
          first50Overlap:all.matches.filter(match=>idOnly.matches.slice(0,50).some(candidate=>match.id===candidate.id)).length}));
        break;
      }
      if(i%10===0)console.error(JSON.stringify({annReady:false,full:all.matches.length,idOnly:idOnly.matches.length,attempt:i+1}));
      await new Promise(resolve=>setTimeout(resolve,3000));
    }
    assert.ok(ready,'Isolated ANN did not return the seeded candidate counts before the deadline');
  }
  const setup={...calls,vectorRanks:undefined,chunks:chunks.length};
  console.error(JSON.stringify({setup}));
  for(const test of suite){
    calls=trace();
    const start=performance.now();
    const cpu=process.cpuUsage();
    let hits:Hit[]=[];
    let error:string|undefined;
    let degraded:string[]|undefined;
    try{
      const response=await implementation(env,{query:test.query,mode:test.mode,limit:20,...test.scope,rerank:options.rerank,
        ...(options.granularity?{granularity:options.granularity}:{})});
      degraded=response.unavailableChannels;
      hits=response.results.flatMap(hit=>hit.passages??[hit]);
    }catch(failure){
      error=String((failure as {code?:string})?.code ?? failure);
    }
    const elapsed=performance.now()-start;
    const {user,system}=process.cpuUsage(cpu);
    const scored=hits.filter(hit=>hit.firstStageRank!==undefined);
    const pure=[...scored].sort((a,b)=>b.rerankScore!-a.rerankScore!||a.firstStageRank!-b.firstStageRank!);
    const initial=[...scored].sort((a,b)=>a.firstStageRank!-b.firstStageRank!);
    const ordered=(subset:Hit[])=>{
      let next=0;
      return hits.map(hit=>hit.firstStageRank===undefined?hit:subset[next++]!);
    };
    const uncertain=initial.length>1 && initial[0]!.score-initial[1]!.score<.04;
    const comparison=options.rerank?{
      pure:score(test,ordered(pure)).at,
      gated:score(test,uncertain?hits:ordered(initial)).at,
    }:undefined;
    entries.push({id:test.id,split:test.split,mode:test.mode,intent:test.intent,wallMs:elapsed,nodeCpuMs:(user+system)/1000,
      ...calls,...score(test,hits),error,degraded,comparison,
      ranked:hits.map(({id, revision, lineStart, lineEnd, source, score,rerankScore,firstStageRank})=>({id,revision,lineStart,lineEnd,source,score,rerankScore,firstStageRank}))});
  }
  const mean=(values:Array<number|null>)=>{
    const present=values.filter(value=>value!==null);
    return present.length ? present.reduce((sum,value)=>sum+value,0)/present.length : null;
  };
  const percentile=(values:number[],p:number)=>[...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]??null;
  const summaries=Object.fromEntries(['tune','locked'].map(split=>{
    const splitEntries=entries.filter(entry=>entry.split===split);
    return [split,{
      queries:splitEntries.length,errors:splitEntries.filter(entry=>entry.error && entry.id!=='empty-query').length,
      unexpectedEmptyQuerySuccess:splitEntries.some(entry=>entry.id==='empty-query' && entry.error!=='EMPTY_QUERY'),
      degraded:splitEntries.filter(entry=>entry.degraded?.length).length,sourceChecks:{
        located:splitEntries.reduce((sum,entry)=>sum+entry.located,0), invalid:splitEntries.reduce((sum,entry)=>sum+entry.invalid,0),
        leaked:splitEntries.reduce((sum,entry)=>sum+entry.leaked,0), returned:splitEntries.reduce((sum,entry)=>sum+entry.returned,0),
      },
      passage:kValues.map((k,i)=>({k,recall:mean(splitEntries.map(entry=>entry.at[i]!.recall)),
        ndcg:mean(splitEntries.map(entry=>entry.at[i]!.ndcg)),distinct:mean(splitEntries.map(entry=>entry.at[i]!.distinct))})),
      mrr:mean(splitEntries.map(entry=>entry.mrr)),docRecall10:mean(splitEntries.map(entry=>entry.docRecall)),
      rerankComparison:options.rerank?Object.fromEntries((['pure','gated'] as const).map(policy=>[
        policy,kValues.map((k,i)=>({k,recall:mean(splitEntries.map(entry=>entry.comparison?.[policy][i]?.recall??null)),
          ndcg:mean(splitEntries.map(entry=>entry.comparison?.[policy][i]?.ndcg??null))})),
      ])):undefined,
      falsePositiveRate:mean(splitEntries.map(entry=>entry.noAnswerReturned===null?null:Number(entry.noAnswerReturned))),
      timings:Object.fromEntries([...new Set(splitEntries.map(entry=>entry.mode))].map(mode=>{
        const modeEntries=splitEntries.filter(entry=>entry.mode===mode);
        return [mode,{p50:percentile(modeEntries.map(entry=>entry.wallMs),.5),p95:percentile(modeEntries.map(entry=>entry.wallMs),.95),
          nodeCpuP95:percentile(modeEntries.map(entry=>entry.nodeCpuMs),.95),
          d1Queries:mean(modeEntries.map(entry=>entry.d1Queries)),embeddingCalls:mean(modeEntries.map(entry=>entry.embeddingCalls)),
          vectorCalls:mean(modeEntries.map(entry=>entry.vectorCalls)),rerankCalls:modeEntries.reduce((sum,entry)=>sum+entry.rerankCalls,0),
          rerankP95:percentile(modeEntries.flatMap(entry=>entry.rerankMs===undefined?[]:[entry.rerankMs]),.95),
          rerankTokens:modeEntries.reduce((sum,entry)=>sum+(entry.rerankTokens??0),0)}];
      })),
    }];
  }));
  const report={
    base:baseline,implementation:options.implementation,granularity:options.granularity??'implicit document',
    model:options.cloud?EMBEDDING_MODEL:null,
    environment:options.exact?'Node + local SQLite + fixed Gemma embeddings and exact cosine':
      options.cloud?'Node + local SQLite + isolated Vectorize and Workers AI REST':'Node + local SQLite (lexical subset)',
    corpusHashes:[...corpus].map(([id, doc])=>({id,revision:doc.revision,sha256:checksum(doc.body)})),
    labelsHash:checksum(readFileSync(new URL('./corpus.ts',import.meta.url),'utf8').replace(/\r\n/g,'\n')),
    setup,summaries,entries,
  };
  if(options.output) writeFileSync(options.output,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({base:baseline,summaries},null,2));
}finally{
  if(options.cache)writeFileSync(options.cache,JSON.stringify(Object.fromEntries(embeddingCache)));
  for(let i=0;i<vectors.length;i+=20) await cf(vzRoute+'/delete_by_ids',{ids:vectors.slice(i,i+20)});
  sql.close();
}
