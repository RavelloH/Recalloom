import test from 'node:test';
import assert from 'node:assert/strict';
import {search} from '../src/search.js';
import {paragraphChunkSpans} from '../src/search-ranking.js';
import {memoryFixture} from './memory-fixture.js';
import {renderPassages,type SearchCandidate} from '../src/search-passage.js';

const id='4fed99e1-2588-43d4-84ba-06cf32c5a849';
const alternative='4fed99e1-48c4-4774-980c-5b10f85fd449';
const folder='7caab2e7-6a3d-40ee-b5dd-9eed449585fe';
const name='Research.md';
const date='2026-12-30T04:00:00.000Z';
const gap='An ordinary sentence unrelated to the question.\r\n\r\n'.repeat(60);
const document=['# Experiment','', '## Calibration','A robot calibration probe set the range to 21 m. 🪶',
  '',gap,'## Verification','A separate calibration probe verified the reading against a ground reference.'].join('\r\n');

function setup(){
  const f=memoryFixture();
  f.sql.prepare("INSERT INTO folders(id,name,created_at,updated_at) VALUES(?,'Research',?,?)").run(folder,date,date);
  function seed(record:string, title:string, body:string, scope:string|null, status='active'){
    f.sql.prepare("INSERT INTO records(id,name,kind,status,folder_id,created_at,updated_at) VALUES(?,?,'document',?,?,?,?)")
      .run(record,title,status,scope,date,date);
    f.sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,?,2,'fixture')")
      .run(record,body);
  }
  seed(id,name,document,folder);
  const spans=paragraphChunkSpans(name+'\n'+document);
  const prefix=name.length+1;
  for(const [i,span] of spans.entries()){
    f.sql.prepare('INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end) VALUES(?,?,2,?,?,?,?)')
      .run('probe-'+i,id,i,span.text,Math.max(0,span.start-prefix),span.end-prefix);
  }
  let embeds=0;
  const vectorCalls:VectorizeQueryOptions[]=[];
  f.env.AI={run:async()=>{
    embeds++;
    return {data:[{embedding:new Array<number>(512).fill(.1)}]};
  }} as unknown as typeof f.env.AI;
  const indices=spans.flatMap((span,i)=>span.text.includes('calibration probe')?[i]:[]);
  f.env.VECTORIZE={query:async(_vector:number[],options:VectorizeQueryOptions)=>{
    vectorCalls.push(options);
    return {matches:indices.map((i,rank)=>({id:'probe-'+i,score:.94-rank*.01,
      ...(options.returnMetadata==='all'?{metadata:{record_id:id,revision:2}}:{})}))};
  }} as typeof f.env.VECTORIZE;
  return {...f,seed,embeds:()=>embeds,vectorCalls};
}

test('two independent semantic and literal passages retain revision, original location and headings',async()=>{
  const f=setup();
  try{
    for(const mode of ['semantic','literal'] as const){
      const base={query:'calibration probe',mode,limit:10};
      const result=await search(f.env,{...base,granularity:'passage'});
      assert.equal(result.count,2);
      assert.equal(result.documentCount,1);
      assert.equal(result.passageCount,2);
      assert.notEqual(result.results[0]!.passageId,result.results[1]!.passageId);
      for(const hit of result.results){
        assert.equal(hit.path,'/Research/Research.md');
        assert.equal(hit.revision,2);
        assert.ok(hit.sourceStart!==undefined && hit.sourceEnd!==undefined);
        const evidence=document.slice(hit.sourceStart,hit.sourceEnd);
        assert.ok(evidence.includes('calibration probe'));
        const exact=document.split(/\r\n/).slice(hit.lineStart!-1,hit.lineEnd).join('\r\n');
        assert.ok(exact.includes(evidence));
        assert.equal(hit.headingPath?.[0],'Experiment');
        const context=hit.snippetContext!;
        assert.equal(hit.snippet,(context.prefix??'')+document.slice(context.start,context.end));
      }
      const grouped=await search(f.env,{...base,granularity:'grouped'});
      assert.equal(grouped.count,1);
      assert.equal(grouped.passageCount,2);
      assert.equal(grouped.results[0]!.passages?.length,2);
      const bounded=await search(f.env,{...base,granularity:'grouped',passagesPerDocument:1});
      assert.equal(bounded.passageCount,1);
      assert.equal((await search(f.env,base)).count,1);
    }
    assert.deepEqual(f.vectorCalls.map(call=>call.returnMetadata),['none','none','none','all']);
  }finally{f.sql.close();}
});

