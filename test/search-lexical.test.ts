import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture} from './memory-fixture.js';
import {search} from '../src/search.js';
import {enqueueLexicalBackfill,lexicalIndexDiagnostics,processLexicalIndex,retireLexicalChunks} from '../src/search-lexical-index.js';
import {lexicalMatch} from '../src/search-lexical-tokens.js';

const date='2026-12-30T04:00:00.000Z';
function setup(legacy=false){
  const f=memoryFixture(legacy?'0046_record_neighbors.sql':undefined);
  const seed=(id:string,content:string,folder:string|null=null)=>{
    f.sql.prepare("INSERT INTO records(id,name,kind,folder_id,created_at,updated_at) VALUES(?,?,'document',?,?,?)")
      .run(id,id+'.md',folder,date,date);
    f.sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,?,1,'synthetic')")
      .run(id,content);
  };
  const update=(id:string,content:string)=>{
    f.sql.prepare("UPDATE record_contents SET content=?,revision=revision+1 WHERE record_id=?").run(content,id);
  };
  const drain=async()=>{
    for(let i=0;i<60;i++){
      if(!f.count('search_lexical_jobs'))return;
      const result=await processLexicalIndex(f.env);
      assert.equal(result.failures,0,JSON.stringify(await lexicalIndexDiagnostics(f.env)));
      assert.equal(result.advanced,1);
    }
    assert.fail('Lexical job stalled');
  };
  const find=(query:string,folderId?:string)=>search(f.env,{query,folderId,granularity:'passage',mode:'lexical'});
  return {...f,seed,update,drain,find};
}

