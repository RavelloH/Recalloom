import assert from 'node:assert/strict';
import test from 'node:test';
import {search} from '../src/search.js';
import {enqueueLexicalBackfill,processLexicalIndex} from '../src/search-lexical-index.js';
import type {Env} from '../src/types.js';
import {memoryFixture} from './memory-fixture.js';

const date='2026-12-30T04:00:00.000Z';
const main='ab123456-1234-4abc-8abc-123456789abc';
const other='ab123456-4321-4abc-8abc-123456789abc';
const absent='dddddddd-1111-4111-8111-dddddddddddd';
const folder='folder';
const hash='7afb423674fc50007c12c91b9d8dcaf511ab3df8';

function setup(){
 const f=memoryFixture();
 const sql=f.sql;
 sql.prepare("INSERT INTO folders(id,name,created_at,updated_at) VALUES(?,'Project',?,?)").run(folder,date,date);
 function seed(id:string,name:string,body:string,folderId:string|null=null,updatedAt=date){
  sql.prepare("INSERT INTO records(id,name,kind,folder_id,created_at,updated_at) VALUES(?,?,'document',?,?,?)").run(id,name,folderId,date,updatedAt);
  sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,?,1,'fixture')").run(id,body);
 }
 let embeddings=0;
 const calls:number[]=[];
 function vectors(matches:Array<{id:string;score:number;metadata?:Record<string,unknown>}>,failAfter=Infinity){
  Object.assign(f.env,{
   AI:{run:async()=>{embeddings++;return {data:[{embedding:new Array<number>(512).fill(.1)}]};}},
   VECTORIZE:{query:async(_vector:number[],options:VectorizeQueryOptions)=>{
    calls.push(options.topK!);
    if(calls.length>failAfter)throw new Error('Vectorize retry unavailable');
    return {matches:matches.slice(0,options.topK)};
   }},
  });
 }
 vectors([]);
 function chunk(id:string,recordId:string,ordinal:number,content:string,start:number|null,end:number|null,revision=1){
  sql.prepare('INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end) VALUES(?,?,?,?,?,?,?)')
   .run(id,recordId,revision,ordinal,content,start,end);
 }
 return {...f,seed,chunk,vectors,calls,embeddings:()=>embeddings};
}

test('structured text remains searchable when there is no visible navigation match',async()=>{
 const f=setup();
 try{
  f.seed(main,'Deploy.md','Deployment commit deadbeef. Routes /submit and /api/collect. Identifier session_id. '+hash+
   ' and abc1234. Reference '+absent+'. Open docs/legacy-config.ts.',folder);
  f.seed(other,'Hidden.md','Another path with no relevant token.');
  await processLexicalIndex(f.env,3);
  for(const query of ['deadbeef','abc1234',hash,'/submit','/api/collect','session_id','docs/legacy-config.ts',absent]){
   for(const granularity of [undefined,'document','passage','grouped'] as const){
    const result=await search(f.env,{query,mode:'auto',granularity,folderId:folder});
    assert.equal(result.results[0]?.id,main,query+' '+granularity);
    assert.ok(result.results[0]?.snippet.toLowerCase().includes(query.toLowerCase()),query);
   }
  }
  for(const query of [main,'/Project/Deploy.md','ab123456']){
   const result=await search(f.env,{query,granularity:'passage',folderId:folder});
   assert.equal(result.navigation?.match,'exact',query);
   assert.equal(result.results[0]?.id,main);
  }
  const ambiguous=await search(f.env,{query:'ab123456'});
  assert.equal(ambiguous.navigation?.match,'ambiguous');
  assert.equal(ambiguous.count,2);
  for(const query of ['/absent','badf0000',other,'/Hidden.md','missing_path']){
   const result=await search(f.env,{query,folderId:folder});
   assert.equal(result.count,0,query);
  }
  assert.equal(f.embeddings(),0);
 }finally{f.sql.close();}
});

