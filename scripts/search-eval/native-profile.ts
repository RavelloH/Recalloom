import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {lexicalProjection,lexicalMatch} from '../../src/search-lexical-tokens.js';
import {scratchSql,scratchTables} from './native-worker.js';

// This harness never provisions resources. It runs only against named RC1
// resources through a temporary remote preview, and removes its own fixtures.
const [configFile,base,output]=process.argv.slice(2);
assert.ok(configFile&&base&&output);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
const config=JSON.parse(readFileSync(configFile,'utf8'));
assert.equal(config.name,'recalloom-memory-v2-rc1');
const {BENCH_PREFIX:prefix,BENCH_NAMESPACE:namespace,BENCH_KEY_HASH:keyHash}=config.vars;
const key=readFileSync(configFile+'.key','utf8').trim();
assert.match(prefix,/^sv2r_[a-f\d]{12}_$/);
assert.match(namespace,/^sv2r-[a-f\d]{12}$/);
assert.equal(createHash('sha256').update(key).digest('hex'),keyHash);
const token=process.env.CLOUDFLARE_API_TOKEN;
assert.ok(token);

async function cloud<T>(path:string,body?:unknown,ndjson=false):Promise<T>{
 const response=await fetch('https://api.cloudflare.com/client/v4'+path,{
  method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(25000),
  headers:{authorization:'Bearer '+token,'content-type':ndjson?'application/x-ndjson':'application/json'},
  body:body===undefined?undefined:ndjson?String(body):JSON.stringify(body),
 });
 const parsed=await response.json() as {success:boolean;result:T;errors?:Array<{message:string}>};
 if(!response.ok||!parsed.success)throw Error((parsed.errors??[]).map(error=>error.message).join('; ')||'Cloudflare HTTP '+response.status);
 return parsed.result;
}
const root='/accounts/'+config.account_id;
const d1=(await cloud<Array<{uuid:string;name:string}>>(root+'/d1/database')).find(db=>db.name==='recalloom-memory-v2-rc1');
assert.ok(d1&&config.d1_databases[0].database_id===d1.uuid&&config.d1_databases[0].preview_database_id===d1.uuid);
const vectorRoute=root+'/vectorize/v2/indexes/recalloom-memory-v2-rc1-knowledge';
const vectorInfo=await cloud<{name:string}>(vectorRoute);
assert.equal(vectorInfo.name,config.vectorize[0].index_name);

interface Query{sql:string;params?:unknown[]}
interface StatementResult{results:Array<Record<string,unknown>>;meta:{rows_read:number;rows_written:number;duration:number;size_after:number}}
const q=(sql:string,params:unknown[]=[]):Query=>({sql:scratchSql(sql,prefix),params});
const queryRoute=root+'/d1/database/'+d1.uuid+'/query';
async function batch(queries:Query[]){
 return cloud<StatementResult[]>(queryRoute,{batch:queries});
}
async function single(sql:string,params:unknown[]=[]){
 return (await cloud<StatementResult[]>(queryRoute,q(sql,params)))[0]!;
}
interface Stats{queries:number;rowsRead:number;rowsWritten:number;d1Ms:number;embeddingCalls:number;vectorCalls:number}
interface Invocation{result:{count:number;results:Array<{id:string;sourceStart?:number;sourceEnd?:number;snippet?:string}>;sourceCodeUnits?:number;
  published?:number;advanced?:number;failures?:number};stats:Stats;wallMs:number;clientMs:number}
async function native(route:string,query:Record<string,unknown>):Promise<Invocation>{
 const start=performance.now();
 const response=await fetch(base+'/'+route,{
  method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},
  body:JSON.stringify(query),signal:AbortSignal.timeout(20000),
 });
 const result=await response.json() as Invocation&{error?:string};
 if(!response.ok)throw Error(route+' HTTP '+response.status+' '+result.error);
 return {...result,clientMs:performance.now()-start};
}

const idFor=(i:number)=>'a9010000-1234-4abc-8abc-'+i.toString(16).padStart(12,'0');
const seeded=[...Array.from({length:12},(_,i)=>({
 id:idFor(i),name:'Galena fixture '+i+'.md',
 content:i===0?'# Transfer verification\n\nDeployment commit deadbeef. Routes /submit and /api/collect. Session session_id.\n\nVerify the Galena calibration is within 12 millimetres after resetting the sensor.':
  'Reference entry '+i+'. Archive inventories and warehouse records. The Galena relay uses a reset switch before calibration.',
}))];
const requestSet=[
 {query:'How do I verify the Galena calibration after resetting the sensor?',mode:'auto'},
 {query:'Galena relay reset switch',mode:'auto'},
 {query:'warehouse archive inventories',mode:'auto'},
 {query:'deadbeef',mode:'auto'},
 {query:'/submit',mode:'auto'},
 {query:idFor(0),mode:'auto'},
];
const registered:string[]=[];
const measurements:Array<{size:number;query:string;version:string;cold:boolean}&Invocation>=[];
const concurrent:Array<{version:string;batchClientMs:number;samples:Invocation[]}>=[];
const explains:Array<Record<string,unknown>>=[];
let longIndex:Record<string,unknown>|undefined;
const databaseSizeBefore=(await single('SELECT 1')).meta.size_after;