test('lexical two-character Chinese, technical tokens, and scope work without AI',async()=>{
  const f=setup();
  try{
    f.sql.prepare('INSERT INTO folders(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('allowed','Allowed',date,date);
    for(let i=0;i<32;i++)f.seed('distractor-'+i,'霜桥 rotate_queue_v7 -- head');
    f.seed('proper','第一段霜桥 rotate_queue_v7。\r\n\r\n'+
      'The delivery paperwork was sorted by day without additional concerns.\r\n\r\n'.repeat(62)+
      '末尾另有霜桥。 #relay-ready @agent/cold-start','allowed');
    const lag=await f.find('霜桥','allowed');
    assert.equal(lag.count,0);
    assert.equal(lag.lexicalIndexMayLag,true);
    await f.drain();
    const result=await f.find('霜桥','allowed');
    assert.equal(result.count,2);
    assert.ok(result.results.every(hit=>hit.id==='proper'&&hit.revision===1 && hit.matchSources?.includes('bm25')));
    for(const hit of result.results)assert.ok(hit.evidence?.every(range=>range.end>range.start));
    assert.equal((await f.find('rotate_queue_v7','allowed')).results[0]?.id,'proper');
    assert.equal((await f.find('@agent/cold-start','allowed')).results[0]?.id,'proper');
    assert.equal(lexicalMatch('!! ` ** \\'), '');
    assert.equal(lexicalMatch('name:"foo" OR bar*'), '"name" OR "foo" OR "or" OR "bar"');
    assert.doesNotThrow(()=>f.sql.prepare('SELECT * FROM search_lexical_fts WHERE search_lexical_fts MATCH ?').all(lexicalMatch('" ** ( name:^) NOT bar')));
  }finally{f.sql.close();}
});

test('bounded backfill and edit races only publish the newest complete generation',async()=>{
  const f=setup(true);
  try{
    f.seed('old','legacy evidence');
    const {readFileSync}=await import('node:fs');
    f.sql.exec(readFileSync('migrations/0047_search_lexical.sql','utf8'));
    assert.equal(f.count('search_lexical_jobs'),0);
    assert.deepEqual(await enqueueLexicalBackfill(f.env,1),{enqueued:1,complete:false});
    assert.deepEqual(await enqueueLexicalBackfill(f.env,1),{enqueued:0,complete:true});
    assert.deepEqual(await enqueueLexicalBackfill(f.env,1),{enqueued:0,complete:true});
    await f.drain();
    assert.equal((await f.find('legacy')).lexicalIndexMayLag,false);
    f.update('old','stale copper sentence.\n\n'.repeat(900));
    await processLexicalIndex(f.env);
    assert.equal(f.count('search_lexical_publications','revision=2'),0);
    f.onWriteBatch(()=>f.update('old','Current revision only reports platinum.'));
    const raced=await processLexicalIndex(f.env);
    assert.equal(raced.advanced,0);
    assert.equal((await f.find('copper')).count,0);
    await f.drain();
    assert.equal((await f.find('platinum')).results[0]?.revision,3);
    while(await retireLexicalChunks(f.env)){}
    assert.equal(f.count('search_lexical_chunks'),1);
    assert.equal(f.count('search_lexical_fts'),1);
  }finally{f.sql.close();}
});

test('rename, move, archive, restore and delete use current scope and retire only unused rows',async()=>{
  const f=setup();
  try{
    f.sql.prepare('INSERT INTO folders(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('new','New',date,date);
    f.seed('doc','独立原文。The relay is violet.');
    await f.drain();
    assert.equal((await f.find('violet')).count,1);
    f.sql.exec("UPDATE records SET name='newtitle.md',folder_id='new' WHERE id='doc'");
    assert.equal((await f.find('violet')).count,0);
    await f.drain();
    assert.equal((await f.find('newtitle','new')).results[0]?.path,'/New/newtitle.md');
    f.sql.exec("UPDATE records SET status='archived' WHERE id='doc'");
    assert.equal((await f.find('violet')).count,0);
    f.sql.exec("UPDATE records SET status='active' WHERE id='doc'");
    assert.equal((await f.find('violet')).count,1);
    f.sql.exec("DELETE FROM records WHERE id='doc'");
    assert.equal((await f.find('violet')).count,0);
    for(let i=0;i<10 && f.count('search_lexical_retired');i++)await retireLexicalChunks(f.env);
    assert.equal(f.count('search_lexical_fts'),0);
  }finally{f.sql.close();}
});

test('an explicit unavailable FTS reader fails instead of reporting a successful empty search',async()=>{
  const f=setup(true);
  try{
    await assert.rejects(f.find('reference'),/no such table/);
  }finally{f.sql.close();}
});

test('hybrid combines overlapping lexical and semantic evidence and exposes separate failures',async()=>{
  const f=setup();
  try{
    const body='Robot calibration determines the usable range before launch.';
    f.seed('unit',body);
    await f.drain();
    f.sql.prepare(`INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end)
      VALUES('sample','unit',1,0,?,0,?)`).run('unit.md\n'+body,body.length);
    f.env.AI={run:async()=>({data:[{embedding:new Array<number>(512).fill(.1)}]})} as unknown as typeof f.env.AI;
    const goodVector={query:async()=>({matches:[{id:'sample',score:.93}]})} as unknown as typeof f.env.VECTORIZE;
    f.env.VECTORIZE=goodVector;
    const input={query:'calibration range',mode:'hybrid' as const,granularity:'passage' as const};
    const combined=await search(f.env,input);
    assert.equal(combined.count,1);
    assert.deepEqual(new Set(combined.results[0]?.matchSources),new Set(['bm25','semantic']));
    assert.equal(combined.results[0]?.revision,1);
    f.env.VECTORIZE={query:async()=>{throw Error('Vector unavailable');}} as unknown as typeof f.env.VECTORIZE;
    const lexicalOnly=await search(f.env,input);
    assert.equal(lexicalOnly.results[0]?.source,'bm25');
    assert.deepEqual(lexicalOnly.unavailableChannels,['semantic']);
    f.sql.exec('DROP TABLE search_lexical_fts');
    await assert.rejects(search(f.env,input),/no such table/);
    f.env.VECTORIZE=goodVector;
    const semanticOnly=await search(f.env,input);
    assert.equal(semanticOnly.results[0]?.source,'semantic');
    assert.deepEqual(semanticOnly.unavailableChannels,['bm25']);
  }finally{f.sql.close();}
});
