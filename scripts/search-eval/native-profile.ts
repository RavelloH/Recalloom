import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {lexicalProjection,lexicalMatch} from '../../src/search-lexical-tokens.js';
import {paragraphChunkSpans} from '../../src/search-ranking.js';
import {webHmacHex} from '../../src/web-keys.js';
import {scratchSql,scratchTables} from './native-worker.js';

// This harness never provisions resources. It runs only against named RC1
// resources through a temporary remote preview, and removes its own fixtures.
const [configFile,base,output]=process.argv.slice(2);
const longOnly=process.argv.includes('--long-only');
const resume=process.argv.includes('--resume');
const longPairs=longOnly||process.argv.includes('--long-pairs');
const wrapperControl=process.argv.includes('--wrapping-control');
const releaseSettings=process.argv.includes('--release-settings');
const release=releaseSettings||process.argv.includes('--release');
const lean=process.argv.includes('--lean');
const naturalOnly=wrapperControl||process.argv.includes('--natural-only');
const selectedSizes=process.argv.find(arg=>arg.startsWith('--sizes='))?.slice(8).split(',').map(Number)??[12,120,480];
assert.ok(selectedSizes.length&&selectedSizes.every((size,index)=>[12,120,480,1000].includes(size)&&(index===0||size>selectedSizes[index-1]!)));
const requestLimit=Number(process.argv.find(arg=>arg.startsWith('--limit='))?.slice(8)??5);
assert.ok([5,10,30].includes(requestLimit));
const closure=process.argv.includes('--closure');
const cappedPort=Number(process.argv.find(arg=>arg.startsWith('--capped-port='))?.slice(14)??0);
assert.ok(!cappedPort||(Number.isInteger(cappedPort)&&cappedPort>=1024&&cappedPort<=65535));
assert.ok(!resume||!longOnly);
assert.ok(configFile&&base&&output);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
const config=JSON.parse(readFileSync(configFile,'utf8'));
assert.equal(config.name,'recalloom-memory-v2-rc1');
const {BENCH_PREFIX:prefix,BENCH_NAMESPACE:namespace,BENCH_KEY_HASH:keyHash}=config.vars;
const key=readFileSync(configFile+'.key','utf8').trim();
assert.match(prefix,/^sv2r_[a-f\d]{12}_$/);
assert.match(namespace,/^sv2r-[a-f\d]{12}$/);
if(release)assert.match(key,/^[A-Za-z0-9_-]{40,60}$/,'Native web sessions require a valid cookie token');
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
interface Stats{queries:number;rowsRead:number;rowsWritten:number;d1Ms:number;embeddingCalls:number;vectorCalls:number;sourceBytes:number;stages:Record<string,number>}
interface Invocation{result:{count:number;results:Array<{id:string;sourceStart?:number;sourceEnd?:number;snippet?:string}>;sourceCodeUnits?:number;
  appliedLimit?:number;limitClamped?:boolean;searchSettingsUnavailable?:boolean;published?:number;advanced?:number;failures?:number;degraded?:boolean;unavailableChannels?:string[]};stats:Stats;wallMs:number;clientMs:number;
  isolation:{instance:string;sequence:number};sentAt:number;rayId?:string}
