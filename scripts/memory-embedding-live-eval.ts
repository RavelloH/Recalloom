/* Actual Workers AI embedding component evaluation; no RC1 login or database writes.
 * Synthetic corpus only. Use the same account's existing Workers AI permission.
 * node --import tsx scripts/memory-embedding-live-eval.ts
 * Explicit --vectorize-rc1 additionally tests synthetic vectors on the empty RC1 index.
 */
import assert from 'node:assert/strict';
import {embed,EMBEDDING_MODEL,EMBEDDING_DIMENSIONS} from '../src/indexing.js';
import {memoryProjection,memoryQueryProjection} from '../src/memory/indexing.js';
import {RECALL_GATES} from '../src/memory/recall.js';
import type {Env} from '../src/types.js';
const docs=[
 ['cache','缓存容量','测试项目将热数据保存在 16 GiB 内存缓存中，超过上限后淘汰最久未访问的条目。'],
 ['cold','冷数据归档','三十天以前的日志会被压缩为 Parquet 文件，保存到对象存储。'],
 ['auth','客户端授权','旧授权刷新时保留原先的权限；扩大管理权限必须重新征得用户同意。'],
 ['backup','备份恢复','备份导入必须预览冲突，不能恢复已经永久删除的记录。'],
 ['deploy','部署边界','只允许在隔离测试环境发布，正式环境部署需要额外明确批准。'],
 ['network','网络连接','客户端使用 WireGuard 隧道连接服务器，连接失败时检查 DNS 及路由。'],
 ['study','学习安排','英语考试复习重点为听力、阅读和翻译练习。'],
 ['garden','植物养护','室内绿植需要散射光，土壤干燥后再浇水。'],
 ['cache-disk','磁盘空间','测试服务器有 80 GiB 固态磁盘，用于存储构建产物与日志。'],
 ['archive-mail','邮件归档','已处理的邮件移动到归档文件夹，方便日后按发件人查询。'],
 ['login','登录会话','网页登录状态保留九十天；退出登录将撤销当前会话。'],
 ['migration','数据库升级','结构升级时保留原有记录、历史版本与外键，重复执行迁移不应修改数据。']
] as const;
const queries=[
 ['cache-zh','热层最多可以容纳多少数据？','cache'],
 ['cache-en','How much RAM can the hot cache hold?','cache'],
 ['cold-zh','较早的访问日志应该存放在哪里？','cold'],
 ['cold-en','Where do old analytics logs go?','cold'],
 ['auth','客户端更新令牌是否可以自动获得更多权限？','auth'],
 ['backup','已经彻底遗忘的数据能否从旧副本重新出现？','backup'],
 ['deploy','可以直接把变更发布到正式站点吗？','deploy'],
 ['network','远程隧道无法连通时应该排查什么？','network'],
 ['study','What should I practice before the English exam?','study'],
 ['garden','盆栽应该多久补充水分？','garden'],
 ['disk','构建产物所在的硬盘有多大？','cache-disk'],
 ['migration','重复运行数据库结构更新会丢失以前的版本吗？','migration'],
 ['negative-1','What is the distance from Earth to the Moon?',null],
 ['negative-2','怎么烤出松软的法式面包？',null],
 ['negative-3','What is the price of a violin?',null],
 ['negative-4','东京明天的天气怎么样？',null]
] as const;
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
assert.match(account??'',/^[a-f0-9]{32}$/i);
assert.ok(token,'Workers AI API access must already be configured');
let calls=0;
const env={AI:{run:async(model:string,body:unknown)=>{
 const response=await fetch('https://api.cloudflare.com/client/v4/accounts/'+account+'/ai/run/'+model,{
  method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
  body:JSON.stringify(body),signal:AbortSignal.timeout(45000)});
 calls++;
 const json=await response.json() as any;
 if(!response.ok||!json.success)throw new Error('Workers AI HTTP '+response.status+' code '+(json.errors?.[0]?.code??'unknown'));
 return json.result;
}}} as unknown as Env;
async function batches(texts:string[]){
 const vectors:number[][]=[];
 for(let i=0;i<texts.length;i+=8)vectors.push(...await embed(env,texts.slice(i,i+8)));
 return vectors;
}
const dot=(a:number[],b:number[])=>a.reduce((s,x,i)=>s+x*b[i]!,0)/(Math.hypot(...a)*Math.hypot(...b));
const docVectors=await batches(docs.flatMap(([,title,content])=>memoryProjection({subject_id:null,title,content})));
const queryVectors=await batches(queries.map(([,q])=>memoryQueryProjection(q)));
const rows=queries.map(([id,_,expected],i)=>{
 const ranked=docs.map(([id],j)=>({id,score:dot(queryVectors[i]!,docVectors[j]!)})).sort((a,b)=>b.score-a.score);
 const top=ranked[0]!;
 const admitted=ranked.filter(r=>r.score>=RECALL_GATES.memoryFloor&&r.score>=top.score-RECALL_GATES.memorySpread);
 const expectedScore=expected===null?null:ranked.find(r=>r.id===expected)!.score;
 return {id,expected,top:top.id,topScore:+top.score.toFixed(4),expectedScore:expectedScore===null?null:+expectedScore.toFixed(4),admitted:admitted.map(r=>({id:r.id,score:+r.score.toFixed(4)})),passed:expected===null?admitted.length===0:admitted.some(r=>r.id===expected)};
});
const admittedCount=rows.reduce((n,r)=>n+r.admitted.length,0);
const relevantCount=rows.filter(r=>r.expected!==null&&r.passed).length;
const precision=admittedCount?relevantCount/admittedCount:0;
console.log(JSON.stringify({admittedCount,relevantCount,precision,model:EMBEDDING_MODEL,dimensions:EMBEDDING_DIMENSIONS,calls,documents:docs.length,queries:queries.length,gates:RECALL_GATES,top1:rows.filter(r=>r.expected!==null&&r.expected===r.top).length,positivePass:rows.filter(r=>r.expected!==null&&r.passed).length,negativePass:rows.filter(r=>r.expected===null&&r.passed).length,rows,note:'Component evaluation only; actual Workers AI vectors and local cosine ranking. No literal matching, ANN, D1, RC1 application authentication or Curator generation tested.'},null,2));

