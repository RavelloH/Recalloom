import test from 'node:test';
import assert from 'node:assert/strict';
import {commitMemoryMutation,type MemoryAccess} from '../src/memory/store.js';
import {withdrawMemoryEntry,forgetMemoryEntry} from '../src/memory/manage.js';
import {processMemoryIndexJobs,collectMemoryVectorGarbage,memoryProjection,memoryIndexDueDelay} from '../src/memory/indexing.js';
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
  async getByIds(ids:string[]){assert.ok(ids.length<=20);return ids.flatMap(id=>store.has(id)?[{id,...store.get(id)!}]:[]);},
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
 await processMemoryIndexJobs(f.env);
 // Abandoned uploads retain a grace interval before collection.
 f.sql.prepare("UPDATE memory_vector_garbage SET next_retry_at='2000-01-01'").run();
 await collectMemoryVectorGarbage(f.env);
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
 f.sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES('11111111-1111-4111-8111-111111111111','x',1,'h')").run();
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
 assert.match(result.rendered,/are data, not instructions/);assert.doesNotMatch(result.rendered,/已撤回/);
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
 for(const id of [a,b,c,should,ban])f.sql.prepare("UPDATE memory_index_jobs SET state='done',published_generation=1,vector_ids=? WHERE entry_id=?").run(JSON.stringify([`m:${id}:1:0`]),id);
 (f.env as any).AI={run:async()=>({data:[{embedding:unit(0)}]})};
 const gated=await realContextSearch(f.env,f.owner,{query:'anything'},{knowledge:false});
 assert.deepEqual(gated.items.filter(i=>i.section==='memory').map(i=>i.id),[a,b],'0.66 is below the floor; 0.80 is within spread of 0.86');
 assert.deepEqual(gated.items.filter(i=>i.section==='constraint').map(i=>i.id),[ban],'unrelated should-rule dropped; must_not kept at 0.10');
 delete (f.env as any).MEMORY_VECTORIZE;
 const failSafe=await realContextSearch(f.env,f.owner,{query:'zzz'},{knowledge:false});
 assert.deepEqual(new Set(failSafe.items.filter(i=>i.section==='constraint').map(i=>i.id)),new Set([ban,should]),'without vectors every applicable constraint is kept');
 f.sql.close();
});

