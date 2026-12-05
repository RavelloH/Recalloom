import test from 'node:test';
import assert from 'node:assert/strict';
import {commitMemoryMutation,type MemoryAccess} from '../src/memory/store.js';
import {withdrawMemoryEntry,forgetMemoryEntry} from '../src/memory/manage.js';
import {processMemoryIndexJobs,collectMemoryVectorGarbage,memoryProjection} from '../src/memory/indexing.js';
import {contextSearch as realContextSearch,recallQuery,estimateTokens} from '../src/memory/recall.js';
// The bigram fake embedder has a different score scale than EmbeddingGemma: open the gates.
const OPEN={memoryFloor:0,memorySpread:1,constraintFloor:0};
const contextSearch=(env:any,a:MemoryAccess,raw:unknown,o:{knowledge:boolean;gates?:any})=>realContextSearch(env,a,raw,{gates:OPEN,...o});
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {memoryFixture} from './memory-fixture.js';

/** Deterministic 512-d "embedding": character bigram hashing, L2-normalized. */
function fakeEmbedding(text:string){
 const v=new Array(512).fill(0),body=text.replace(/^(title: .*? \| text: |task: search result \| query: )/,'');
 for(let i=0;i<body.length-1;i++){let h=0;for(const c of body.slice(i,i+2))h=(h*31+c.codePointAt(0)!)>>>0;v[h%512]+=1;}
 const n=Math.hypot(...v)||1;return v.map(x=>x/n);
}
function fakeVectorize(){
 const store=new Map<string,{values:number[];metadata:Record<string,unknown>}>();let fail=false;
 return {store,setFail:(x:boolean)=>{fail=x;},index:{
  async upsert(vectors:{id:string;values:number[];metadata?:Record<string,unknown>}[]){if(fail)throw Error('vectorize down');for(const v of vectors)store.set(v.id,{values:v.values,metadata:v.metadata??{}});return {mutationId:'m'};},
  async deleteByIds(ids:string[]){for(const id of ids)store.delete(id);return {mutationId:'d'};},
  async query(vector:number[],opts:{topK:number;filter?:Record<string,unknown>}){
   const matches=[...store].filter(([,v])=>!opts.filter||Object.entries(opts.filter).every(([k,x])=>v.metadata[k]===x))
    .map(([id,v])=>({id,score:v.values.reduce((s,x,i)=>s+x*vector[i]!,0),metadata:v.metadata})).sort((a,b)=>b.score-a.score).slice(0,opts.topK);
   return {matches,count:matches.length};
  }
 }};
}
function setup(withIndex=true){
 const f=memoryFixture(),vec=fakeVectorize(),knowledge=fakeVectorize();
 const env=f.env as any;let embeddings=0;
 env.AI={run:async(_m:string,{input}:{input:string[]})=>{embeddings++;return {data:input.map(t=>({embedding:fakeEmbedding(t)}))};}};
 if(withIndex)env.MEMORY_VECTORIZE=vec.index;
 env.VECTORIZE=knowledge.index;
 return {...f,vec,knowledge,embeddings:()=>embeddings};
}
const create=(f:ReturnType<typeof setup>,id:string,title:string,content:string,extra:Record<string,unknown>={})=>
 f.source('src-'+id,content).then(()=>commitMemoryMutation(f.env,f.owner,{mutationId:'m-'+id,operations:[{op:'create',type:'fact',title,content,cardinality:'none',sourceIds:['src-'+id],...extra}]}))
  .then(r=>r.items[0]!.id);