test('structured queries isolate literal and BM25 failures in every result shape',async()=>{
 const f=setup();
 try{
  f.seed(main,'Deploy.md','Deployment uses deadbeef and ／ｓｕｂｍｉｔ.',folder);
  f.seed(other,'Outside.md','A different record contains deadbeef.');
  await processLexicalIndex(f.env,3);
  const prepare=f.env.DB.prepare.bind(f.env.DB);
  let failLiteral=false,failBm25=false;
  f.env.DB.prepare=(sql:string)=>{
   if((failLiteral&&sql.includes('AS matchPosition'))||(failBm25&&sql.includes('search_lexical_fts MATCH'))){
    throw new Error('injected search channel failure');
   }
   return prepare(sql);
  };
  for(const granularity of [undefined,'document','passage','grouped'] as const){
   const scoped={granularity,folderId:folder};
   failLiteral=true;failBm25=false;
   for(const query of ['deadbeef','/submit']){
    const result=await search(f.env,{...scoped,query});
    assert.deepEqual(result.results.map(hit=>hit.id),[main]);
    assert.equal(result.degraded,true);
    assert.deepEqual(result.unavailableChannels,['literal']);
   }
   failLiteral=false;failBm25=true;
   const literal=await search(f.env,{...scoped,query:'deadbeef'});
   assert.deepEqual(literal.results.map(hit=>hit.id),[main]);
   assert.equal(literal.degraded,undefined);
   const uncertain=await search(f.env,{...scoped,query:'absent_hash'});
   assert.equal(uncertain.count,0);
   assert.equal(uncertain.degraded,true);
   assert.deepEqual(uncertain.unavailableChannels,['bm25']);
   failLiteral=true;
   const unavailable=await search(f.env,{...scoped,query:'/absent'});
   assert.equal(unavailable.count,0);
   assert.equal(unavailable.navigation,undefined);
   assert.equal(unavailable.degraded,true);
   assert.deepEqual(unavailable.unavailableChannels,['literal','bm25']);
   const exact=await search(f.env,{...scoped,query:'/Project/Deploy.md'});
   assert.equal(exact.navigation?.match,'exact');
   assert.equal(exact.degraded,undefined);
  }
  assert.equal(f.embeddings(),0);
 }finally{f.sql.close();}
});

test('six large records and a later short record retain bounded tail evidence',async()=>{
 const f=setup();
 try{
  const large='汉'.repeat(448000)+'😀\r\n# 尾注\r\n校准 needle 在末尾。';
  for(let i=0;i<6;i++)f.seed('large-'+i,'Long '+i+'.md',large,folder,'2026-12-30T04:00:00.000Z');
  const shorter='This short note has needle.';
  f.seed('short','Short.md',shorter,folder,'2026-12-29T04:00:00.000Z');
  for(const granularity of [undefined,'document','passage','grouped'] as const){
   const result=await search(f.env,{query:'needle',mode:'literal',folderId:folder,limit:10,granularity});
   assert.equal(result.count,7,granularity);
   assert.ok(result.results.some(hit=>hit.id==='short'));
   for(const hit of result.results){
    assert.ok(hit.snippet.includes('needle'));
    assert.ok(hit.snippet.length<=1800);
    if(hit.id==='short')continue;
    assert.ok(large.slice(hit.sourceStart,hit.sourceEnd).includes('needle'));
    assert.equal(hit.lineEnd,3);
   }
  }
 }finally{f.sql.close();}
});