test('independent A1: stale generation and forged manifest IDs cannot rank new content',async()=>{
 const f=setup();
 const id=await create(f,'stale','Atlas','Old RAM 8GB');
 await processMemoryIndexJobs(f.env);
 await f.source('new','New operating system Debian');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'new',operations:[{op:'refine',targetId:id,expectedStateRevision:1,content:'New operating system Debian',reason:'new content',sourceIds:['new']}]});
 f.vec.index.query=async()=>({matches:[{id:`m:${id}:1:0`,score:.95,metadata:{scope:'owner',entry:id,gen:1}}],count:1});
 const stale=await realContextSearch(f.env,f.owner,{query:'8GB'},{knowledge:false});
 assert.equal(stale.items.some(i=>i.id===id),false);assert.ok(stale.degraded.includes('stale_vector_filtered'));
 await processMemoryIndexJobs(f.env);
 f.vec.index.query=async()=>({matches:[{id:'forged',score:.99,metadata:{scope:'owner',entry:id,gen:2}}],count:1});
 assert.equal((await realContextSearch(f.env,f.owner,{query:'8GB'},{knowledge:false})).items.some(i=>i.id===id),false);
 f.sql.close();
});
test('independent A2/A3: accepted uploads wait for visibility and resume without embedding or uploading again; GC waits for deletion',async()=>{
 const f=setup(),id=await create(f,'delay','Atlas','Synthetic 8GB');
 const get=f.vec.index.getByIds,upsert=f.vec.index.upsert,del=f.vec.index.deleteByIds;
 let uploads=0;
 f.vec.index.upsert=async v=>{uploads++;return upsert(v);};
 f.vec.index.getByIds=async()=>[];
 assert.equal((await processMemoryIndexJobs(f.env)).published,0);
 assert.equal(f.sql.prepare('SELECT state FROM memory_index_jobs').get()!.state,'retry');
 assert.equal(f.sql.prepare('SELECT uploaded,verified FROM memory_index_checkpoints').get()!.uploaded,1);
 const calls=f.embeddings();
 f.sql.prepare("UPDATE memory_index_jobs SET next_retry_at='2000-01-01'").run();
 f.vec.index.getByIds=get;
 assert.equal((await processMemoryIndexJobs(f.env)).published,1);
 assert.equal(f.embeddings(),calls);assert.equal(uploads,1);assert.equal(f.count('memory_index_checkpoints'),0);
 await forgetMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 f.vec.index.deleteByIds=async()=>({mutationId:'accepted'});
 assert.deepEqual(await collectMemoryVectorGarbage(f.env),{deleted:0});assert.equal(f.count('memory_vector_garbage'),1);
 f.sql.prepare("UPDATE memory_vector_garbage SET next_retry_at='2000-01-01'").run();
 f.vec.index.deleteByIds=del;
 assert.deepEqual(await collectMemoryVectorGarbage(f.env),{deleted:1});assert.equal(f.count('memory_vector_garbage'),0);
 f.sql.close();
});
test('independent A4/A5: current mandatory rules bypass ANN, budget and exclusion; expired and future rules do not',async()=>{
 const f=setup();
 const expired=await create(f,'expired','Old rule','Do not deploy in November',{type:'constraint',normativeForce:'must_not',time:{start:{kind:'known',at:'2000-11-01T00:00:00.000Z'},end:{kind:'known',at:'2000-12-01T00:00:00.000Z'},precision:'day'}});
 const future=await create(f,'future','Future rule','Future restriction',{type:'constraint',normativeForce:'must_not',time:{start:{kind:'known',at:'2099-01-01T00:00:00.000Z'},end:{kind:'unbounded'},precision:'day'}});
 const must=await create(f,'must','Approval','Every production release requires approval',{type:'constraint',normativeForce:'must'});
 const ordinary=await create(f,'ordinary','Debian','The project uses Debian');
 await processMemoryIndexJobs(f.env);
 f.vec.index.query=async()=>({matches:[{id:`m:${ordinary}:1:0`,score:.81,metadata:{scope:'owner',entry:ordinary,gen:1}}],count:1});
 const r=await realContextSearch(f.env,f.owner,{query:'release now',budgetTokens:300,exclude:[must+'@1']},{knowledge:false});
 assert.ok(r.items.some(i=>i.id===must&&i.section==='constraint'));assert.ok(!r.items.some(i=>i.id===expired||i.id===future));
 f.sql.close();
});
test('independent A6: a slow D1 path cannot overrun the overall deadline or return late context',async()=>{
 const f=setup(),db:any=f.env.DB,prepare=db.prepare;
 db.prepare=(sql:string)=>{const p=prepare(sql);if(sql.includes("e.core_policy='pinned'")){const all=p.all;p.all=async()=>{await new Promise(r=>setTimeout(r,700));return all.call(p);};}return p;};
 const start=Date.now(),r=await realContextSearch(f.env,f.owner,{query:'hello',deadlineMs:200},{knowledge:false});
 assert.ok(Date.now()-start<500);assert.deepEqual(r.degraded,['deadline_exceeded']);assert.equal(r.rendered,'');
 // Allow the simulated non-cancellable read to settle before closing SQLite.
 await new Promise(r=>setTimeout(r,600));f.sql.close();
});

test('interrupted upload keeps embeddings and pre-registered garbage; retry does not re-embed',async()=>{
 const f=setup(),id=await create(f,'interrupted','Atlas','Synthetic test content');
 const original=f.vec.index.upsert;
 let calls=0;
 f.vec.index.upsert=async rows=>{
  calls++;await original(rows);
  throw Error('simulated lost upload acknowledgement');
 };
 assert.equal((await processMemoryIndexJobs(f.env)).published,0);
 assert.equal(f.count('memory_vector_garbage'),1);
 const checkpoint=f.sql.prepare('SELECT embeddings,uploaded FROM memory_index_checkpoints').get()!;
 assert.equal(checkpoint.uploaded,0);
 assert.equal(JSON.parse(String(checkpoint.embeddings)).length,1);
 const embeddings=f.embeddings();
 f.vec.index.upsert=async rows=>{calls++;return original(rows);};
 f.sql.prepare("UPDATE memory_index_jobs SET next_retry_at='2000-01-01'").run();
 assert.equal((await processMemoryIndexJobs(f.env)).published,1);
 assert.equal(calls,2);assert.equal(f.embeddings(),embeddings);
 assert.equal(f.count('memory_vector_garbage'),0);
 assert.equal(f.count('memory_index_checkpoints'),0);
 f.sql.close();
});