async function insert(documents:typeof seeded){
 for(let i=0;i<documents.length;i+=40){
  const part=documents.slice(i,i+40);
  const raw=JSON.stringify(part.map(({id,name,content})=>({
   id,name,content,title:lexicalProjection(name),projected:lexicalProjection(content),end:content.length,
  })));
  await batch([
   q(`INSERT INTO records(id,name,kind,status,description,updated_at)
     SELECT value->>'id',value->>'name','document','active','','2026-12-30' FROM json_each(?)`,[raw]),
   q(`INSERT INTO record_contents(record_id,content,revision) SELECT value->>'id',value->>'content',1 FROM json_each(?)`,[raw]),
   q(`INSERT INTO search_lexical_chunks(record_id,generation,ordinal,source_start,source_end)
     SELECT value->>'id',j.generation,0,0,value->>'end' FROM json_each(?) JOIN search_lexical_jobs j ON j.record_id=value->>'id'`,[raw]),
   q(`INSERT INTO search_lexical_fts(rowid,title,body)
     SELECT l.id,value->>'title',value->>'projected' FROM json_each(?) JOIN search_lexical_chunks l ON l.record_id=value->>'id'`,[raw]),
   q(`INSERT INTO search_lexical_publications(record_id,revision,name,generation,projection)
     SELECT j.record_id,j.revision,j.name,j.generation,j.projection FROM search_lexical_jobs j
     JOIN json_each(?) ON j.record_id=value->>'id'`,[raw]),
   q(`DELETE FROM search_lexical_jobs WHERE record_id IN (SELECT value->>'id' FROM json_each(?))`,[raw]),
  ]);
 }
}

