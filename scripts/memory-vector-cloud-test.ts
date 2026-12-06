/* Real-cloud check for Memory indexing and recall against an ISOLATED dev index.
 * Runs the production code paths (outbox processing, recall, garbage collection) with:
 *  - D1: local SQLite fixture with all migrations (synthetic data only)
 *  - AI: real Workers AI EmbeddingGemma 2 via REST
 *  - MEMORY_VECTORIZE: real Vectorize index via REST (default recalloom-memory-dev)
 * Latency includes this machine's round trips to the Cloudflare API, unlike in-Worker
 * bindings, so treat timings as an upper bound. Refuses to touch any non-dev index.
 * Usage: CLOUDFLARE_API_TOKEN=... npx tsx scripts/memory-vector-cloud-test.ts */
import assert from 'node:assert/strict';
import {memoryFixture} from '../test/memory-fixture.js';
import {commitMemoryMutation} from '../src/memory/store.js';
import {forgetMemoryEntry} from '../src/memory/manage.js';
import {processMemoryIndexJobs,collectMemoryVectorGarbage} from '../src/memory/indexing.js';
import {contextSearch} from '../src/memory/recall.js';

const token=process.env.CLOUDFLARE_API_TOKEN,indexName=process.env.MEMORY_DEV_INDEX??'recalloom-memory-dev';
assert.ok(token,'CLOUDFLARE_API_TOKEN required');
assert.match(indexName,/-dev$/,'only an isolated *-dev index may be used');
const api=async(path:string,init:RequestInit={})=>{
 const r=await fetch('https://api.cloudflare.com/client/v4'+path,{...init,headers:{authorization:'Bearer '+token,...init.headers}});
 const j=await r.json() as {success:boolean;result:any;errors:unknown};
 if(!j.success)throw Error(path+' '+JSON.stringify(j.errors));return j.result;
};
const account=(await api('/accounts'))[0].id as string;
const vz=(op:string,body:unknown,ndjson=false)=>api(`/accounts/${account}/vectorize/v2/indexes/${indexName}/${op}`,{method:'POST',
 headers:{'content-type':ndjson?'application/x-ndjson':'application/json'},body:ndjson?body as string:JSON.stringify(body)});