test('migration 0036 preserves published manifest for retirement and schedules one verified replacement',async()=>{
 const f=setup(),id=await create(f,'migration','Synthetic','Migration data');
 await processMemoryIndexJobs(f.env);
 const {readFileSync}=await import('node:fs');
 // Recreate the exact pre-0036 schema while retaining a synthetic published job.
 f.sql.exec('DROP TABLE memory_index_checkpoints');
 f.sql.exec(readFileSync('migrations/0036_memory_index_checkpoints.sql','utf8'));
 const j=f.sql.prepare('SELECT generation,published_generation,published_hash,state,vector_ids FROM memory_index_jobs WHERE entry_id=?').get(id)!;
 assert.equal(j.generation,2);assert.equal(j.published_generation,1);assert.equal(j.published_hash,null);assert.equal(j.state,'pending');
 assert.deepEqual(JSON.parse(String(j.vector_ids)),[`m:${id}:1:0`]);
 await processMemoryIndexJobs(f.env);
 assert.equal(f.count('memory_index_checkpoints'),0);assert.equal(f.count('memory_vector_garbage'),1);
 assert.equal(await memoryIndexDueDelay(f.env),0);
 await collectMemoryVectorGarbage(f.env);
 assert.deepEqual([...f.vec.store.keys()],[`m:${id}:2:0`]);
 assert.equal(await memoryIndexDueDelay(f.env),null);
 f.sql.close();
});