assert.equal((await single("SELECT count(*) AS n FROM sqlite_schema WHERE substr(name,1,?)=?", [prefix.length,prefix])).results[0]?.n,0);
try{
 await single(`
  CREATE TABLE folders(id TEXT PRIMARY KEY,parent_id TEXT REFERENCES folders(id),name TEXT NOT NULL);
  CREATE TABLE records(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,
    description TEXT NOT NULL,updated_at TEXT NOT NULL,folder_id TEXT REFERENCES folders(id));
  CREATE TABLE record_contents(record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,content TEXT NOT NULL,revision INTEGER NOT NULL);
  CREATE TABLE search_chunks(chunk_id TEXT PRIMARY KEY,record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,chunk_index INTEGER NOT NULL,content TEXT NOT NULL,source_start INTEGER,source_end INTEGER);
 `);
 for(const migration of ['0047_search_lexical.sql','0048_lexical_resume.sql']){
  await single(readFileSync('migrations/'+migration,'utf8'));
 }
 await insert(seeded);
 await single('UPDATE search_lexical_backfill SET complete=1 WHERE id=1');
 const embedded=await cloud<{data:Array<{embedding:number[]}>}>(root+'/ai/run/@cf/google/embeddinggemma-2',
  {input:seeded.map(({name,content})=>'title: '+name.replace(/\.md$/,'')+' | text: '+name+'\n'+content),dimensions:512});
 const vectors=seeded.map(({id,name,content},i)=>({
  id:namespace+'-'+i,namespace,values:embedded.data[i]!.embedding,
  metadata:{record_id:id,revision:1,chunk_index:0},name,content,
 }));
 registered.push(...vectors.map(row=>row.id));
 await batch(vectors.map(row=>q(
  'INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end) VALUES(?,?,1,0,?,0,?)',
  [row.id,row.metadata.record_id,row.name+'\n'+row.content,row.content.length]
 )));
 await cloud(vectorRoute+'/upsert',vectors.map(({name,content,...row})=>JSON.stringify(row)).join('\n'),true);
 let ready=false;
 for(let i=0;i<60;i++){
  const result=await cloud<{matches:Array<{id:string}>}>(vectorRoute+'/query',
   {vector:vectors[0]!.values,namespace,topK:20,returnMetadata:'none'});
  if(result.matches.length===vectors.length){ready=true;break;}
  await new Promise(resolve=>setTimeout(resolve,2500));
 }
 assert.ok(ready,'Isolated namespace failed visibility');
 let populated=seeded.length;
 for(const size of [12,120,480]){
  if(size>populated)await insert(Array.from({length:size-populated},(_,i)=>({
   id:idFor(populated+i),name:'Inventory '+(populated+i)+'.md',
   content:'An unrelated inventory: archived crates, wrapping material, and a shelf with empty boxes.',
  })));
  populated=size;
  const legacy=await single(`EXPLAIN QUERY PLAN SELECT r.id FROM records r
   JOIN record_contents c ON c.record_id=r.id WHERE instr(lower(c.content),lower(?))>0 ORDER BY r.updated_at DESC LIMIT 30`,
   ['Galena relay reset switch']);
  const full=await single(`EXPLAIN QUERY PLAN SELECT r.id FROM search_lexical_fts
   JOIN search_lexical_chunks l ON l.id=search_lexical_fts.rowid JOIN search_lexical_publications p ON p.generation=l.generation
   JOIN records r ON r.id=p.record_id JOIN record_contents c ON c.record_id=r.id
   WHERE search_lexical_fts MATCH ? AND p.revision=c.revision ORDER BY bm25(search_lexical_fts,2,1) LIMIT 30`,
   [lexicalMatch('Galena relay reset switch')]);
  explains.push({size,legacy:legacy.results.map(row=>row.detail),fts:full.results.map(row=>row.detail)});
  for(let round=0;round<3;round++){
   for(const request of requestSet){
    const versions=round%2===0?['baseline','candidate']:['candidate','baseline'];
    for(const version of versions){
     const sample=await native(version,{...request,limit:5});
     measurements.push({size,query:request.query,version,cold:round===0,...sample});
    }
   }
  }
 }
 for(const version of ['baseline','candidate']){
  const started=performance.now();
  const samples=await Promise.all(requestSet.slice(0,3).map(request=>native(version,{...request,limit:5})));
  concurrent.push({version,batchClientMs:performance.now()-started,samples});
 }
 const longId=idFor(5000);
 await batch([
  q("INSERT INTO records(id,name,kind,status,description,updated_at) VALUES(?,'Long native.md','document','active','','2026-12-30')",[longId]),
  q("INSERT INTO record_contents(record_id,content,revision) SELECT ?,replace(hex(zeroblob(448000)),'00','汉')||'🪶'||char(13)||char(10)||'尾部的 needle 在这里。',1",[longId]),
 ]);
 const pending=await native('candidate',{query:'needle',mode:'literal',granularity:'passage',limit:5});
 assert.equal(pending.result.results[0]?.id,longId);
 assert.match(pending.result.results[0]?.snippet??'',/needle/);
 assert.ok((pending.result.results[0]?.sourceStart??0)>440_000);
 let sourceCodeUnits=0,batches=0,workerCalls=0,rowsWritten=0,rowsRead=0;
 while(workerCalls<35){
  const progress=await native('index',{});
  assert.ok(progress.result.advanced&&!progress.result.failures);
  sourceCodeUnits+=progress.result.sourceCodeUnits??0;
  batches+=progress.result.advanced;
  workerCalls++;
  rowsWritten+=progress.stats.rowsWritten;
  rowsRead+=progress.stats.rowsRead;
  if(progress.result.published)break;
 }
 const indexed=await native('candidate',{query:'尾部的 needle',mode:'lexical',granularity:'passage',limit:5});
 assert.equal(indexed.result.results[0]?.id,longId);
 longIndex={longId,sourceCodeUnits,batches,workerCalls,rowsWritten,rowsRead,search:pending.stats};
 const percentile=(items:number[],p:number)=>[...items].sort((a,b)=>a-b)[Math.ceil(items.length*p)-1];
 const profiles=[12,120,480].flatMap(size=>['baseline','candidate'].map(version=>{
  const group=measurements.filter(item=>item.size===size&&item.version===version);
  const scoped=group.filter(item=>item.query.includes('Galena')||item.query.includes('warehouse'));
  return {size,version,n:scoped.length,p50:percentile(scoped.map(item=>item.clientMs),.5),
   p95:percentile(scoped.map(item=>item.clientMs),.95),p99:percentile(scoped.map(item=>item.clientMs),.99),
   coldP95:percentile(scoped.filter(item=>item.cold).map(item=>item.clientMs),.95),
   warmP95:percentile(scoped.filter(item=>!item.cold).map(item=>item.clientMs),.95),
   workerWallP95:percentile(scoped.map(item=>item.wallMs),.95),
   rowsRead:scoped.reduce((total,item)=>total+item.stats.rowsRead,0)/scoped.length,
   embeddingCalls:scoped.reduce((total,item)=>total+item.stats.embeddingCalls,0),
   vectorCalls:scoped.reduce((total,item)=>total+item.stats.vectorCalls,0)};
 }));
 const storage=(await single('SELECT 1')).meta.size_after;
 writeFileSync(output,JSON.stringify({profiles,explains,longIndex,measurements,concurrent,d1SharedSizeBefore:databaseSizeBefore,d1SharedSizeAfter:storage},null,2));
 console.log(JSON.stringify({profiles,longIndex,concurrent:concurrent.map(({version,batchClientMs})=>({version,batchClientMs})),
  d1SharedGrowthBytes:storage-databaseSizeBefore},null,2));
}finally{
 for(let i=0;i<registered.length;i+=20)await cloud(vectorRoute+'/delete_by_ids',{ids:registered.slice(i,i+20)});
 // Drop only this run's validated names. Remove record/content triggers
 // before deleting the lexical tables they reference.
 for(const table of ['search_chunks','record_contents','records','folders',...scratchTables.filter(name=>name.startsWith('search_lexical_'))])
  await single('DROP TABLE IF EXISTS '+table);
}