test('exact path, UUID, title and scoped prefix avoid models and expose ambiguity',async()=>{
  const f=setup();
  try{
    f.seed(alternative,name,'Another source with the same file name.',null);
    for(const query of [id,'/Research/Research.md',id.slice(0,13),name]){
      const result=await search(f.env,{query,folderId:folder,granularity:'passage'});
      assert.equal(result.results[0]?.id,id,query);
      assert.equal(result.navigation?.match,'exact',query);
    }
    const ambiguous=await search(f.env,{query:id.slice(0,8),granularity:'passage'});
    assert.equal(ambiguous.navigation?.match,'ambiguous');
    assert.deepEqual(new Set(ambiguous.results.map(hit=>hit.id)),new Set([id,alternative]));
    assert.equal((await search(f.env,{query:name,granularity:'passage'})).navigation?.match,'ambiguous');
    assert.equal((await search(f.env,{query:id,status:'superseded'})).count,0);
    assert.equal(f.embeds(),0);
  }finally{f.sql.close();}
});

test('a near tie can diversify adjacent results without dropping a second independent passage',async()=>{
  const source='First observation.\n\nSecond observation.';
  const docs=new Map([
    ['a',{name:'a.md',revision:1,status:'active',content:source}],
    ['b',{name:'b.md',revision:1,status:'active',content:'Other observation.'}],
  ]);
  const row=(id:string,score:number,start:number,end:number):SearchCandidate=>({
    id,name:id+'.md',revision:1,status:'active',kind:'document',score,semanticScore:score,source:'semantic',
    sourceText:docs.get(id)!.content.slice(start,end),sourceSpan:{start,end},
  });
  const rows=[row('a',.95,0,18),row('a',.94,20,source.length),row('b',.932,0,18)];
  const result=await renderPassages('observation',rows,docs,'passage',3,3,false);
  assert.deepEqual(result.results.map(hit=>hit.id),['a','b','a']);
  assert.equal(result.passageCount,3);
  const precise=await renderPassages('observation',[...rows.slice(0,2),row('b',.91,0,18)],docs,'passage',3,3,false);
  assert.deepEqual(precise.results.map(hit=>hit.id),['a','a','b']);
});

test('ID-only D1 authority excludes stale generations and flags unverifiable legacy positions',async()=>{
  const f=setup();
  try{
    f.sql.exec('UPDATE search_settings SET max_result_limit=30 WHERE id=1');
    const input={query:'calibration probe',mode:'semantic' as const,granularity:'passage' as const,limit:30};
    f.sql.prepare("UPDATE search_chunks SET source_start=NULL,source_end=NULL,chunk_index=99,content='original location lost' WHERE chunk_id='probe-0'").run();
    const found=await search(f.env,input);
    assert.equal(f.vectorCalls[0]?.topK,100);
    assert.ok(found.results.some(hit=>hit.locationDegraded && hit.lineStart===undefined && hit.sourceStart===undefined));
    f.sql.prepare("UPDATE record_contents SET content='Revision 3',revision=3 WHERE record_id=?").run(id);
    assert.equal((await search(f.env,input)).count,0);
  }finally{f.sql.close();}
});

test('scoped semantic retrieval expands topK at most once and reuses its embedding',async()=>{
  const f=setup();
  try{
    const calls:number[]=[];
    f.env.VECTORIZE={query:async(_vector:number[],options:VectorizeQueryOptions)=>{
      calls.push(options.topK!);
      const matches=Array.from({length:20},(_,index)=>({id:'out-of-scope-'+index,score:.99}));
      if(options.topK===40)matches.push({id:'probe-0',score:.95});
      return {matches};
    }} as typeof f.env.VECTORIZE;
    const scoped=await search(f.env,{
      query:'calibration',mode:'semantic',granularity:'passage',folderId:folder,limit:1,
    });
    assert.deepEqual(calls,[20,40]);
    assert.equal(f.embeds(),1);
    assert.equal(scoped.results[0]?.id,id);
    assert.equal(scoped.count,1);
  }finally{f.sql.close();}
});
