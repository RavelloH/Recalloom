import test from 'node:test';
import assert from 'node:assert/strict';
import {appendInteractions,requestCandidates,commitCandidates} from '../src/memory/curation.js';
import {commitMemoryMutation,readMemoryEntry} from '../src/memory/store.js';
import {createScene,editSceneCheckpoint,manageSceneMembers} from '../src/memory/scenes.js';
import {processMemoryIndexJobs,memoryIndexDueDelay} from '../src/memory/indexing.js';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';

type F=ReturnType<typeof memoryFixture>;
let seq=0;
async function batch(f:F,text:string,at='2026-12-05T02:00:00.000Z'){
 seq++;
 await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[{hostId:'h'+seq,seq,role:'user',text,at,timeZone:'UTC'}]});
 return requestCandidates(f.env,f.owner,{sessionId:'s'});
}
const commit=(f:F,set:{candidateSetId:string|null},ops:unknown[])=>commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId!,reply:JSON.stringify({ops})});

for(const from of ['2026-12-01','2026-11-20'])test('supersede starting on '+from+' (not after the known start) is deferred, not a batch failure',async()=>{
 const f=memoryFixture();
 await f.source('old','Atlas 内存 8GB');
 const id=(await f.create('c','old','Atlas 内存 8GB',{time:{start:{kind:'known',at:'2026-12-01T00:00:00.000Z'},end:{kind:'unbounded'},precision:'day'}})).items[0]!.id;
 const set=await batch(f,'Atlas 内存现在是 16GB');
 const result=await commit(f,set,[{op:'supersede',target:'c1',content:'Atlas 内存 16GB',reason:'升级',sourceIds:['m1'],time:{from}}]);
 assert.equal((result as {deferred:number}).deferred,1);
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).content,'Atlas 内存 8GB');
 assert.equal(f.count('memory_sources','session_id IS NOT NULL AND processed_at IS NULL'),0);
 f.sql.close();
});
test('direct supersede/invalidate that would invert the old interval reports INVALID_ARGUMENT',async()=>{
 const f=memoryFixture();
 await f.source('old','Atlas RAM is 8GB');await f.source('new','Atlas RAM is 16GB');
 const start={kind:'known',at:'2026-12-01T00:00:00.000Z'};
 const id=(await f.create('c','old',undefined,{time:{start,end:{kind:'unbounded'},precision:'day'}})).items[0]!.id;
 const base={targetId:id,expectedStateRevision:1,sourceIds:['new'],reason:'x'};
 await assert.rejects(commitMemoryMutation(f.env,f.owner,{mutationId:'s',operations:[{...base,op:'supersede',content:'Atlas RAM is 16GB',time:{start,end:{kind:'unbounded'},precision:'day'}}]}),err('INVALID_ARGUMENT'));
 await assert.rejects(commitMemoryMutation(f.env,f.owner,{mutationId:'i',operations:[{...base,op:'invalidate',validUntil:start.at}]}),err('INVALID_ARGUMENT'));
 f.sql.close();
});
test('checkpoint edit without constraintRefs drops carried rules that are no longer active',async()=>{
 const f=memoryFixture();
 await f.source('r','部署前必须评审');
 const rule=(await f.create('c','r','部署前必须评审',{type:'constraint',title:'评审',cardinality:'none',normativeForce:'must'})).items[0]!.id;
 const s=await createScene(f.env,f.owner,{requestId:'audit-scene',kind:'persistent',name:'Atlas'});
 await manageSceneMembers(f.env,f.owner,s.id,{expectedStateRevision:1,mode:'add',entryIds:[rule]});
 await editSceneCheckpoint(f.env,f.owner,s.id,{expectedStateRevision:2,expectedCheckpointRevision:null,constraintRefs:[rule]});
 await f.source('u','评审规则取消');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'i',operations:[{op:'invalidate',targetId:rule,expectedStateRevision:1,sourceIds:['u'],reason:'取消'}]});
 const edit={expectedStateRevision:3,expectedCheckpointRevision:1,reported:[{text:'progress',sourceIds:[]}]};
 await assert.rejects(editSceneCheckpoint(f.env,f.owner,s.id,{...edit,constraintRefs:[rule]}),err('STALE_REVISION'));
 const saved=await editSceneCheckpoint(f.env,f.owner,s.id,edit);
 assert.deepEqual(saved.checkpoint!.constraintRefs,[]);
 f.sql.close();
});
test('identity pre-check distinguishes qualifierKey',async()=>{
 const f=memoryFixture();
 await f.source('old','Atlas staging 内存 8GB');
 await f.create('c','old','Atlas staging 内存 8GB',{qualifierKey:'staging'});
 // No candidate is offered, so only the pre-check decides.
 const set=await batch(f,'zzzz qqqq');
 const create={op:'create',type:'fact',title:'内存',content:'生产内存 32GB',subject:'atlas',attribute:'ram',cardinality:'single',sourceIds:['m1']};
 const result=await commit(f,set,[{...create,qualifier:'prod'}]);
 assert.equal((result as {applied:number}).applied,1);
 f.sql.close();
});
test('re-deferred evidence keeps one deferred row and reaches the offer limit',async()=>{
 const f=memoryFixture();
 await commit(f,await batch(f,'也许换系统'),[{op:'defer',sourceIds:['m1'],reason:'undecided'}]);
 for(let i=0;i<3;i++){
  const set=await batch(f,'闲聊 '+i);
  assert.equal(set.reoffered,1);
  await commit(f,set,[{op:'defer',sourceIds:['m1'],reason:'still undecided'}]);
 }
 assert.equal(f.count('memory_deferred'),1);
 assert.equal(f.count('memory_deferred',"state='dropped'"),1);
 assert.equal((await batch(f,'继续闲聊')).reoffered,0);
 f.sql.close();
});
test('failed memory index jobs are retried after a cooldown',async()=>{
 const f=memoryFixture(),env=f.env as any;
 let down=true;const store=new Map<string,any>();
 env.AI={run:async(_:string,{input}:{input:string[]})=>{if(down)throw Error('ai down');return {data:input.map(()=>({embedding:Array(512).fill(0.1)}))};}};
 env.MEMORY_VECTORIZE={upsert:async(v:any[])=>{for(const x of v)store.set(x.id,x);},getByIds:async(ids:string[])=>ids.flatMap(id=>store.get(id)??[]),deleteByIds:async()=>{},query:async()=>({matches:[]})};
 await f.source('a','Atlas RAM is 8GB');await f.create('c','a');
 f.sql.exec('UPDATE memory_index_jobs SET attempts=7');
 await processMemoryIndexJobs(f.env);
 assert.equal(f.sql.prepare('SELECT state FROM memory_index_jobs').get()!.state,'failed');
 assert.equal((await processMemoryIndexJobs(f.env)).processed,0,'cooling down');
 assert.ok((await memoryIndexDueDelay(f.env))!>60,"not immediately due");
 f.sql.exec("UPDATE memory_index_jobs SET next_retry_at='2000-01-01'");
 assert.equal(await memoryIndexDueDelay(f.env),0);
 down=false;
 assert.equal((await processMemoryIndexJobs(f.env)).published,1);
 f.sql.close();
});
