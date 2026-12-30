import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture} from './memory-fixture.js';
import {search} from '../src/search.js';
import {processLexicalIndex} from '../src/search-lexical-index.js';
import {RERANK_MODEL,workersAiReranker} from '../src/search-rerank.js';
import type {Env} from '../src/types.js';

function provider(run:(model:string,input:{contexts:Array<{text:string}>})=>Promise<unknown>){
  return {run} as unknown as Env['AI'];
}

test('Workers AI reranking validates indices, finite values, uniqueness and completeness',async()=>{
  let output:unknown={response:[{id:1,score:.91},{id:0,score:-.03}]};
  const fn=workersAiReranker({AI:provider(async(model,input)=>{
    assert.equal(model,RERANK_MODEL);
    assert.deepEqual(input.contexts,[{text:'first'},{text:'second'}]);
    return output;
  })} as Env);
  assert.deepEqual(await fn('find a use', ['first','second']),[-.03,.91]);
  for(const invalid of [
    [{id:0,score:.8}],
    [{id:0,score:.1},{id:0,score:.1}],
    [{id:0,score:.8},{id:2,score:.1}],
    [{id:0,score:.1},{id:1,score:NaN}],
    [{id:0,score:.1},{id:1,score:'0.2'}],
  ]){
    output={response:invalid};
    await assert.rejects(fn('find a use',['first','second']),/Invalid rerank/);
  }
});

test('rerank is opt-in, keeps evidence unchanged on failure, and checks scope again after inference',async()=>{
  const f=memoryFixture();
  const seed=(id:string,content:string)=>{
    f.sql.prepare("INSERT INTO records(id,name,kind,created_at,updated_at) VALUES(?,?,'document','2026-12-30','2026-12-30')")
      .run(id,id+'.md');
    f.sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,?,1,'fixture')")
      .run(id,content);
  };
  try{
    seed('one','Calibration fixes the allowable distance. '+ ' filler '.repeat(130));
    seed('two','Calibration verifies the target range before use.');
    seed('three','Calibration can need two independent samples.');
    await processLexicalIndex(f.env,3);
    let requests=0;
    f.env.AI=provider(async(model,input)=>{
      requests++;
      assert.equal(model,RERANK_MODEL);
      assert.ok(input.contexts.length<=20);
      assert.ok(input.contexts.every(item=>item.text.length<=760));
      throw Error('Remote unavailable');
    });
    const request={query:'calibration',mode:'lexical' as const,granularity:'passage' as const};
    const first=await search(f.env,request);
    assert.equal(requests,0);
    assert.ok(first.count>=3);
    const failed=await search(f.env,{...request,rerank:true});
    assert.equal(requests,1);
    assert.deepEqual(failed.results,first.results);
    assert.equal(failed.rerankState,'unavailable');
    assert.deepEqual(failed.unavailableChannels,['rerank']);
    f.env.AI=provider(async(_model,input)=>{
      requests++;
      f.sql.exec("UPDATE records SET status='archived' WHERE id='two'");
      return {response:input.contexts.map((_,i)=>({id:i,score:i/10}))};
    });
    const reranked=await search(f.env,{...request,rerank:true});
    assert.equal(reranked.rerankState,'applied');
    assert.equal(requests,2);
    assert.ok(reranked.results.every(hit=>hit.id!=='two' && hit.rerankScore!==undefined));
    const exact=await search(f.env,{query:'one.md',rerank:true,granularity:'passage'});
    assert.equal(exact.navigation?.match,'exact');
    assert.equal(requests,2);
  }finally{f.sql.close();}
});
