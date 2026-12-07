/* Independent V1.2 cloud ANN acceptance: synthetic reports only, a unique scope,
 * real Workers AI/Vectorize, local SQLite, production curation/index/recall paths.
 * Uses the existing isolated dev index, never a production index. */
import assert from 'node:assert/strict';
import {memoryFixture} from '../test/memory-fixture.js';
import {appendInteractions,requestCandidates,commitCandidates} from '../src/memory/curation.js';
import {processMemoryIndexJobs,memoryQueryProjection} from '../src/memory/indexing.js';
import {embed} from '../src/indexing.js';
import {contextSearch} from '../src/memory/recall.js';

const token=process.env.CLOUDFLARE_API_TOKEN,indexName='recalloom-memory-dev';
// Exact mode isolates relevance/ranking from managed ANN's asynchronous publication.
// It still uses real Workers AI embeddings and the same D1/index/recall code.
const backend=process.env.MEMORY_EVAL_VECTOR_BACKEND??'cloud';
assert.ok(backend==='cloud'||backend==='exact','unknown evaluation backend');
assert.ok(token,'CLOUDFLARE_API_TOKEN required');
const api=async(path:string,init:RequestInit={})=>{
 const r=await fetch('https://api.cloudflare.com/client/v4'+path,{...init,headers:{authorization:'Bearer '+token,...init.headers},signal:AbortSignal.timeout(20_000)});
 const j=await r.json() as {success:boolean;result:any;errors:unknown};
 if(!j.success)throw Error(path+' '+JSON.stringify(j.errors));return j.result;
};
const accounts=await api('/accounts') as {id:string}[];
const account=process.env.CLOUDFLARE_ACCOUNT_ID??(accounts.length===1?accounts[0]!.id:undefined);
assert.ok(account,'set CLOUDFLARE_ACCOUNT_ID if there are multiple accounts');
const base='/accounts/'+account+'/vectorize/v2/indexes/'+indexName;
if(backend==='cloud'){const idx=await api(base);assert.equal(idx.name,indexName);}
type TestVector={id:string;values:number[];metadata:{scope:string}};
const exactVectors=new Map<string,TestVector>();
function cosine(a:number[],b:number[]){
 let dot=0,x=0,y=0;for(let i=0;i<a.length;i++){dot+=a[i]!*b[i]!;x+=a[i]!**2;y+=b[i]!**2;}
 return dot/Math.sqrt(x*y);
}
async function vz(op:string,body:unknown,ndjson=false):Promise<any>{
 if(backend==='cloud')return api(base+'/'+op,{method:'POST',headers:{'content-type':ndjson?'application/x-ndjson':'application/json'},body:ndjson?body as string:JSON.stringify(body)});
 if(op==='upsert'){for(const line of (body as string).split('\n')){const v=JSON.parse(line) as TestVector;exactVectors.set(v.id,v);}return {};}
 if(op==='get_by_ids')return (body as {ids:string[]}).ids.flatMap(id=>exactVectors.has(id)?[exactVectors.get(id)!]:[]);
 if(op==='delete_by_ids'){for(const id of (body as {ids:string[]}).ids)exactVectors.delete(id);return {};}
 assert.equal(op,'query');const q=body as {vector:number[];topK:number;filter:{scope:string}};
 const matches=[...exactVectors.values()].filter(v=>v.metadata.scope===q.filter.scope).map(v=>({...v,score:cosine(q.vector,v.values)})).sort((a,b)=>b.score-a.score).slice(0,q.topK);
 return {matches,count:matches.length};
}
const f=memoryFixture(),scope='eval-v12-'+crypto.randomUUID(),a={scopeId:scope,scopeEpoch:1,actorId:'synthetic-evaluator'};
f.sql.prepare('INSERT INTO memory_scopes(id,owner_id,created_at) VALUES(?,?,?)').run(scope,scope,new Date().toISOString());
const ids=new Set<string>();let calls=0;
const env=f.env as any;
env.AI={run:async(model:string,input:unknown)=>{calls++;return api('/accounts/'+account+'/ai/run/'+model,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});}};
env.MEMORY_VECTORIZE={
 upsert:async(vectors:{id:string;values:number[];metadata?:{scope?:string}}[])=>{
  assert.ok(vectors.every(v=>v.metadata?.scope===scope));vectors.forEach(v=>ids.add(v.id));
  return vz('upsert',vectors.map(v=>JSON.stringify(v)).join('\n'),true);
 },
 query:async(vector:number[],o:{topK:number;filter?:{scope?:string};returnMetadata?:string})=>{
  assert.equal(o.filter?.scope,scope);return vz('query',{vector,topK:o.topK,filter:o.filter,returnMetadata:o.returnMetadata??'all'});
 },
 getByIds:async(v:string[])=>{assert.ok(v.every(id=>ids.has(id)));return vz('get_by_ids',{ids:v});},
 deleteByIds:async(v:string[])=>{assert.ok(v.every(id=>ids.has(id)));return vz('delete_by_ids',{ids:v});}
};
env.VECTORIZE={query:async()=>({matches:[],count:0})};
const cases=[
 ['海棠任务的 TLS 证书更新','合成报告：海棠任务的 TLS 证书更新因 DNS 验证记录缓存未失效而失败，清除旧 TXT 记录并等待传播后通过。','之前海棠的 HTTPS 续签为什么没成功？'],
 ['银杏 SQLite 导出恢复','合成报告：银杏数据导出时出现数据库锁，改用在线 backup API 得到了完整副本，校验行数一致。','银杏如何避免导出数据库时写锁冲突？'],
 ['星河 WebSocket 重连','合成报告：星河实时客户端断线后指数退避重连，补发最后序号后的增量解决了消息遗漏。','星河实时连接恢复后是怎样补齐丢失的事件的？'],
 ['青竹邮件投递故障','合成报告：青竹邮件被拒绝，检查发现 SPF 缺少发件服务器，修正 DNS 后测试邮件送达。','青竹的发信被服务器拒收后来怎么处理？'],
 ['琥珀图像生成缓存','合成报告：琥珀图像生成服务的临时缓存耗尽磁盘，设置按最近访问清理，复测空间稳定。','琥珀之前磁盘快满了，用了什么缓存清理策略？'],
 ['山茶任务时钟漂移','合成报告：山茶定时任务在夏令时切换重复触发，改用 UTC 持久化时间并使用本地时区展示。','山茶为何在换时区时重复执行？'],
 ['云杉 CI 构建失败','合成报告：云杉持续集成的构建由于锁文件与 package.json 不一致失败，重新生成锁文件后恢复。','云杉流水线红灯后来排查到哪个依赖问题？'],
 ['白露归档对象存储','合成报告：白露归档上传大文件中途失败，切换分片上传并保存上传 ID，恢复后不必重传已有分片。','白露传大型备份的时候怎样实现断点续传？'],
 ['雾岛移动端布局','合成报告：雾岛移动页面键盘弹出导致工具栏遮挡输入，使用 visualViewport 高度修复。','雾岛手机键盘盖住输入区的问题最后怎么改？'],
 ['雪松认证重试','合成报告：雪松接口遇到短期访问令牌过期，只刷新一次再重试原请求，避免多个并发请求轮换冲突。','雪松的 OAuth 并发刷新失败是怎么解决的？'],
] as const;
// Only the test harness's propagation deadline is configurable; production recall gates
// and the per-query five-second deadline are unchanged.
function waitBudget(key:string,fallback:number){
 const value=Number(process.env[key]??fallback);
 assert.ok(Number.isInteger(value)&&value>=1000&&value<=600_000,key+' must be between 1000 and 600000 ms');
 return value;
}
const entries:string[]=[];
let failures=0;
try{
 for(let i=0;i<cases.length;i++){
  const [title,body]=cases[i]!,sessionId='eval-'+i;
  const at=new Date().toISOString();
  await appendInteractions(f.env,a,{sessionId,messages:[{hostId:sessionId+'-u',seq:1,role:'user',text:'继续检查',at,timeZone:'UTC'},{hostId:sessionId+'-a',seq:2,role:'assistant',text:body,at,timeZone:'UTC'}]});
  const set=await requestCandidates(f.env,a,{sessionId});
  const receipt=await commitCandidates(f.env,a,{candidateSetId:set.candidateSetId!,reply:JSON.stringify({ops:[{op:'create',type:'episode',title,content:body,sourceIds:['m2']}]})});
  assert.equal(receipt.items.length,1);entries.push(receipt.items[0]!.id);
 }
 console.log('backend',backend,'synthetic scope',scope,'reports',entries.length);
 const deadline=Date.now()+waitBudget('MEMORY_EVAL_INDEX_WAIT_MS',150_000);
 while(f.count('memory_index_jobs',"state<>'done'")&&Date.now()<deadline){
  await processMemoryIndexJobs(f.env,10,Math.min(deadline,Date.now()+50_000));
  const left=f.count('memory_index_jobs',"state<>'done'");
  console.log('pending index jobs',left,'embedding calls',calls,JSON.stringify(f.sql.prepare("SELECT state,last_error,count(*) AS n FROM memory_index_jobs GROUP BY state,last_error").all()));
  if(left)await new Promise(r=>setTimeout(r,2000));
 }
 assert.equal(f.count('memory_index_jobs',"state<>'done'"),0,'all synthetic vectors must publish');
 // Require ANN (not fallback) visibility before measuring, without changing relevance gates.
 let ready=false;
 // Readiness is visibility, not whether the first scored query passes relevance.
 // Otherwise an ordinary retrieval miss would abort the remaining nine cases.
 const queryDeadline=Date.now()+waitBudget('MEMORY_EVAL_QUERY_WAIT_MS',24_000);
 while(Date.now()<queryDeadline){
  const [vector]=await embed(f.env,[memoryQueryProjection(cases[0]![2])]);
  assert.ok(Array.isArray(vector)&&vector.length===512,'query embedding unavailable');
  const visible=await env.MEMORY_VECTORIZE.query(vector,{topK:20,filter:{scope},returnMetadata:'all'});
  if(visible.matches?.some((v:{id:string})=>ids.has(v.id))){ready=true;break;}
  await new Promise(r=>setTimeout(r,2000));
 }
 assert.ok(ready,'ANN visibility check failed');
 const lat:number[]=[];
 for(let i=0;i<cases.length;i++){
  const t=performance.now(),r=await contextSearch(f.env,a,{query:cases[i]![2],sessionId:'new-session-'+i,deadlineMs:5000},{knowledge:false});
  lat.push(performance.now()-t);
  const hit=r.items.find(x=>x.id===entries[i]);
  const ok=Boolean(hit?.trust?.freshness==='unverified'&&hit.trust.reportedBy==='this-client'&&typeof hit.score==='number'&&r.rendered.includes('[Agent-reported; unverified]')&&!r.degraded.some(x=>/literal|unavailable|deadline/.test(x)));
  if(!ok)failures++;
  console.log(ok?'PASS':'MISS',i+1,'score',hit?.score,'degraded',r.degraded.join(','),'returned',r.items.map(x=>x.title).join('; '),'ms',Math.round(lat.at(-1)!));
 }
 lat.sort((x,y)=>x-y);console.log(JSON.stringify({backend,hits:cases.length-failures,total:cases.length,embeddingCalls:calls,p50:Math.round(lat[Math.floor(lat.length/2)]!),max:Math.round(lat.at(-1)!)}));
}finally{
 try{
  if(ids.size){
   const all=[...ids];console.log('cleanup exact test IDs',JSON.stringify(all));await vz('delete_by_ids',{ids:all});
   const cleanupDeadline=Date.now()+waitBudget('MEMORY_EVAL_CLEANUP_WAIT_MS',30_000);
   let remaining=all;while(Date.now()<cleanupDeadline){const found=await vz('get_by_ids',{ids:all}) as {id:string}[];remaining=found.map(v=>v.id);assert.ok(remaining.every(id=>ids.has(id)));if(!remaining.length)break;await new Promise(r=>setTimeout(r,2000));}
   console.log('cleanup: own vectors',all.length,'remaining',JSON.stringify(remaining));assert.equal(remaining.length,0,'synthetic vectors cleanup incomplete');
  }
 }finally{f.sql.close();}
}
assert.ok(failures<=1,'at least 90% independent report vector recall required');
