import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {Env} from '../../src/types.js';
import {search} from '../../src/search.js';
import {enqueueLexicalBackfill,processLexicalIndex,retireLexicalChunks} from '../../src/search-lexical-index.js';
import {lexicalMatch,lexicalProjection,lexicalTokenizers} from '../../src/search-lexical-tokens.js';

// Only a pre-existing isolated database is supported. All FTS schema objects
// are prefixed with this run's random ID, even when exercising production SQL.
const database='recalloom-memory-v2-rc1';
const prefix='sv2_'+randomUUID().replaceAll('-','').slice(0,12)+'_';
const token=process.env.CLOUDFLARE_API_TOKEN;
assert.ok(token,'CLOUDFLARE_API_TOKEN required');
async function api<T>(route:string,body?:unknown):Promise<T>{
  const response=await fetch('https://api.cloudflare.com/client/v4'+route,{
    method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(20000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  const data=await response.json() as {success:boolean;result:T;errors?:Array<{code:number;message:string}>};
  if(!response.ok||!data.success)throw Error(JSON.stringify(data.errors??[]));
  return data.result;
}
const accounts=await api<Array<{id:string}>>('/accounts');
const account=process.env.CLOUDFLARE_ACCOUNT_ID??(accounts.length===1?accounts[0]!.id:undefined);
assert.ok(account);
const root='/accounts/'+account+'/d1/database';
const isolated=(await api<Array<{uuid:string;name:string}>>(root)).find(item=>item.name===database);
assert.ok(isolated,'Existing isolated release test database missing');
const queryRoute=root+'/'+isolated.uuid+'/query';
type Query={sql:string;params?:unknown[]};
type Result={results:Array<Record<string,unknown>>;meta:{changes:number;rows_read:number;rows_written:number;size_after:number;duration:number}};
const metrics:Result['meta'][]=[];
const names=(sql:string)=>sql.replaceAll('search_lexical_',prefix);
async function run(body:Query|Query[]){
  const result=await api<Result[]>(queryRoute,Array.isArray(body)?{batch:body}:body);
  metrics.push(...result.map(item=>item.meta));
  return result;
}
async function query(sql:string,params:unknown[]=[]){
  return (await run({sql:names(sql),params}))[0]!;
}
function prepare(sql:string){
  const item:Query={sql:names(sql),params:[]};
  return {
    item,bind(...params:unknown[]){item.params=params;return this;},
    async all(){return (await run(item))[0]!;},
    async first(){return (await run(item))[0]!.results[0]??null;},
    async run(){return (await run(item))[0]!;},
  };
}
const env={DB:{prepare,batch:(items:ReturnType<typeof prepare>[])=>run(items.map(statement=>statement.item))}} as unknown as Env;
const ids=[randomUUID(),randomUUID(),randomUUID()];
const [current,other,old]=ids;
const folders=[randomUUID(),randomUUID()];
const date='2026-12-30T04:00:00.000Z';
const body=[
  '# Paper birds','',
  '霜桥控制模块已更新。rotate_queue_v7 starts the Saffron relay.',
  '',
  ...Array.from({length:260},(_,index)=>'Package '+index+' was placed in the orange tray awaiting delivery.\n'),
  '霜桥另有一个独立段落。reset_queue_v7 stops the Saffron relay.',
].join('\n');
const rows=[
  ['霜桥控制模块 rotate_queue_v7',0],['独立段落 柑橘',1],['Saffron relay reset_queue_v7',1],
  ['index maintenance',2],['短词 霜桥',0],['@agent/cold-start',2],['半程回滚',3],['orange shelf',3],
] as const;
const fixtures=[
  '霜桥控制模块已更新 rotate_queue_v7 starts the Saffron relay.',
  '霜桥另有独立段落 柑橘 reset_queue_v7 stops the Saffron relay.',
  'index maintenance @agent/cold-start docs state.',
  '半程回滚后清空 orange shelf.',
];
function summarize(samples:Result['meta'][]){
  return {queries:samples.length,rowsRead:samples.reduce((n,m)=>n+m.rows_read,0),rowsWritten:samples.reduce((n,m)=>n+m.rows_written,0),
    serverMs:samples.reduce((n,m)=>n+m.duration,0)};
}
const before=await query('SELECT count(*) AS n FROM records');
assert.equal(before.results[0]?.n,0,'Only the empty isolated RC database can run this test');
try{
  // An existing pre-migration record exercises bounded enrollment and publication.
  for(const [i,id] of folders.entries())await query('INSERT INTO folders(id,name,created_at,updated_at) VALUES(?,?,?,?)',[id,prefix+'folder'+i,date,date]);
  async function insert(id:string,title:string,content:string,folder:string){
    await env.DB.batch([
      env.DB.prepare("INSERT INTO records(id,name,kind,folder_id,created_at,updated_at) VALUES(?,?,'document',?,?,?)")
        .bind(id,title,folder,date,date),
      env.DB.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,?,1,'fixture')")
        .bind(id,content),
    ]);
  }
  await insert(old!,'legacy.md','Backfill fixture preserves an older publication.',folders[0]!);
  await query(readFileSync('migrations/0047_search_lexical.sql','utf8'));
  await query(readFileSync('migrations/0048_lexical_resume.sql','utf8'));
  const enrollment=await enqueueLexicalBackfill(env,10);
  assert.equal(enrollment.enqueued,1);
  assert.equal(enrollment.complete,true);
  assert.equal((await enqueueLexicalBackfill(env,10)).enqueued,0);
  await insert(current!,'birds.md',body,folders[0]!);
  await insert(other!,'alternate.md','霜桥控制模块不适用于此页面。rotate_queue_v7 is inactive.',folders[1]!);

  let operations=0;
  const ready=async()=>{
    while((await query('SELECT count(*) AS n FROM search_lexical_jobs')).results[0]?.n!==0){
      const next=await processLexicalIndex(env);
      assert.equal(next.failures,0,JSON.stringify((await query('SELECT error FROM search_lexical_jobs')).results));
      assert.equal(next.advanced,1);
      assert.ok(++operations<20,'Backfill failed to advance');
    }
  };
  const beforePublish=await search(env,{query:'霜桥',mode:'lexical',folderId:folders[0],granularity:'passage'});
  assert.equal(beforePublish.count,0);
  assert.equal(beforePublish.lexicalIndexMayLag,true);
  const indexingStart=metrics.length;
  await ready();
  const indexed=summarize(metrics.slice(indexingStart));
  const input={query:'霜桥',mode:'lexical' as const,folderId:folders[0],granularity:'passage' as const};
  const indexedSearch=await search(env,input);
  assert.equal(indexedSearch.count,2);
  assert.ok(indexedSearch.results.every(hit=>hit.id===current && hit.revision===1 && hit.lexicalScore!==undefined));
  assert.equal(indexedSearch.lexicalIndexMayLag,false);
  const plan=await query(`EXPLAIN QUERY PLAN SELECT l.id,bm25(search_lexical_fts,2,1) AS score
      FROM search_lexical_fts JOIN search_lexical_chunks l ON l.id=search_lexical_fts.rowid
      JOIN search_lexical_publications p ON p.record_id=l.record_id AND p.generation=l.generation
      JOIN records r ON r.id=p.record_id JOIN record_contents c ON c.record_id=r.id
      WHERE search_lexical_fts MATCH ? AND r.status<>'archived' AND r.folder_id=? AND p.revision=c.revision AND p.name=r.name
      ORDER BY score LIMIT 30`,[lexicalMatch('霜桥'),folders[0]]);
  assert.ok(plan.results.some(row=>String(row.detail).includes('VIRTUAL TABLE INDEX')));

  await query("UPDATE record_contents SET content='New revision with citrus alone.',revision=2 WHERE record_id=?",[current]);
  assert.equal((await search(env,input)).count,0,'old FTS publication must disappear immediately');
  await ready();
  assert.equal((await search(env,{...input,query:'citrus'})).results[0]?.revision,2);
  await query("UPDATE records SET name='renamed.md',folder_id=? WHERE id=?",[folders[1],current]);
  assert.equal((await search(env,{...input,query:'citrus'})).count,0);
  await ready();
  assert.equal((await search(env,{...input,folderId:folders[1],query:'citrus'})).results[0]?.path,'/'+prefix+'folder1/renamed.md');
  await query("UPDATE records SET status='archived' WHERE id=?",[current]);
  assert.equal((await search(env,{...input,folderId:folders[1],query:'citrus'})).count,0);
  await query("UPDATE records SET status='active' WHERE id=?",[current]);
  assert.equal((await search(env,{...input,folderId:folders[1],query:'citrus'})).count,1);
  await query('DELETE FROM records WHERE id=?',[current]);
  assert.equal((await search(env,{...input,folderId:folders[1],query:'citrus'})).count,0);
  for(let i=0;i<10 && (await query('SELECT count(*) AS n FROM search_lexical_retired')).results[0]?.n;i++)await retireLexicalChunks(env);
  assert.equal((await query('SELECT count(*) AS n FROM search_lexical_chunks WHERE record_id=?',[current])).results[0]?.n,0);

  const comparison=[];
  for(const variant of [...lexicalTokenizers,'trigram'] as const){
    const table=prefix+'tokenizer';
    const tokenizer=variant==='trigram'?'trigram':'unicode61';
    try{
      await query(`CREATE VIRTUAL TABLE ${table} USING fts5(body,tokenize='${tokenizer}')`);
      const projections=fixtures.map(text=>variant==='trigram'?text:lexicalProjection(text,variant));
      const starting=metrics.length;
      for(const [i,text] of projections.entries())await query(`INSERT INTO ${table}(rowid,body) VALUES(?,?)`,[i+1,text]);
      const writes=summarize(metrics.slice(starting));
      const searchStart=metrics.length;
      let first=0,top3=0;
      const ranks=[];
      for(const [text,expected] of rows){
        const match=variant==='trigram'?'"'+text.replaceAll('"','""')+'"':lexicalMatch(text,variant);
        const results=await query(`SELECT rowid,bm25(${table}) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score,rowid LIMIT 3`,[match]);
        const rank=results.results.findIndex(row=>row.rowid===expected+1)+1;
        ranks.push(rank);
        if(rank===1)first++;
        if(rank>0)top3++;
      }
      const reads=summarize(metrics.slice(searchStart));
      const blocks=await query(`SELECT coalesce(sum(length(block)),0) AS bytes FROM ${table}_data`);
      comparison.push({variant,first,top3,ranks,writes,reads,
        projectedUtf8Bytes:Buffer.byteLength(projections.join('')),ftsDataBlockBytes:blocks.results[0]?.bytes});
    }finally{
      await query(`DROP TABLE IF EXISTS ${table}`);
    }
  }
  const table=prefix+'weights';
  const weightComparison=[];
  try{
    await query(`CREATE VIRTUAL TABLE ${table} USING fts5(title,body)`);
    await query(`INSERT INTO ${table}(rowid,title,body) VALUES (1,'Saffron relay','Calibration information'),(2,'Polar relay','Saffron relay controls the isolation switch'),(3,'Relay','Other records mention the Saffron relay')`);
    for(const weight of [1,2,4]){
      const rows=await query(`SELECT rowid,bm25(${table},?,1) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score,rowid`,
        [weight,lexicalMatch('Saffron relay')]);
      weightComparison.push({titleWeight:weight,resultOrder:rows.results.map(row=>row.rowid)});
    }
  }finally{
    await query(`DROP TABLE IF EXISTS ${table}`);
  }
  console.log(JSON.stringify({database,operations,indexed,plan:plan.results.map(row=>row.detail),comparison,weightComparison,overall:summarize(metrics)},null,2));
}finally{
  await query('DELETE FROM records WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
  await query('DELETE FROM folders WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(folders)]);
  // Removing the now-empty run-specific tables also removes its associated triggers.
  for(const trigger of ['insert','edit','metadata'])await query('DROP TRIGGER IF EXISTS search_lexical_'+trigger);
  for(const table of ['fts','chunks','jobs','publications','retired','backfill'])await query('DROP TABLE IF EXISTS search_lexical_'+table);
  await query('DROP INDEX IF EXISTS search_lexical_navigation_name');
  assert.equal((await query('SELECT count(*) AS n FROM records')).results[0]?.n,0);
}