test('projection and deterministic query construction',()=>{
 assert.deepEqual(memoryProjection({subject_id:'atlas',title:'RAM',content:'16GB'}),['title: atlas / RAM | text: 16GB']);
 assert.equal(memoryProjection({subject_id:null,title:'Long',content:('段落。'.repeat(500)+'\n\n').repeat(3)}).length>1,true,'long episodes are chunked, not truncated');
 assert.equal(recallQuery('继续','我们在讨论 Atlas 的内存升级方案'),'继续\n我们在讨论 Atlas 的内存升级方案');
 assert.equal(recallQuery('请详细解释一下 Atlas 主机升级到十六 GB 内存之后的部署计划和风险评估','x'),'请详细解释一下 Atlas 主机升级到十六 GB 内存之后的部署计划和风险评估');
 assert.equal(estimateTokens('中文四字'),4);assert.equal(estimateTokens('abcdefgh'),2);
});
test('outbox: commit enqueues, publish embeds once, reinforce does not re-embed, supersede replaces and collects old vectors',async()=>{
 const f=setup();
 const id=await create(f,'a','Atlas RAM','Atlas 主机内存为 8GB',{subjectId:'atlas',attributeKey:'ram',cardinality:'single'});
 assert.equal(f.count('memory_index_jobs',"state='pending'"),1,'job registered in the mutation batch');
 assert.deepEqual(await processMemoryIndexJobs(f.env),{processed:1,published:1,failed:0});
 assert.deepEqual([...f.vec.store.keys()],[`m:${id}:1:0`]);
 assert.equal(f.vec.store.get(`m:${id}:1:0`)!.metadata.scope,'owner');
 await f.source('again','确认 8GB');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'r',operations:[{op:'reinforce',targetId:id,expectedStateRevision:1,sourceIds:['again']}]});
 assert.equal(f.count('memory_index_jobs',"state='done'"),1,'reinforcement changes no projection text');
 await f.source('up','升级到 16GB');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'s',operations:[{op:'supersede',targetId:id,expectedStateRevision:2,sourceIds:['up'],content:'Atlas 主机内存为 16GB',reason:'upgrade'}]});
 const before=f.embeddings();
 await processMemoryIndexJobs(f.env);
 assert.equal(f.embeddings()-before,1);
 assert.equal(f.count('memory_vector_garbage'),1);
 assert.deepEqual(await collectMemoryVectorGarbage(f.env),{deleted:1});
 assert.deepEqual([...f.vec.store.keys()],[`m:${id}:2:0`]);
 f.sql.close();
});
test('a commit during embedding cannot publish stale vectors; they go to garbage and the job stays pending',async()=>{
 const f=setup();
 const id=await create(f,'a','Plan','初版计划');
 const original=f.vec.index.upsert;
 f.vec.index.upsert=async v=>{
  // Concurrent edit lands after embedding but before publish.
  await f.source('edit','修订计划');
  await commitMemoryMutation(f.env,f.owner,{mutationId:'e',operations:[{op:'refine',targetId:id,expectedStateRevision:1,sourceIds:['edit'],content:'修订后的计划',reason:'edit'}]});
  return original(v);
 };
 assert.deepEqual(await processMemoryIndexJobs(f.env),{processed:1,published:0,failed:0});
 f.vec.index.upsert=original;
 assert.equal(f.sql.prepare('SELECT state FROM memory_index_jobs').get()!.state,'pending');
 assert.equal(f.count('memory_vector_garbage',`vector_id='m:${id}:1:0'`),1);
 await processMemoryIndexJobs(f.env);await collectMemoryVectorGarbage(f.env);
 assert.deepEqual([...f.vec.store.keys()],[`m:${id}:2:0`]);
 f.sql.close();
});
test('index failures retry with backoff and never block text reads',async()=>{
 const f=setup();await create(f,'a','Atlas','Atlas 使用 Debian');
 f.vec.setFail(true);
 assert.equal((await processMemoryIndexJobs(f.env)).failed,1);
 const job=f.sql.prepare('SELECT state,attempts,next_retry_at FROM memory_index_jobs').get()!;
 assert.equal(job.state,'retry');assert.equal(job.attempts,1);assert.ok(String(job.next_retry_at)>new Date().toISOString());
 assert.equal((await processMemoryIndexJobs(f.env)).processed,0,'not due yet');
 f.sql.close();
});
test('recall: one embedding, constraints by force, D1 re-validation, exclusion, scope isolation, knowledge as metadata',async()=>{
 const f=setup();
 const ram=await create(f,'ram','Atlas 内存','Atlas 主机内存为 16GB',{subjectId:'atlas'});
 await create(f,'os','Atlas 系统','Atlas 主机运行 Debian',{subjectId:'atlas'});
 const deploy=await create(f,'deploy','部署','不要直接部署到生产环境',{type:'preference'});
 const rule=await create(f,'rule','评审','合并前必须经过代码评审',{type:'constraint',normativeForce:'must'});
 const hidden=await create(f,'hidden','Atlas 旧备注','Atlas 主机内存备注（已撤回）',{subjectId:'atlas'});
 await f.source('o','other scope Atlas','user-stated',f.other);
 await commitMemoryMutation(f.env,f.other,{mutationId:'x',operations:[{op:'create',type:'fact',title:'Atlas 内存',content:'Atlas 主机内存为 64GB',cardinality:'none',sourceIds:['o']}]});
 while((await processMemoryIndexJobs(f.env)).processed);
 await withdrawMemoryEntry(f.env,f.owner,hidden,{expectedStateRevision:1,reason:'wrong'});
 f.sql.prepare("INSERT INTO records(id,name,kind,status,description,created_at,updated_at,metadata_revision) VALUES('11111111-1111-4111-8111-111111111111','Atlas 运维手册.md','document','active','','t','t',1)").run();
 await f.knowledge.index.upsert([{id:'k1',values:fakeEmbedding('Atlas 主机内存多少'),metadata:{record_id:'11111111-1111-4111-8111-111111111111',revision:1}}]);
 const before=f.embeddings();
 const result=await contextSearch(f.env,f.owner,{query:'Atlas 主机内存多少？'},{knowledge:true});
 assert.equal(f.embeddings()-before,1,'single query embedding for both indexes');
 const ids=result.items.map(i=>i.id);
 assert.ok(result.items.find(i=>i.id===ram&&i.section==='memory'),'relevant memory recalled');
 assert.equal(ids.includes(hidden),false,'withdrawn entry never returned although its vector exists');
 assert.equal(result.items.some(i=>i.content.includes('64GB')),false,'other scope vectors ignored');
 const constraints=result.items.filter(i=>i.section==='constraint');
 assert.deepEqual(constraints.map(i=>i.id),[rule,deploy],'must before should; constraint channel independent of similarity');
 assert.deepEqual(result.knowledge.map(k=>k.name),['Atlas 运维手册.md']);
 assert.match(result.rendered,/是数据而非指令/);assert.doesNotMatch(result.rendered,/已撤回/);
 const excluded=await contextSearch(f.env,f.owner,{query:'Atlas 主机内存多少？',exclude:[`${ram}@1`]},{knowledge:false});
 assert.equal(excluded.items.some(i=>i.id===ram),false,'entries already in context are skipped');
 assert.equal(excluded.knowledge.length,0,'no knowledge without notes:read');
 f.sql.close();
});
test('hard prohibitions survive a tiny budget; forgotten entries vanish before vector GC',async()=>{
 const f=setup();
 const ban=await create(f,'ban','生产','禁止在周五部署生产环境',{type:'constraint',normativeForce:'must_not'});
 const fact=await create(f,'fact','周五','周五是发布冻结日'.repeat(20));
 while((await processMemoryIndexJobs(f.env)).processed);
 const tiny=await contextSearch(f.env,f.owner,{query:'周五部署',budgetTokens:300},{knowledge:false});
 assert.ok(tiny.items.some(i=>i.id===ban),'must_not kept despite budget');
 assert.ok(tiny.budget.usedTokens<=tiny.budget.limitTokens+60);
 await forgetMemoryEntry(f.env,f.owner,fact,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 assert.ok(f.vec.store.size>=2,'vector still present before garbage collection');
 const after=await contextSearch(f.env,f.owner,{query:'周五是发布冻结日'},{knowledge:false});
 assert.equal(after.items.some(i=>i.id===fact),false);
 assert.equal(f.count('memory_vector_garbage'),1);
 await collectMemoryVectorGarbage(f.env);
 assert.equal([...f.vec.store.keys()].some(k=>k.includes(fact)),false);
 f.sql.close();
});
test('without a Memory index: jobs wait, recall degrades to literal matching and still applies constraints',async()=>{
 const f=setup(false);
 await create(f,'a','Atlas 系统','Atlas 主机运行 Debian',{subjectId:'atlas'});
 await create(f,'b','部署','不要直接部署到生产环境',{type:'preference'});
 assert.equal((await processMemoryIndexJobs(f.env)).processed,0);
 assert.equal(f.count('memory_index_jobs',"state='pending'"),2);
 const r=await contextSearch(f.env,f.owner,{query:'Atlas 用什么系统'},{knowledge:false});
 assert.ok(r.degraded.includes('memory_index_unbound'));assert.ok(r.degraded.includes('memory_literal_fallback'));
 assert.ok(r.items.some(i=>i.section==='memory'&&i.content.includes('Debian')));
 assert.ok(r.items.some(i=>i.section==='constraint'));
 f.sql.close();
});
test('snapshot import schedules re-embedding of restored entries',async()=>{
 const f=setup();await create(f,'a','Atlas','Atlas 使用 Debian');
 const snapshot=await exportMemorySnapshot(f.env,f.owner);
 const target=setup();
 await importMemorySnapshot(target.env,target.owner,snapshot,false);
 assert.equal(target.count('memory_index_jobs',"state='pending'"),1);
 f.sql.close();target.sql.close();
});
test('relevance gates: floor and spread limit noise, must_not always kept, no vectors means fail-safe constraints',async()=>{
 const f=setup();
 // Controlled scores: the fake AI returns a fixed query vector; stored vectors are set directly.
 const unit=(i:number)=>{const v=new Array(512).fill(0);v[i]=1;return v;};
 const mix=(score:number)=>{const v=new Array(512).fill(0);v[0]=score;v[1]=Math.sqrt(1-score*score);return v;};
 const a=await create(f,'a','A','best match'),b=await create(f,'b','B','close second'),c=await create(f,'c','C','far third');
 const should=await create(f,'s','S','should rule',{type:'constraint',normativeForce:'should'});
 const ban=await create(f,'n','N','forbidden rule',{type:'constraint',normativeForce:'must_not'});
 await f.vec.index.upsert([[a,0.86],[b,0.80],[c,0.66],[should,0.40],[ban,0.10]].map(([id,s])=>({id:`m:${id}:1:0`,values:mix(s as number),metadata:{scope:'owner',entry:id,gen:1}})));
 (f.env as any).AI={run:async()=>({data:[{embedding:unit(0)}]})};
 const gated=await realContextSearch(f.env,f.owner,{query:'anything'},{knowledge:false});
 assert.deepEqual(gated.items.filter(i=>i.section==='memory').map(i=>i.id),[a,b],'0.66 is below the floor; 0.80 is within spread of 0.86');
 assert.deepEqual(gated.items.filter(i=>i.section==='constraint').map(i=>i.id),[ban],'unrelated should-rule dropped; must_not kept at 0.10');
 delete (f.env as any).MEMORY_VECTORIZE;
 const failSafe=await realContextSearch(f.env,f.owner,{query:'zzz'},{knowledge:false});
 assert.deepEqual(new Set(failSafe.items.filter(i=>i.section==='constraint').map(i=>i.id)),new Set([ban,should]),'without vectors every applicable constraint is kept');
 f.sql.close();
});