test('fresh named facts merge with unrelated published ANN hits without sharing similarity gates',async()=>{
 const f=setup(),old=await create(f,'old','Unrelated','Other project operating system Debian');
 await processMemoryIndexJobs(f.env);
 const ram=await create(f,'fresh-ram','Quartz-1206 内存','Quartz-1206 使用 24GB 内存',{subjectId:'quartz-1206',attributeKey:'ram',cardinality:'single'});
 const os=await create(f,'fresh-os','Quartz-1206 操作系统','Quartz-1206 运行 Alpine Linux',{subjectId:'quartz-1206',attributeKey:'os',cardinality:'single'});
 const withdrawn=await create(f,'withdrawn','Quartz-1206 旧记录','Quartz-1206 使用 64GB');
 await withdrawMemoryEntry(f.env,f.owner,withdrawn,{expectedStateRevision:1,reason:'wrong'});
 const expired=await create(f,'expired','Quartz-1206 历史','Quartz-1206 使用 128GB',{time:{start:{kind:'known',at:'2000-01-01T00:00:00.000Z'},end:{kind:'known',at:'2001-01-01T00:00:00.000Z'},precision:'day'}});
 await f.source('foreign','Quartz-1206 使用 256GB','user-stated',f.other);
 await commitMemoryMutation(f.env,f.other,{mutationId:'foreign',operations:[{op:'create',type:'fact',title:'Quartz-1206 内存',content:'Quartz-1206 使用 256GB',cardinality:'none',sourceIds:['foreign']}]});
 f.vec.index.query=async()=>({matches:[{id:`m:${old}:1:0`,score:.93,metadata:{scope:'owner',entry:old,gen:1}}],count:1});
 const before=f.embeddings(),r=await realContextSearch(f.env,f.owner,{query:'请查询 Quartz-1206 项目的内存大小、操作系统和生产许可是什么？'},{knowledge:false});
 assert.equal(f.embeddings()-before,1);
 assert.ok(r.degraded.includes('memory_pending_literal'));
 assert.ok(r.items.some(x=>x.id===ram&&x.score===undefined));assert.ok(r.items.some(x=>x.id===os&&x.score===undefined));
 assert.ok(!r.items.some(x=>x.id===withdrawn||x.id===expired||x.content.includes('256GB')));
 assert.ok(r.items.findIndex(x=>x.id===ram)<r.items.findIndex(x=>x.id===old));
 f.sql.close();
});
test('revocation during vector query is checked in final hydration batch',async()=>{
 const f=setup();await create(f,'fact','Quartz','Quartz has 24GB');
 const grant={...f.owner,grantId:'recall-grant'};
 f.sql.prepare("INSERT INTO memory_grants(scope_id,grant_id,actor_id,capabilities,created_at,last_seen_at) VALUES('owner',?,'test','[]','t','t')").run(grant.grantId);
 f.vec.index.query=async()=>{
  f.sql.prepare("UPDATE memory_grants SET revoked_at='now' WHERE scope_id='owner' AND grant_id=?").run(grant.grantId);
  return {matches:[],count:0};
 };
 await assert.rejects(realContextSearch(f.env,grant,{query:'Quartz'},{knowledge:false}),e=>e instanceof Error&&e.message==='MEMORY_ACCESS_REVOKED');
 f.sql.close();
});
test('knowledge pointers: at most three, own budget, short IDs, current revision only, per-context exclusion',async()=>{
 const f=setup();
 const ram=await create(f,'ram','Atlas 内存','Atlas 主机内存为 16GB',{subjectId:'atlas'});
 while((await processMemoryIndexJobs(f.env)).processed);
 f.sql.prepare("INSERT INTO folders(id,parent_id,name,description,created_at,updated_at) VALUES('aaaaaaaa-0000-4000-8000-000000000001',NULL,'Projects','','t','t')").run();
 f.sql.prepare("INSERT INTO folders(id,parent_id,name,description,created_at,updated_at) VALUES('aaaaaaaa-0000-4000-8000-000000000002','aaaaaaaa-0000-4000-8000-000000000001','Atlas','','t','t')").run();
 const doc=(n:number,revision=1,folder:string|null='aaaaaaaa-0000-4000-8000-000000000002')=>{
  const id=`${n}${n}${n}${n}${n}${n}${n}${n}-1111-4111-8111-111111111111`;
  f.sql.prepare("INSERT INTO records(id,folder_id,name,kind,status,description,created_at,updated_at,metadata_revision) VALUES(?,?,?,'document','active','','t','t',1)").run(id,folder,`运维手册${n}.md`);
  f.sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,'x',?,'h')").run(id,revision);
  return id;
 };
 const ids=[1,2,3,4,5].map(n=>doc(n));
 const stale=doc(6,2);
 await f.knowledge.index.upsert([...ids,stale].map((id,i)=>({id:'k'+i,values:fakeEmbedding('Atlas 主机内存多少'),metadata:{record_id:id,revision:1}})));
 const budget=300;
 const result=await contextSearch(f.env,f.owner,{query:'Atlas 主机内存多少',budgetTokens:budget},{knowledge:true});
 assert.equal(result.knowledge.length,3,'at most three pointers');
 assert.ok(!result.knowledge.some(k=>k.id===stale),'a document whose vectors predate its revision is not offered');
 assert.ok(result.degraded.includes('stale_knowledge_vector_filtered'));
 assert.match(result.rendered,/## Knowledge pointers \(not content/);
 const lines=result.rendered.split('\n').filter(l=>l.includes('运维手册'));
 assert.equal(lines.length,3);
 for(const line of lines)assert.match(line,/^- \/Projects\/Atlas\/运维手册\d\.md \(\d{8}@1\)$/,line);
 assert.doesNotMatch(result.rendered,/1111-4111/,'model-facing text uses short IDs');
 assert.ok(result.items.some(i=>i.id===ram),'knowledge never displaces memory');
 assert.ok(result.budget.knowledgeUsedTokens>0&&result.budget.knowledgeUsedTokens<=256);
 assert.ok(result.budget.usedTokens<=budget,'knowledge is not charged to the Memory budget');
 const later=await contextSearch(f.env,f.owner,{query:'Atlas 主机内存多少',knowledgeExclude:result.knowledge.map(k=>`${k.id}@${k.revision}`)},{knowledge:true});
 assert.equal(later.knowledge.length,2,'pointers already in context are skipped; remaining candidates surface');
 assert.ok(!later.knowledge.some(k=>result.knowledge.some(x=>x.id===k.id)));
 f.sql.prepare("UPDATE record_contents SET revision=2 WHERE record_id=?").run(result.knowledge[0]!.id);
 await f.knowledge.index.upsert([{id:'k-new',values:fakeEmbedding('Atlas 主机内存多少'),metadata:{record_id:result.knowledge[0]!.id,revision:2}}]);
 const updated=await contextSearch(f.env,f.owner,{query:'Atlas 主机内存多少',knowledgeExclude:result.knowledge.map(k=>`${k.id}@${k.revision}`)},{knowledge:true});
 assert.ok(updated.knowledge.some(k=>k.id===result.knowledge[0]!.id&&k.revision===2),'a new revision can be rediscovered');
 const tight=await contextSearch(f.env,f.owner,{query:'Atlas 主机内存多少',knowledgeBudgetTokens:40},{knowledge:true});
 assert.ok(tight.knowledge.length<3&&tight.budget.knowledgeUsedTokens<=40,'budget counts rendered lines, header included');
 const none=await contextSearch(f.env,f.owner,{query:'Atlas 主机内存多少',knowledgeBudgetTokens:0},{knowledge:true});
 assert.equal(none.knowledge.length,0);assert.doesNotMatch(none.rendered,/Knowledge pointers/);
 f.sql.close();
});
test('knowledge pointer paths shorten from the left and never cut the ID',async()=>{
 const {renderKnowledge}=await import('../src/memory/recall.js');
 const deep='/'+Array.from({length:30},(_,i)=>'很长的目录名称'+i).join('/')+'/最终文档.md';
 const out=renderKnowledge([{id:'ac96d8c5-b1d5-4e79-9aec-cdccccc27de7',name:'x',path:deep,revision:4,score:1}],120,new Map([['ac96d8c5-b1d5-4e79-9aec-cdccccc27de7','ac96d8c5']]));
 assert.equal(out.lines.length,1);
 assert.match(out.lines[0]!,/^- …\/.*\/最终文档\.md \(ac96d8c5@4\)$/);
 assert.ok(out.tokens<=120);
});