test('saturated global ANN expands after document aggregation with one embedding',async()=>{
 const f=setup();
 try{
  const a=Array.from({length:20},(_,i)=>'independent evidence number '+i+'.').join('\n');
  const b='another source with independent evidence.';
  f.seed(main,'A.md',a,folder);
  f.seed(other,'B.md',b,folder);
  const matches=[];
  let offset=0;
  for(const [i,line] of a.split('\n').entries()){
   f.chunk('a'+i,main,i,line,offset,offset+line.length);
   offset+=line.length+1;
   matches.push({id:'a'+i,score:.98,metadata:{record_id:main,revision:1}});
  }
  f.chunk('b',other,0,b,0,b.length);
  matches.push({id:'b',score:.91,metadata:{record_id:other,revision:1}});
  f.vectors(matches);
  const result=await search(f.env,{query:'evidence',mode:'semantic',granularity:'document',limit:2});
  assert.deepEqual(result.results.map(hit=>hit.id),[main,other]);
  assert.deepEqual(f.calls,[20,40]);
  assert.equal(f.embeddings(),1);
 }finally{f.sql.close();}
});

test('ANN expands for verified independent passages across stale, overlapping and filtered candidates',async()=>{
 const f=setup();
 try{
  const a='A single independent span with evidence.';
  const b='Another verified span has independent evidence.';
  const c='Outside the requested scope.';
  f.seed(main,'A.md',a,folder);
  f.seed(other,'B.md',b,folder);
  f.seed(absent,'C.md',c);
  const matches:Array<{id:string;score:number;metadata?:Record<string,unknown>}>=[];
  for(let i=0;i<17;i++){
   f.chunk('duplicate-'+i,main,i,a,0,a.length);
   matches.push({id:'duplicate-'+i,score:.99,metadata:{record_id:main,revision:1}});
  }
  f.chunk('stale',other,30,b,0,b.length,2);
  f.chunk('invalid',main,42,'wrong source',0,a.length);
  f.chunk('scope',absent,0,c,0,c.length);
  f.chunk('weak',other,20,b,0,b.length);
  f.chunk('valid',other,0,b,0,b.length);
  matches.push({id:'stale',score:.98,metadata:{record_id:other,revision:2}},
   {id:'invalid',score:.97,metadata:{record_id:main,revision:1}},{id:'scope',score:.96,metadata:{record_id:absent,revision:1}},
   {id:'valid',score:.91,metadata:{record_id:other,revision:1}},{id:'weak',score:.25,metadata:{record_id:other,revision:1}});
  f.vectors(matches);
  for(const granularity of ['passage','grouped',undefined] as const){
   f.calls.length=0;
   const result=await search(f.env,{query:'evidence',mode:'semantic',granularity,limit:2,folderId:folder});
   assert.deepEqual(result.results.map(hit=>hit.id),[main,other]);
   assert.ok(result.results.every(hit=>hit.sourceStart===0 && !hit.locationDegraded));
   assert.deepEqual(f.calls,[20,40]);
  }
  f.calls.length=0;
  f.vectors(matches,1);
  const partial=await search(f.env,{query:'evidence',mode:'semantic',granularity:'passage',limit:2,folderId:folder});
  assert.equal(partial.results[0]?.id,main);
  assert.equal(partial.semanticExpansionUnavailable,true);
  assert.equal(partial.degraded,true);
  assert.deepEqual(f.calls,[20,40]);
  assert.equal(f.embeddings(),4);
 }finally{f.sql.close();}
});

test('mixed-source budget skips large late fits and reports the partial result',async()=>{
 const f=setup();
 try{
  const large='汉'.repeat(448000)+'🪶\r\nneedle';
  const short='needle in a later short record.';
  const matches:Array<{id:string;score:number}>=[];
  for(let i=0;i<11;i++){
   const id='big-'+i.toString().padStart(2,'0');
   f.seed(id,'Big '+i+'.md',large,folder);
   f.chunk(id,id,0,'needle',null,null);
   matches.push({id,score:.98-i*.001});
  }
  f.seed('later','Later.md',short,folder,'2026-12-29T00:00:00.000Z');
  f.chunk('later','later',0,short,0,short.length);
  matches.push({id:'later',score:.92});
  f.vectors(matches);
  const result=await search(f.env,{query:'needle',mode:'auto',limit:15,granularity:'passage',folderId:folder});
  assert.ok(result.results.some(hit=>hit.id==='later'));
  assert.ok(result.results.some(hit=>hit.id==='big-00'));
  assert.equal(result.partialResults?.sourceBudget,true);
  assert.equal(result.degraded,true);
 }finally{f.sql.close();}
});