const MEMORY_VECTORIZE={
 upsert:async(vectors:{id:string;values:number[];metadata?:unknown}[])=>vz('upsert',vectors.map(v=>JSON.stringify(v)).join('\n'),true),
 query:async(vector:number[],o:{topK:number;filter?:unknown;returnMetadata?:string})=>vz('query',{vector,topK:o.topK,filter:o.filter,returnMetadata:o.returnMetadata??'all'}),
 getByIds:async(ids:string[])=>vz('get_by_ids',{ids}),
 deleteByIds:async(ids:string[])=>vz('delete_by_ids',{ids})
};
let embedCalls=0;const embedMs:number[]=[];
const AI={run:async(model:string,input:unknown)=>{embedCalls++;const t=performance.now();
 const r=await api(`/accounts/${account}/ai/run/${model}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
 embedMs.push(performance.now()-t);return r;}};

const f=memoryFixture();
const env=f.env as any;env.AI=AI;env.MEMORY_VECTORIZE=MEMORY_VECTORIZE;
env.VECTORIZE={query:async()=>({matches:[],count:0})};
const runId=Date.now().toString(36);
let n=0;
async function remember(title:string,content:string,extra:Record<string,unknown>={}){
 const s='src-'+runId+'-'+(++n);await f.source(s,content);
 return (await commitMemoryMutation(f.env,f.owner,{mutationId:'m-'+s,operations:[{op:'create',type:'fact',title,content,cardinality:'none',sourceIds:[s],...extra}]})).items[0]!.id;
}
const created:string[]=[];
async function drain(){
 const deadline=Date.now()+180_000;
 while(Date.now()<deadline){
  await processMemoryIndexJobs(f.env,8,Date.now()+60_000);
  const left=f.count('memory_index_jobs',"state<>'done'");
  if(!left)return;
  assert.equal(f.count('memory_index_jobs',"state='failed'"),0);
  await new Promise(r=>setTimeout(r,3000));
 }
 throw Error('Memory index did not publish within test deadline');
}
try{
 const ram=await remember('Atlas 内存','Atlas 主机内存为 8GB',{subjectId:'atlas',attributeKey:'ram',cardinality:'single'});
 const os=await remember('Atlas 系统','Atlas 主机运行 Debian 12',{subjectId:'atlas',attributeKey:'os',cardinality:'single'});
 await remember('Orion 内存','Orion 主机内存为 8GB，系统为 Ubuntu',{subjectId:'orion'});
 await remember('磁盘检查','对 Atlas 做任何大型部署前先检查剩余磁盘空间',{type:'constraint',normativeForce:'must'});
 await remember('生产部署','Lumen 已批准开发，但不要部署到生产环境',{type:'decision'});
 await remember('索引故障','两篇长文档索引因执行预算耗尽失败，重试五次，正文未超限',{type:'episode'});
 await remember('包管理器','用户在 Recalloom 项目中使用 pnpm 而不是 npm',{type:'preference',subjectId:'user'});
 const temp=await remember('临时备注','这条合成记忆会被永久遗忘，用于验证向量清理');
 created.push(ram,os,temp);

 let t=performance.now();
 await drain();
 console.log(`index: 8 entries published in ${(performance.now()-t).toFixed(0)} ms, embedding calls ${embedCalls}, per call p50 ${embedMs.sort((a,b)=>a-b)[Math.floor(embedMs.length/2)]!.toFixed(0)} ms`);
 const ids=f.sql.prepare('SELECT vector_ids FROM memory_index_jobs').all().flatMap(r=>JSON.parse(String(r.vector_ids)));
 t=performance.now();let visible=0,polls=0;
 while(performance.now()-t<120_000){
  polls++;visible=(await vz('get_by_ids',{ids})).length;
  if(visible===ids.length)break;await new Promise(r=>setTimeout(r,3000));
 }
 console.log(`visibility: ${visible}/${ids.length} vectors after ${(performance.now()-t).toFixed(0)} ms (${polls} polls)`);
 assert.equal(visible,ids.length,'all vectors become readable');
 // Query-side propagation can lag get_by_ids; wait until a known query sees the index.
 t=performance.now();
 while(performance.now()-t<120_000){
  const probe=await contextSearch(f.env,f.owner,{query:'Atlas 主机运行什么系统',deadlineMs:5000},{knowledge:false});
  if(probe.items.some(i=>i.id===os))break;await new Promise(r=>setTimeout(r,3000));
 }
 console.log(`query visibility after ${(performance.now()-t).toFixed(0)} ms`);

 const cases:[string,(r:Awaited<ReturnType<typeof contextSearch>>)=>boolean][]=[
  ['Atlas 现在有多少内存？',r=>r.items.find(i=>i.section==='memory')?.title==='Atlas 内存'],
  ['Atlas 用什么操作系统',r=>r.items.filter(i=>i.section==='memory').slice(0,2).some(i=>i.title==='Atlas 系统')],
  ['之前长文档索引为什么失败',r=>r.items.find(i=>i.section==='memory')?.title==='索引故障'],
  ['装依赖用哪个包管理器',r=>r.items.filter(i=>i.section==='memory').slice(0,3).some(i=>i.title==='包管理器')],
  ['可以把 Lumen 发布到生产吗',r=>r.items.some(i=>i.title==='生产部署')],
  ['准备在 Atlas 上部署一个大模型',r=>r.items.some(i=>i.section==='constraint'&&i.title==='磁盘检查')]
 ];
 const latency:number[]=[];
 for(const [query,ok] of cases){
  const s=performance.now();const r=await contextSearch(f.env,f.owner,{query,deadlineMs:5000},{knowledge:false});latency.push(performance.now()-s);
  console.log((ok(r)?'PASS ':'MISS ')+query+' -> '+r.items.filter(i=>i.section!=='core').map(i=>i.section[0]+':'+i.title+(i.score?'('+i.score.toFixed(3)+')':'')).join(', '));
 }
 latency.sort((a,b)=>a-b);
 console.log(`recall latency from this machine: p50 ${latency[Math.floor(latency.length/2)]!.toFixed(0)} ms, max ${latency.at(-1)!.toFixed(0)} ms`);
 const unknown=await contextSearch(f.env,f.owner,{query:'Atlas 的 CPU 是什么型号？',deadlineMs:5000},{knowledge:false});
 console.log('no-answer probe (CPU never stored): top memory scores',unknown.items.filter(i=>i.section==='memory').map(i=>i.title+':'+i.score).join(', '));

 // Supersede -> new generation published, old vector collected.
 await f.source('up-'+runId,'Atlas 升级到 16GB');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'sup-'+runId,operations:[{op:'supersede',targetId:ram,expectedStateRevision:1,sourceIds:['up-'+runId],content:'Atlas 主机内存为 16GB',reason:'upgrade'}]});
 await drain();
 await forgetMemoryEntry(f.env,f.owner,temp,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 const garbage=f.sql.prepare('SELECT vector_id FROM memory_vector_garbage').all().map(r=>String(r.vector_id));
 console.log('garbage queued:',garbage.join(', '));
 await collectMemoryVectorGarbage(f.env);
 t=performance.now();let remaining=garbage.length;
 while(performance.now()-t<120_000){await collectMemoryVectorGarbage(f.env);remaining=(await vz('get_by_ids',{ids:garbage})).length;if(!remaining&&!f.count('memory_vector_garbage'))break;await new Promise(r=>setTimeout(r,3000));}
 console.log(`deletion visible after ${(performance.now()-t).toFixed(0)} ms (remaining ${remaining})`);
 assert.equal(remaining,0);assert.equal(f.count('memory_vector_garbage'),0);
 console.log(`total embedding calls: ${embedCalls}`);
}finally{
 const all=[...new Set([...f.sql.prepare('SELECT vector_ids FROM memory_index_jobs UNION ALL SELECT vector_ids FROM memory_index_checkpoints').all().flatMap(r=>JSON.parse(String(r.vector_ids)) as string[]),...f.sql.prepare('SELECT vector_id FROM memory_vector_garbage').all().map(r=>String(r.vector_id))])];
 if(all.length)await vz('delete_by_ids',{ids:all}).catch(e=>console.error('cleanup failed',e));
 console.log('cleanup: deleted',all.length,'test vectors');
 f.sql.close();
}