if(process.argv.includes('--vectorize-rc1')){
 const {readFileSync,mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {randomUUID}=await import('node:crypto');
 const config=JSON.parse(readFileSync('wrangler.deploy.jsonc','utf8').replace(/^\uFEFF/,''));
 const name='recalloom-memory-v2-rc1';
 const index=name+'-memory';
 assert.equal(config.name,name);
 assert.equal(config.d1_databases?.[0]?.database_name,name);
 assert.ok(config.vectorize?.some((x:any)=>x.binding==='MEMORY_VECTORIZE'&&x.index_name===index));
 const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/vectorize/v2/indexes/'+index;
 async function api(path:string,body?:unknown){
  const ndjson=path==='/upsert';
  const res=await fetch(base+path,{method:body===undefined?'GET':'POST',
   headers:{authorization:'Bearer '+token,...(body===undefined?{}:{'content-type':ndjson?'application/x-ndjson':'application/json'})},
   body:body===undefined?undefined:ndjson?String(body):JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  const j=await res.json() as any;
  if(!res.ok||!j.success)throw Error('Vectorize '+path+' HTTP '+res.status+' code '+(j.errors?.[0]?.code??'unknown'));
  return j.result;
 }
 const info=await api('/info');
 assert.equal(info.dimensions,EMBEDDING_DIMENSIONS);
 assert.equal(info.vectorCount,0,'RC1 must be empty; no shared-index test allowed');
 const initialList=await api('/list?count=100');
 assert.equal(initialList.totalCount,0,'RC1 data plane must also be empty');
 const scope='synthetic-'+randomUUID(),other=scope+'-other';
 const vectors:{id:string;values:number[];metadata:{scope:string;entry:string;gen:number}}[]=docs.map(([id],i)=>({id:scope+'-'+id,values:docVectors[i]!,metadata:{scope,entry:id,gen:1}}));
 vectors.push({id:scope+'-other-one',values:docVectors[0]!,metadata:{scope:other,entry:'other-one',gen:1}},
 {id:scope+'-other-two',values:docVectors[0]!,metadata:{scope:other,entry:'other-two',gen:2}});
 const ids=vectors.map(v=>v.id);
 const dir=mkdtempSync(join(tmpdir(),'recalloom-rc1-vector-eval-'));
 const journal=join(dir,'cleanup.json');
 writeFileSync(journal,JSON.stringify({index,ids},null,2));
 console.log('VECTOR_TEST_JOURNAL '+journal);
 const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
 let startedWrite=false,cleaned=false;
 async function visible(expected:number,mutationId:string){
  for(let i=0;i<35;i++){
   const info=await api('/info');
   if(info.processedUpToMutation===mutationId&&info.vectorCount===expected)return;
   await delay(2000);
  }
  throw Error('Vector mutation visibility timeout: expected '+expected+' for '+mutationId);
 }
 const query=async(vector:number[],filter:Record<string,unknown>)=>{
  const start=performance.now(),r=await api('/query',{vector,topK:20,filter,returnMetadata:'all'});
  assert.ok(Array.isArray(r.matches));
  return {matches:r.matches as {id:string;score:number;metadata?:{scope?:string;entry?:string;gen?:number}}[],ms:Math.round(performance.now()-start)};
 };
 try{
  startedWrite=true;
  const start=performance.now();
  const mutation=await api('/upsert',vectors.map(v=>JSON.stringify(v)).join('\n'));
  writeFileSync(journal,JSON.stringify({index,ids,upsertMutation:mutation.mutationId},null,2));
  console.log('VECTOR_UPSERT '+JSON.stringify({mutationId:mutation.mutationId,count:ids.length}));
  await visible(ids.length,mutation.mutationId);
  let ready=false,idReadPassed=false,listPassed=false;
  const dataDeadline=Date.now()+90000;
  while(Date.now()<dataDeadline){
   const [listed,found,probe]=await Promise.all([api('/list?count=100'),api('/get_by_ids',{ids}),query(queryVectors[0]!,{scope})]);
   assert.ok(Array.isArray(found),'Unexpected get_by_ids response');
   listPassed=listed.totalCount===ids.length;
   idReadPassed=found.length===ids.length&&found.every((v:{id:string})=>ids.includes(v.id));
   ready=probe.matches.length===docs.length&&probe.matches.every(m=>m.metadata?.scope===scope&&ids.includes(m.id));
   console.log('VECTOR_DATA_VISIBILITY '+JSON.stringify({list:listed.totalCount,found:found.length,matches:probe.matches.length,elapsedMs:Math.round(performance.now()-start)}));
   if(ready&&idReadPassed&&listPassed)break;
   await delay(3000);
  }
  assert.ok(ready,'ANN data plane not visible before deadline');
  console.log('VECTOR_VISIBLE_MS '+Math.round(performance.now()-start));
  const actual=[];
  for(let i=0;i<queries.length;i++){
   const [id,,expected]=queries[i]!;
   const {matches,ms}=await query(queryVectors[i]!,{scope});
   assert.ok(matches.every(m=>m.metadata?.scope===scope&&m.metadata?.gen===1&&docs.some(d=>d[0]===m.metadata?.entry&&m.id===scope+'-'+d[0])),'Unexpected scope/metadata for '+id);
   const top=matches[0];
   const admitted=top?matches.filter(m=>m.score>=RECALL_GATES.memoryFloor&&m.score>=top.score-RECALL_GATES.memorySpread):[];
   const exact=top?docVectors[docs.findIndex(d=>d[0]===top.metadata?.entry)]!:null;
   const row={id,expected,top:top?.metadata?.entry??null,topScore:top?.score??null,exactTop:rows[i]!.top,
    scoreDelta:top&&exact?Math.abs(top.score-dot(queryVectors[i]!,exact)):null,matches:matches.length,
    admitted:admitted.map(m=>m.metadata?.entry),ms,passed:expected===null?admitted.length===0:admitted.some(m=>m.metadata?.entry===expected)};
   actual.push(row);
   console.log('VECTOR_CASE '+JSON.stringify(row));
  }
  const otherAll=await query(docVectors[0]!,{scope:other});
  assert.equal(otherAll.matches.length,2);
  assert.ok(otherAll.matches.every(m=>m.metadata?.scope===other));
  const otherGen=await query(docVectors[0]!,{scope:other,gen:2});
  assert.equal(otherGen.matches.length,1);assert.equal(otherGen.matches[0]!.id,scope+'-other-two');
  const missing=await query(docVectors[0]!,{scope:scope+'-absent'});assert.equal(missing.matches.length,0);
  const times=actual.map(r=>r.ms).sort((a,b)=>a-b);
  console.log('VECTOR_RESULT '+JSON.stringify({index,queries:actual.length,top1:actual.filter(r=>r.expected!==null&&r.top===r.expected).length,
   positivePass:actual.filter(r=>r.expected!==null&&r.passed).length,negativePass:actual.filter(r=>r.expected===null&&r.passed).length,
   exactTopAgreement:actual.filter(r=>r.top===r.exactTop).length,maxScoreDelta:actual.some(r=>r.scoreDelta!==null)?Math.max(...actual.flatMap(r=>r.scoreDelta===null?[]:[r.scoreDelta])):null,
   admittedCount:actual.reduce((n,r)=>n+r.admitted.length,0),p50Ms:times[Math.floor(times.length*.5)],p95Ms:times[Math.floor(times.length*.95)],metadataFilters:'PASS',idReadPassed,listPassed,actual}));
  assert.ok(actual.every(r=>r.passed),'ANN relevance regression');
  assert.ok(idReadPassed,'Vectorize get_by_ids visibility mismatch');
  assert.ok(listPassed,'Vectorize list visibility mismatch');
 }finally{
  if(startedWrite){
   try{
    const deletion=await api('/delete_by_ids',{ids});
    writeFileSync(journal,JSON.stringify({...JSON.parse(readFileSync(journal,'utf8')),deleteMutation:deletion.mutationId},null,2));
    console.log('VECTOR_DELETE '+JSON.stringify({mutationId:deletion.mutationId}));
    let emptyConfirmed=false;
    for(let i=0;i<35;i++){const info=await api('/info');if(info.vectorCount===0&&info.processedUpToMutation===deletion.mutationId){emptyConfirmed=true;break;}await delay(2000);}
    assert.ok(emptyConfirmed,'Deletion mutation not confirmed');
    const found=await api('/get_by_ids',{ids});
    assert.ok(Array.isArray(found)&&found.length===0,'Synthetic IDs still readable');
    const listed=await api('/list?count=100');
    assert.equal(listed.totalCount,0,'Index list not empty');
    cleaned=true;
    console.log('VECTOR_CLEANUP PASS: all synthetic IDs absent; index vectorCount=0');
   }catch(e){console.error('VECTOR_CLEANUP UNCONFIRMED; retained ID journal '+journal);throw e;}
  }
  if(cleaned||!startedWrite)rmSync(dir,{recursive:true,force:true});
 }
}