type Protocol='api'|'mcp';
async function native(route:string,query:Record<string,unknown>,details=false,origin=base,protocol?:Protocol):Promise<Invocation>{
 const start=performance.now();
 const sentAt=Date.now();
 const endpoint=protocol?route+'/'+protocol+(details?'':'?measure=lean'):wrapperControl?(route==='baseline'?'control?measure=lean':'control'):
  route==='controlDetailed'?'control':route+(lean&&!details&&!route.includes('?')?'?measure=lean':'');
 const response=await fetch(origin+'/'+endpoint,{
  method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},
  body:JSON.stringify(protocol==='mcp'?{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search',arguments:query}}:query),signal:AbortSignal.timeout(20000),
 });
 if(!response.ok)throw Error(route+' HTTP '+response.status+' '+(await response.text()).slice(0,400));
 const rayId=response.headers.get('x-bench-ray')??response.headers.get('cf-ray')??undefined;
 const raw=await response.text();
 const data=protocol==='mcp'?raw.split(/\r?\n/).find(line=>line.startsWith('data:'))?.slice(5)??raw:raw;
 const value=JSON.parse(data) as Partial<Invocation>&{items?:Invocation['result']['results'];count?:number;
  result?:{structuredContent?:{result?:{items:Invocation['result']['results'];count:number}};isError?:boolean}};
 if(!protocol)return {...value as Invocation,clientMs:performance.now()-start,sentAt,rayId};
 const payload=protocol==='api'?value:value.result?.structuredContent?.result;
 if(!payload||!Array.isArray(payload.items)||value.result?.isError)throw Error(protocol+' search failed '+JSON.stringify(value).slice(0,300));
 const meta=JSON.parse(response.headers.get('x-bench-meta')??'null');
 assert.ok(meta?.stats);
 return {...meta,result:{...payload,results:payload.items},clientMs:performance.now()-start,sentAt,rayId};
}

const idFor=(i:number)=>'a9010000-1234-4abc-8abc-'+i.toString(16).padStart(12,'0');
const topics=[
 ['Galena calibration','Measure 12 millimetres after resetting the relay.','Disconnect the sensor before calibrating the replacement unit.'],
 ['warehouse archive','Record each crate on the blue inventory sheet.','Audit damaged labels separately from normal receiving.'],
 ['task scheduling','Acknowledge a lease before adding work to the queue.','Reassign expired work after its grace period.'],
 ['error recovery','Roll back the batch after the second checksum error.','Retain rejected items for inspection with the incident log.'],
 ['garden irrigation','Open the northern valve to water the seed trays.','Skip irrigation during the next scheduled rain period.'],
 ['conference access','Pick up the visitor badge at the east entrance.','Confirm the room capacity with the evening coordinator.'],
 ['实验室温度记录','校准以后等待十秒，然后登记传感器偏差。','更换设备时保留旧仪器的校准凭证。'],
 ['会议档案归档','使用蓝色清单记录会议纪要并复查签名。','把缺少签名的记录分开存放并通知负责人。'],
 ['课程转录检查','先对照录音确认段落，再修订术语表。','讲师的批注应对应最近的时间戳。'],
 ['闸门维护','切断电源后检查制动器，再记录扭矩。','维护结束后将备用钥匙交回控制室。'],
 ['值班交接','先核对交接清单，再确认紧急联系人。','交班前复查上一个班次的异常报告。'],
 ['食品温度','使用清洁探针测量容器中心温度。','在更换容器以后复测并记录批次。'],
] as const;
const queries=[
 'How do I verify the Galena calibration after resetting the sensor?',
 'Where do I record the warehouse crates and who audits damaged labels?',
 'What happens if a scheduling lease expires before the queue task finishes?',
 'When should a checksum problem cause a batch rollback?',
 'Which valve waters the garden seed trays before the rain period?',
 'Where can a visitor pick up a conference badge before the evening event?',
 '实验室传感器校准完要等多久再登记偏差？','会议档案缺少签名应当如何归档？','课程转录如何核对术语和录音？',
 '闸门维护完成后钥匙交给谁？','值班交接时应该核对哪些清单和联系人？','食品温度应当测量容器的哪个位置？',
];
const subjects=['operations','safety','materials','training','indoor station','outdoor station','backup','vendor handover','inspection','weather','repair','evening shift'];
const folderId=idFor(9000);
const seeded=Array.from({length:Math.max(...selectedSizes)},(_,i)=>{
 const [topic,primary,followUp]=topics[i%topics.length]!;
 const subject=subjects[Math.floor(i/topics.length)%subjects.length]!;
 const lines=Array.from({length:22+(i%15)},(_,j)=>`${j+1}. ${subjects[(i+j*3)%subjects.length]} ${j%2===0?primary:followUp}`);
 const structured=i===0?'\n\nDeployment commit deadbeef. Routes /submit and /api/collect. Identifier session_id. Ｓｅｓｓｉｏｎ_ｉｄ.':'';
 const extra=release&&i%83===8?('\n\n补充记录。'+primary).repeat(230):'';
 return {id:idFor(i),name:`${topic} ${subject} ${i}.md`,content:`# ${topic}\r\n\r\n${primary}${structured}\n\n## ${subject}\n\n${lines.join('\n')}${extra}`,
  folder:release&&i%5===0?folderId:null,pending:release&&i>=480&&i%47===0,legacy:release&&i%19===0};
});
const requestSet=[
 ...queries.map(query=>({query,mode:'auto'})),
 {query:'deadbeef',mode:'auto'},
 {query:'/submit',mode:'auto'},
 {query:idFor(0),mode:'auto'},
];
const registered:string[]=[];
const measurements:Array<{size:number;query:string;version:string;round:number;slot:number}&Omit<Invocation,'result'>&{count:number}>=[];
const diagnostics:Array<{size:number;query:string;version:string;limit:number}&Omit<Invocation,'result'>&{count:number}>=[];
const capped:Array<{size:number;query:string;version:string;limit:number;sample?:Invocation;error?:string}>=[];
const concurrent:Array<{version:string;batchClientMs:number;samples:Invocation[]}>=[];
const explains:Array<Record<string,unknown>>=[];
let longIndex:Record<string,unknown>|undefined;
const checks:Record<string,unknown>={};
type ReleaseSample={size:number;cohort:string;route:string;protocol:Protocol;round:number;limit:'default'|30;query:string;
 sentAt:number;sample?:Omit<Invocation,'result'>;count?:number;error?:string};
const releaseSamples:ReleaseSample[]=[];
let databaseSizeBefore=(await single('SELECT 1')).meta.size_after;
let seed=0x5e2f2042;
function shuffle<T>(items:readonly T[]){
 const list=[...items];
 for(let i=list.length-1;i>0;i--){
  seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
  const j=(seed>>>0)%(i+1);
  [list[i],list[j]]=[list[j]!,list[i]!];
 }
 return list;
}

async function insert(documents:typeof seeded){
 for(let i=0;i<documents.length;i+=16){
  const part=documents.slice(i,i+16);
  const raw=JSON.stringify(part.map(({id,name,content,folder,pending})=>({
   id,name,content,folder,pending,title:lexicalProjection(name),chunks:paragraphChunkSpans(name+'\n'+content).map(({text,start,end})=>({
    body:lexicalProjection(text),start:Math.max(0,start-name.length-1),end:Math.max(0,end-name.length-1),
   })),
  })));
  await batch([
   q(`INSERT INTO records(id,name,kind,status,description,updated_at,folder_id)
     SELECT value->>'id',value->>'name','document','active','','2026-12-30', value->>'folder' FROM json_each(?)`,[raw]),
   q(`INSERT INTO record_contents(record_id,content,revision) SELECT value->>'id',value->>'content',1 FROM json_each(?)`,[raw]),
   q(`INSERT INTO search_lexical_chunks(record_id,generation,ordinal,source_start,source_end)
     SELECT d.value->>'id',j.generation,c.key,c.value->>'start',c.value->>'end' FROM json_each(?) d
     JOIN search_lexical_jobs j ON j.record_id=d.value->>'id' JOIN json_each(d.value,'$.chunks') c WHERE d.value->>'pending'=0`,[raw]),
   q(`INSERT INTO search_lexical_fts(rowid,title,body)
     SELECT l.id,d.value->>'title',c.value->>'body' FROM json_each(?) d JOIN search_lexical_chunks l ON l.record_id=d.value->>'id'
     JOIN json_each(d.value,'$.chunks') c ON c.key=l.ordinal`,[raw]),
   q(`INSERT INTO search_lexical_publications(record_id,revision,name,generation,projection)
     SELECT j.record_id,j.revision,j.name,j.generation,j.projection FROM search_lexical_jobs j
     JOIN json_each(?) ON j.record_id=value->>'id' WHERE value->>'pending'=0`,[raw]),
   q(`DELETE FROM search_lexical_jobs WHERE record_id IN (SELECT value->>'id' FROM json_each(?) WHERE value->>'pending'=0)`,[raw]),
  ]);
 }
}

const population:Array<{size:number;vectors:number;d1SizeBytes:number}>=[];
let seedEmbeddingCalls=0,vectorPolls=0;
async function seedVectors(documents:typeof seeded){
 const source=documents.flatMap(({id,name,content,legacy})=>paragraphChunkSpans(name+'\n'+content).map(({text,start,end},ordinal)=>({
  id:namespace+'-'+id.slice(-12)+'-'+ordinal,recordId:id,ordinal,name,text,
  start:legacy?null:Math.max(0,start-name.length-1),end:legacy?null:end-name.length-1,
 })));
 const upserts:string[]=[];
 for(let i=0;i<source.length;i+=48){
  const parts=await Promise.all(Array.from({length:3},async(_,slot)=>{
   const part=source.slice(i+slot*16,i+(slot+1)*16);
   if(!part.length)return [];
   seedEmbeddingCalls++;
   const embedded=await cloud<{data:Array<{embedding:number[]}>}>(root+'/ai/run/@cf/google/embeddinggemma-2',
    {input:part.map(({name,text})=>'title: '+name.replace(/\.md$/,'')+' | text: '+text),dimensions:512});
   assert.equal(embedded.data.length,part.length);
   const vectors=part.map(({id,recordId,ordinal},n)=>({id,namespace,values:embedded.data[n]!.embedding,
    metadata:{record_id:recordId,revision:1,chunk_index:ordinal}}));
   await batch(part.map(row=>q(
    'INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end) VALUES(?,?,1,?,?,?,?)',
    [row.id,row.recordId,row.ordinal,row.text,row.start,row.end]
   )));
   return vectors;
  }));
  for(const vector of parts.flat())upserts.push(JSON.stringify(vector));
 }
 // Submit one mutation per population increment. Polling each short model
 // batch would measure the index's serial mutation queue instead of search.
 registered.push(...source.map(row=>row.id));
 for(let i=0;i<upserts.length;i+=750)await cloud(vectorRoute+'/upsert',upserts.slice(i,i+750).join('\n')+'\n',true);
 const sampleStep=Math.ceil(source.length/18);
 const samples=source.filter((_,n)=>n%sampleStep===0||n===source.length-1).map(row=>row.id);
 assert.ok(samples.length>0&&samples.length<=20);
 for(let i=0;i<150;i++){
  vectorPolls++;
  const result=await cloud<Array<{id:string;namespace:string}>>(vectorRoute+'/get_by_ids',{ids:samples});
  if(result.length===samples.length&&result.every(item=>item.namespace===namespace&&samples.includes(item.id)))return;
  if(i%10===9)console.log(JSON.stringify({vectorVisibility:{found:result.length,expected:samples.length,attempt:i+1}}));
  await new Promise(resolve=>setTimeout(resolve,2500));
 }
 throw Error('Isolated vector batch did not become visible');
}

const scratchCount=(await single("SELECT count(*) AS n FROM sqlite_schema WHERE substr(name,1,?)=?", [prefix.length,prefix])).results[0]?.n;
assert.ok(resume||scratchCount===0);
const checkpoint=resume?JSON.parse(readFileSync(output+'.partial','utf8')) as {
 population:typeof population;measurements:typeof measurements;registeredIds:string[];explains?:typeof explains;databaseSizeBefore?:number;
 seed?:number;seedEmbeddingCalls?:number;vectorPolls?:number;prefix?:string;releaseSamples?:ReleaseSample[];
}:undefined;
if(checkpoint){
 assert.ok(checkpoint.prefix===prefix||checkpoint.registeredIds.every(id=>id.startsWith(namespace+'-')));
 assert.ok(checkpoint.measurements.length>0||checkpoint.releaseSamples?.length||
  (releaseSettings&&checkpoint.population.length>0));
 population.push(...checkpoint.population);
 measurements.push(...checkpoint.measurements);
 explains.push(...(checkpoint.explains??[]));
 databaseSizeBefore=checkpoint.databaseSizeBefore??databaseSizeBefore;
 seed=checkpoint.seed??seed;
 seedEmbeddingCalls=checkpoint.seedEmbeddingCalls??0;
 vectorPolls=checkpoint.vectorPolls??0;
 releaseSamples.push(...(checkpoint.releaseSamples??[]));
 if(existsSync(output+'.diagnostics')){
  const prior=JSON.parse(readFileSync(output+'.diagnostics','utf8')) as {diagnostics:typeof diagnostics;capped:typeof capped};
  diagnostics.push(...prior.diagnostics);
  capped.push(...prior.capped);
 }
}
async function releaseProfile(size:number){
 const run=async(cohort:string,route:string,protocol:Protocol,round:number,limit:'default'|30,query:string,
    options:Record<string,unknown>={})=>{
  const input={query,...(limit==='default'?{}:{limit}),...options};
  const started:ReleaseSample={size,cohort,route,protocol,round,limit,query,sentAt:Date.now()};
  try{
   const {result,...sample}=await native(route,input,cohort==='diagnostic',
    cohort==='capped'?`http://127.0.0.1:${cappedPort}`:base,protocol);
   releaseSamples.push({...started,sentAt:sample.sentAt,sample,count:result.count});
  }catch(error){releaseSamples.push({...started,error:String(error)});}
 };
 const save=()=>writeFileSync(output+'.partial',JSON.stringify({prefix,population,measurements,releaseSamples,
  registeredIds:registered,explains,databaseSizeBefore,seed,seedEmbeddingCalls,vectorPolls},null,2));
 const routes=releaseSettings?['baseline','candidate']:['baseline','candidate','control'];
 const successfulPreflight=releaseSamples.filter(sample=>sample.cohort==='preflight'&&sample.count);
 if(successfulPreflight.length<routes.length*2){
  for(const route of routes){
   for(const protocol of ['api','mcp'] as const)await run('preflight',route,protocol,0,'default','deadbeef');
  }
  save();
  const latest=releaseSamples.slice(-routes.length*2);
  assert.ok(latest.every(sample=>sample.count),JSON.stringify(latest.map(({route,protocol,count,error})=>({route,protocol,count,error}))));
 }
 if(releaseSettings){
  const variants=[
   {name:'api-default',protocol:'api',limit:'default',options:{}},
   {name:'mcp-default',protocol:'mcp',limit:'default',options:{}},
   {name:'web-grouped',protocol:'api',limit:'default',options:{granularity:'grouped'}},
   {name:'api-clamped',protocol:'api',limit:30,options:{}},
   {name:'api-raised',protocol:'api',limit:30,options:{}},
  ] as const;
  const plan=await single('EXPLAIN QUERY PLAN SELECT default_result_limit,max_result_limit FROM search_settings WHERE id=1');
  assert.match(String(plan.results[0]?.detail),/SEARCH .* USING INTEGER PRIMARY KEY/);
  for(const variant of variants){
   const raised=variant.name==='api-raised';
   const clamped=variant.name==='api-clamped';
   const effective=raised?30:10;
   await single('UPDATE search_settings SET max_result_limit=? WHERE id=1',[effective]);
   const pair=async(query:string,i:number,detailed:boolean,cap:boolean,retry=false)=>{
    for(const route of shuffle(['baseline','candidate'])){
     const input={query,...(variant.limit===30?{limit:clamped&&route==='baseline'?10:30}:{}),...variant.options};
     const started:ReleaseSample={size,cohort:variant.name+(detailed?'-diagnostic':cap?'-capped':retry?'-retry':''),route,
     protocol:variant.protocol,round:i,limit:variant.limit,query,sentAt:Date.now()};
     try{
      const {result,...sample}=await native(route,input,detailed,cap?`http://127.0.0.1:${cappedPort}`:base,variant.protocol);
      assert.ok(result.count<=effective);
      if(route==='candidate'){
       assert.equal(result.appliedLimit,effective);
       assert.equal(Boolean(result.limitClamped),clamped);
       assert.equal(result.searchSettingsUnavailable,undefined);
       if(detailed)assert.equal(sample.stats.stages.settingsRowsRead,1);
      }
      releaseSamples.push({...started,sentAt:sample.sentAt,sample,count:result.count});
     }catch(error){releaseSamples.push({...started,error:String(error)});}
    }
   };
   const order=shuffle(queries);
   const primary=async(retry=false)=>{
    for(let i=0;i<order.length*3;i+=3){
     await Promise.all(Array.from({length:3},(_,j)=>pair(order[(i+j)%order.length]!,i+j,false,false,retry)));
    }
   };
   await primary();
   const percentile=(route:string)=>{
    const values=releaseSamples.filter(sample=>sample.cohort===variant.name&&sample.size===size&&sample.route===route)
     .flatMap(sample=>sample.sample?[sample.sample.clientMs]:[]).sort((a,b)=>a-b);
    return values[Math.ceil(values.length*.95)-1];
   };
   const prior=percentile('baseline'),candidate=percentile('candidate');
   if(prior!==undefined&&candidate!==undefined&&candidate>prior*1.25)await primary(true);
   for(const [i,query] of order.slice(0,6).entries())await pair(query,i,true,false);
   if(cappedPort&&size===1000){
    for(const [i,query] of order.entries())await pair(query,i,false,true);
   }
   save();
   console.log(JSON.stringify({releaseSize:size,variant:variant.name,requests:releaseSamples.length}));
  }
  await single('UPDATE search_settings SET max_result_limit=10 WHERE id=1');
  return;
 }
 for(let round=0;round<9;round++){
  for(const limit of shuffle(['default',30] as const)){
   const order=shuffle(queries);
   for(let i=0;i<order.length;i+=3){
    const jobs=order.slice(i,i+3).map(query=>({query,routes:shuffle(['baseline','candidate'])}));
    await Promise.all(jobs.map(async({query,routes})=>{
     for(const route of routes)await run('primary',route,'api',round,limit,query);
    }));
   }
  }
  save();
  console.log(JSON.stringify({releaseSize:size,round:round+1,requests:releaseSamples.length}));
 }
 if(size===1000){
  for(const limit of ['default',30] as const){
   const order=shuffle(queries);
   for(let i=0;i<order.length;i+=3){
    const jobs=order.slice(i,i+3).map(query=>({query,routes:shuffle(['control','candidate'])}));
    await Promise.all(jobs.map(async({query,routes})=>{
     for(const route of routes){
      await run('diagnostic',route,'api',0,limit,query);
      await run('scoped-legacy',route,'api',0,limit,query,{folderId});
     }
    }));
   }
  }
  for(const route of ['control','candidate']){
   for(let i=0;i<6;i++)await run('long-ann',route,'api',i,'default',topics[8]![0],{mode:'semantic',minScore:.45});
  }
 }
 if(cappedPort){
  const duration=size===1000?360_000:90_000;
  const started=Date.now();
  const slots=Math.ceil(duration/5000);
  for(let i=0;i<slots;i++){
   const order=shuffle(queries);
   const jobs=[{query:order[0]!,limit:'default' as const},{query:order[1]!,limit:30 as const}];
   await Promise.all(jobs.map(async({query,limit},slot)=>{
    const protocol=(i+slot)%2===0?'api':'mcp';
    for(const route of shuffle(['baseline','candidate']))await run('capped',route,protocol,i,limit,query);
   }));
   if(i%6===5){save();console.log(JSON.stringify({releaseSize:size,cappedSlots:i+1,elapsedMs:Date.now()-started}));}
   const wait=started+(i+1)*5000-Date.now();
   if(wait>0)await new Promise(resolve=>setTimeout(resolve,wait));
  }
  if(size===1000)for(const protocol of ['api','mcp'] as const){
   await Promise.all(queries.map((query,i)=>run('rollback','fallback',protocol,i,'default',query)));
  }
 }
 save();
}
try{
 if(!scratchCount){
  await single(`
  CREATE TABLE folders(id TEXT PRIMARY KEY,parent_id TEXT REFERENCES folders(id),name TEXT NOT NULL);
  CREATE TABLE records(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,
    description TEXT NOT NULL,updated_at TEXT NOT NULL,folder_id TEXT REFERENCES folders(id));
  CREATE TABLE record_contents(record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,content TEXT NOT NULL,revision INTEGER NOT NULL);
  CREATE TABLE search_chunks(chunk_id TEXT PRIMARY KEY,record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,chunk_index INTEGER NOT NULL,content TEXT NOT NULL,source_start INTEGER,source_end INTEGER);
  CREATE TABLE web_sessions(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,user_agent_hint TEXT NOT NULL,revoked_at INTEGER);
 `);
  if(release)await single("INSERT INTO folders(id,name) VALUES(?,'Synthetic scope')",[folderId]);
  for(const migration of ['0047_search_lexical.sql','0048_lexical_resume.sql','0049_search_settings.sql']){
   await single(readFileSync('migrations/'+migration,'utf8'));
  }
  await single('UPDATE search_lexical_backfill SET complete=1 WHERE id=1');
 }else{
  const ids=(await single('SELECT chunk_id FROM search_chunks ORDER BY chunk_id')).results.map(row=>String(row.chunk_id));
  assert.ok(ids.every(id=>id.startsWith(namespace+'-')));
  registered.push(...ids);
 }
 if(release){
  const now=Date.now();
  await single('INSERT OR REPLACE INTO web_sessions VALUES(?,?,?,?,?,?,NULL)',
   ['isolated-native',await webHmacHex(keyHash,'session',key),now,now,now+30*86400_000,'benchmark']);
 }
 let populated=Number((await single('SELECT count(*) AS n FROM records')).results[0]?.n);
 for(const size of longOnly?[12]:selectedSizes){
  const priorRounds=measurements.filter(item=>item.size===size&&item.version==='candidate').length/queries.length;
  if(priorRounds===9)continue;
  if(size>populated){
   const documents=seeded.slice(populated,size);
   await insert(documents);
   await seedVectors(documents);
   populated=size;
  }else if(resume){
   assert.equal(populated,size);
   const expected=seeded.slice(0,size).reduce((count,row)=>count+paragraphChunkSpans(row.name+'\n'+row.content).length,0);
   assert.equal(registered.length,expected);
   for(let i=0;i<registered.length;i+=200){
    await Promise.all(Array.from({length:10},async(_,slot)=>{
     const ids=registered.slice(i+slot*20,i+(slot+1)*20);
     if(!ids.length)return;
     const found=await cloud<Array<{id:string;namespace:string}>>(vectorRoute+'/get_by_ids',{ids});
     assert.equal(found.length,ids.length,'Resume requires a fully visible ANN fixture');
     assert.ok(found.every(item=>item.namespace===namespace&&ids.includes(item.id)));
    }));
   }
  }
  if(!population.some(item=>item.size===size))population.push({size,vectors:registered.length,d1SizeBytes:(await single('SELECT 1')).meta.size_after});
  if(release){
   if(!releaseSamples.some(sample=>sample.size===size&&(releaseSettings?sample.cohort==='api-raised-diagnostic'&&sample.round===5:sample.cohort==='primary'&&sample.round===8)))await releaseProfile(size);
   continue;
  }
  const legacy=await single(`EXPLAIN QUERY PLAN SELECT r.id FROM records r
   JOIN record_contents c ON c.record_id=r.id WHERE instr(lower(c.content),lower(?))>0 ORDER BY r.updated_at DESC LIMIT 30`,
   ['Galena relay reset switch']);
  const full=await single(`EXPLAIN QUERY PLAN SELECT r.id FROM search_lexical_fts
   JOIN search_lexical_chunks l ON l.id=search_lexical_fts.rowid JOIN search_lexical_publications p ON p.generation=l.generation
   JOIN records r ON r.id=p.record_id JOIN record_contents c ON c.record_id=r.id
   WHERE search_lexical_fts MATCH ? AND p.revision=c.revision ORDER BY bm25(search_lexical_fts,2,1) LIMIT 30`,
   [lexicalMatch('Galena relay reset switch')]);
  explains.push({size,legacy:legacy.results.map(row=>row.detail),fts:full.results.map(row=>row.detail)});
  for(let round=priorRounds;round<(longOnly?0:9);round++){
   const order=shuffle(queries);
   for(let start=0;start<order.length;start+=3){
    const versions=closure&&size===480?['baseline','control','controlDetailed','candidate']:['baseline','candidate'];
    const jobs=order.slice(start,start+3).map((query,index)=>({query,slot:start+index,versions:shuffle(versions)}));
    const samples=await Promise.all(jobs.map(async({query,slot,versions})=>{
     const samples=[];
     for(const version of versions){
      const {result,...sample}=await native(version,{query,mode:'auto',limit:requestLimit});
      samples.push({size,query,version,round,slot,...sample,count:result.count});
     }
     return samples;
    }));
    measurements.push(...samples.flat());
   }
   writeFileSync(output+'.partial',JSON.stringify({prefix,population,measurements,registeredIds:registered,explains,databaseSizeBefore,
    seed,seedEmbeddingCalls,vectorPolls},null,2));
   console.log(JSON.stringify({size,round:round+1,pairs:measurements.length/2,vectors:registered.length}));
  }
  if(closure){
   for(const requestedLimit of size===480?[5,10,30]:[5]){
    const order=shuffle(queries);
    for(let i=0;i<order.length;i+=3){
     await Promise.all(order.slice(i,i+3).map(async query=>{
      for(const version of shuffle(['control','candidate'])){
       const {result,...sample}=await native(version,{query,mode:'auto',limit:requestedLimit},true);
       diagnostics.push({size,query,version,limit:requestedLimit,...sample,count:result.count});
      }
     }));
    }
   }
   if(cappedPort){
    for(const requestedLimit of size===480?[5,10,30]:[5]){
     const rounds=requestedLimit===5?3:1;
     for(let pass=0;pass<rounds;pass++){
      const order=shuffle(queries);
      for(let i=0;i<order.length;i+=3){
       await Promise.all(order.slice(i,i+3).map(async query=>{
        for(const version of shuffle(['baseline','candidate'])){
         const request={size,query,version,limit:requestedLimit};
         try{capped.push({...request,sample:await native(version,{query,mode:'auto',limit:requestedLimit},false,`http://127.0.0.1:${cappedPort}`)});}
         catch(error){capped.push({...request,error:error instanceof Error?error.message:String(error)});}
        }
       }));
      }
     }
    }
   }
   writeFileSync(output+'.diagnostics',JSON.stringify({diagnostics,capped},null,2));
  }
 }
 if(release){
  writeFileSync(output,JSON.stringify({population,releaseSamples,registeredIds:registered,seedEmbeddingCalls,vectorPolls,
   d1SharedSizeBefore:databaseSizeBefore,d1SharedSizeAfter:(await single('SELECT 1')).meta.size_after},null,2));
 }else if(naturalOnly){
  const storage=(await single('SELECT 1')).meta.size_after;
  writeFileSync(output,JSON.stringify({population,explains,measurements,diagnostics,capped,registeredIds:registered,wrapperControl,lean,requestLimit,
   d1SharedSizeBefore:databaseSizeBefore,d1SharedSizeAfter:storage},null,2));
  process.exitCode=0;
 }else{
 for(const version of longOnly?[]:['baseline','candidate']){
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
 const indexed=await native('candidate',{query:'尾部的 needle',mode:'lexical',granularity:'passage',limit:5},true);
 assert.equal(indexed.result.results[0]?.id,longId);
 const control=await native('control',{query:'尾部的 needle',mode:'lexical',granularity:'passage',limit:5},true);
 assert.equal(control.result.results[0]?.id,longId);
 assert.equal(control.result.results[0]?.sourceStart,indexed.result.results[0]?.sourceStart);
 longIndex={longId,sourceCodeUnits,batches,workerCalls,rowsWritten,rowsRead,search:pending.stats,
  lexicalCandidate:{stats:indexed.stats,wallMs:indexed.wallMs,clientMs:indexed.clientMs},
  lexicalControl:{stats:control.stats,wallMs:control.wallMs,clientMs:control.clientMs}};
 if(longPairs){
  const tail='尾部的 needle 在这里。';
  const id=namespace+'-long-tail';
  const embedded=await cloud<{data:Array<{embedding:number[]}>}>(root+'/ai/run/@cf/google/embeddinggemma-2',
   {input:['title: Long native | text: '+tail],dimensions:512});
  seedEmbeddingCalls++;
  const vector=embedded.data[0]!.embedding;
  await single('INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content,source_start,source_end) VALUES(?,?,1,418,?,?,?)',
   [id,longId,tail,448004,448004+tail.length]);
  registered.push(id);
  await cloud(vectorRoute+'/upsert',JSON.stringify({id,namespace,values:vector,metadata:{record_id:longId,revision:1,chunk_index:418}}),true);
  let visible=false;
  for(let i=0;i<30;i++){
   vectorPolls++;
   const found=await cloud<{matches:Array<{id:string}>}>(vectorRoute+'/query',{vector,namespace,topK:5,returnMetadata:'none'});
   if(found.matches.some(match=>match.id===id)){visible=true;break;}
   await new Promise(resolve=>setTimeout(resolve,2500));
  }
  assert.ok(visible);
  const sourcePairs=[];
  const byMode={lexical:['尾部的 needle','尾部 needle','尾部的','needle 在这里'],
   semantic:['尾部的 needle 在这里。','尾部的 needle','needle 在这里','Where is the needle at the end?']};
  for(const [mode,terms] of Object.entries(byMode)){
   for(let round=0;round<25;round++){
    const jobs=shuffle(terms).map(query=>({query,versions:shuffle(['control','candidate'])}));
    const samples=await Promise.all(jobs.map(async ({query,versions})=>{
     const pair=[];
     for(const version of versions){
      const sample=await native(version,{query,mode,granularity:'passage',limit:5,minScore:.45});
      const {result,...timings}=sample;
      const hit=result.results.find(hit=>hit.id===longId && (hit.sourceStart??0)>440000);
      assert.ok(hit,'Long original was not located by '+version+' / '+mode+' / '+query);
      pair.push({version,mode,query,round,...timings,hit});
     }
     assert.deepEqual(pair.map(sample=>sample.hit.sourceStart),[pair[0]!.hit.sourceStart,pair[0]!.hit.sourceStart]);
     assert.deepEqual(pair.map(sample=>sample.hit.sourceEnd),[pair[0]!.hit.sourceEnd,pair[0]!.hit.sourceEnd]);
     return pair;
    }));
    sourcePairs.push(...samples.flat());
    writeFileSync(output+'.partial',JSON.stringify({population,registeredIds:registered,sourcePairs},null,2));
   }
   console.log(JSON.stringify({longSource:mode,pairs:sourcePairs.length/2}));
  }
  longIndex.sourcePairs=sourcePairs;
 }
 checks.literal=await native('candidate?fault=literal',{query:'deadbeef',mode:'auto',granularity:'passage'});
 checks.fts=await native('candidate?fault=fts',{query:'absent_hash',mode:'auto',granularity:'passage'});
 checks.both=await native('candidate?fault=both',{query:'/missing',mode:'auto',granularity:'grouped'});
 for(const [name,channels] of [['literal',['literal']],['fts',['bm25']],['both',['literal','bm25']]] as const){
  const response=checks[name] as Invocation;
  assert.equal(response.result.degraded,true);
  assert.deepEqual(response.result.unavailableChannels,[...channels]);
 }
 assert.equal((checks.literal as Invocation).result.results[0]?.id,idFor(0));
 checks.fallback=await native('fallback',{query:'deadbeef',mode:'auto',granularity:'passage'});
 assert.equal((checks.fallback as Invocation).result.results[0]?.id,idFor(0));
 checks.lag=await native('candidate',{query:'尾部的 needle',mode:'auto',limit:5,granularity:'passage'});
 checks.structured=await Promise.all(requestSet.slice(-3).map(request=>native('candidate',request)));
 const percentile=(items:number[],p:number)=>[...items].sort((a,b)=>a-b)[Math.ceil(items.length*p)-1];
 const profiles=(longOnly?[]:[12,120,480]).flatMap(size=>['baseline','candidate'].map(version=>{
  const scoped=measurements.filter(item=>item.size===size&&item.version===version);
  return {size,version,n:scoped.length,p50:percentile(scoped.map(item=>item.clientMs),.5),
   p95:percentile(scoped.map(item=>item.clientMs),.95),p99:percentile(scoped.map(item=>item.clientMs),.99),
   firstRoundP95:percentile(scoped.filter(item=>item.round===0).map(item=>item.clientMs),.95),
   reuseP95:percentile(scoped.filter(item=>item.round!==0).map(item=>item.clientMs),.95),
   isolatedFirst:scoped.filter(item=>item.isolation.sequence===1).map(item=>item.clientMs),
   repeatP95:[0,3,6].map(round=>percentile(scoped.filter(item=>item.round>=round&&item.round<round+3).map(item=>item.clientMs),.95)),
   workerWallP95:percentile(scoped.map(item=>item.wallMs),.95),
   rowsRead:scoped.reduce((total,item)=>total+item.stats.rowsRead,0)/scoped.length,
   embeddingCalls:scoped.reduce((total,item)=>total+item.stats.embeddingCalls,0),
   vectorCalls:scoped.reduce((total,item)=>total+item.stats.vectorCalls,0)};
 }));
 const storage=(await single('SELECT 1')).meta.size_after;
 writeFileSync(output,JSON.stringify({profiles,population,explains,longIndex,measurements,diagnostics,capped,concurrent,checks,seedEmbeddingCalls,vectorPolls,
  registeredIds:registered,resumed:resume,d1SharedSizeBefore:databaseSizeBefore,d1SharedSizeAfter:storage},null,2));
 console.log(JSON.stringify({profiles,longIndex,concurrent:concurrent.map(({version,batchClientMs})=>({version,batchClientMs})),
  d1SharedGrowthBytes:storage-databaseSizeBefore},null,2));
 }
}finally{
 const failures=[];
 for(let i=0;i<registered.length;i+=100){
  try{await cloud(vectorRoute+'/delete_by_ids',{ids:registered.slice(i,i+100)});}
  catch(error){failures.push(error);}
 }
 // Drop only this run's validated names. Remove record/content triggers
 // before deleting the lexical tables they reference.
 for(const table of ['search_chunks','record_contents','records','folders',...scratchTables.filter(name=>name.startsWith('search_lexical_')),'web_sessions','search_settings'])
  try{await single('DROP TABLE IF EXISTS '+table);}catch(error){failures.push(error);}
 if(failures.length){
  console.error(new AggregateError(failures,'Scratch cleanup needs verification'));
  process.exitCode=1;
 }
}