test('known lexical and ANN spans use bounded UTF-16 source windows and reuse them on expansion',async()=>{
 const f=setup();
 try{
  const prefix='汉字🪶\r\n'.repeat(18_000);
  const passage='尾部校准 Target validation evidence.';
  const content=prefix+passage;
  f.seed(main,'Long.md',content,folder);
  f.seed(other,'Short.md','Another validation result.',folder);
  await enqueueLexicalBackfill(f.env,30);
  for(let i=0;i<15;i++)await processLexicalIndex(f.env,3);
  const matches=[];
  for(let i=0;i<20;i++){
   f.chunk('long-'+i,main,i,passage,prefix.length,content.length);
   matches.push({id:'long-'+i,score:.99});
  }
  f.chunk('short',other,0,'Another validation result.',0,'Another validation result.'.length);
  matches.push({id:'short',score:.93});
  f.vectors(matches);
  let windows=0,fullReads=0;
  const prepare=f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare=(sql:string)=>{
   if(sql.includes('positions(ordinal,lo,hi,probe)'))windows++;
   if(sql.includes('SELECT r.id,r.name,r.status,c.revision,c.content'))fullReads++;
   return prepare(sql);
  };
  const lexical=await search(f.env,{query:'尾部校准',mode:'lexical',granularity:'passage',folderId:folder});
  assert.ok(lexical.results[0]?.snippet.includes(passage));
  assert.equal(lexical.results[0]?.lineEnd,18001);
  assert.equal(windows,1);
  const semantic=await search(f.env,{query:'validation',mode:'semantic',granularity:'document',limit:2,folderId:folder});
  assert.deepEqual(semantic.results.map(hit=>hit.id),[main,other]);
  const hit=semantic.results[0]!;
  assert.equal(hit.sourceStart,prefix.length);
  assert.equal(hit.sourceEnd,content.length);
  assert.equal(hit.lineStart,18001);
  assert.equal(hit.lineEnd,18001);
  assert.equal(content.slice(hit.snippetContext!.start,hit.snippetContext!.end),hit.snippet);
  assert.deepEqual(f.calls,[20,40]);
  assert.equal(windows,2);
  assert.equal(fullReads,0);
 }finally{f.sql.close();}
});

test('a healthy mixed query starts ANN and BM25 without a whole-body literal probe',{timeout:3000},async()=>{
 const f=setup();
 try{
  f.seed(main,'Galena.md','Galena calibration involves measuring sensor tolerance.',folder);
  await enqueueLexicalBackfill(f.env,30);
  await processLexicalIndex(f.env);
  const prepare=f.env.DB.prepare.bind(f.env.DB);
  let sawFts=false,scans=0,startedEmbedding=false;
  let completeEmbedding!:()=>void;
  const ftsStarted=new Promise<void>(resolve=>{completeEmbedding=resolve;});
  f.env.DB.prepare=(sql:string)=>{
   if(sql.includes('search_lexical_fts MATCH')){
    sawFts=true;
    completeEmbedding();
   }
   if(sql.includes('AS matchPosition'))scans++;
   return prepare(sql);
  };
  f.env.AI={run:async()=>{
   startedEmbedding=true;
   await ftsStarted;
   return {data:[{embedding:new Array<number>(512).fill(.1)}]};
  }} as unknown as Env['AI'];
  const result=await search(f.env,{query:'Galena sensor tolerance',mode:'auto',granularity:'passage'});
  assert.ok(startedEmbedding&&sawFts);
  assert.equal(scans,0);
  assert.equal(result.results[0]?.id,main);
 }finally{f.sql.close();}
});