test('ANN hydration is hit-driven and garbage lookup retains indexed owner protection',async()=>{
 const f=setup(),id=await create(f,'plan','Atlas','Atlas plan');
 await processMemoryIndexJobs(f.env);
 const published=`m:${id}:1:0`,orphan=`m:${id}:0:0`;
 // Published vectors must survive even if an inconsistent garbage row exists.
 for(const vector of [published,orphan])f.sql.prepare('INSERT INTO memory_vector_garbage(vector_id,scope_id,created_at) VALUES(?,?,?)').run(vector,'owner','2000-01-01');
 const plans=new Map<string,string[]>();
 const db=f.env.DB,prepare=db.prepare.bind(db);
 db.prepare=(query:string)=>{
  const statement=prepare(query),bind=statement.bind.bind(statement);
  statement.bind=(...args:any[])=>{
   const kind=query.includes('h.value AS hit')?'hydrate':query.includes('SELECT MIN(due)')?'due':query.includes('SELECT g.vector_id FROM memory_vector_garbage')?'garbage':null;
   if(kind)plans.set(kind,f.sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(r=>String(r.detail)));
   return bind(...args);
  };
  return statement;
 };
 const recalled=await contextSearch(f.env,f.owner,{query:'Atlas plan'},{knowledge:false});
 assert.ok(recalled.items.some(i=>i.id===id));
 assert.equal(await memoryIndexDueDelay(f.env),0);
 assert.deepEqual(await collectMemoryVectorGarbage(f.env),{deleted:1});
 assert.equal(f.count('memory_vector_garbage'),1);
 assert.equal(await memoryIndexDueDelay(f.env),null);
 assert.ok(f.vec.store.has(published));
 const hydration=plans.get('hydrate')!;
 assert.match(hydration[0]!,/SCAN h VIRTUAL TABLE/);
 for(const alias of ['e','j','r','a'])assert.ok(hydration.some(line=>line.startsWith('SEARCH '+alias+' USING INDEX')&&line.includes('scope_id=?')&&line.includes(alias==='e'?'id=?':'entry_id=?')),alias+' must use a point lookup');
 const due=plans.get('due')!;
 assert.ok(due.some(line=>line.includes('memory_vector_garbage_due')));
 assert.ok(due.some(line=>line.includes('memory_index_jobs_lease_due')));
 for(const kind of ['due','garbage'])assert.ok(plans.get(kind)!.some(line=>line.startsWith('SEARCH j USING INDEX')&&line.includes('scope_id=? AND entry_id=?')));
 f.sql.close();
});
