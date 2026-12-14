import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {memoryFixture} from './memory-fixture.js';
import {createScene,editScene,manageSceneMembers,namedSceneCandidates,sceneLookupTerms,sceneTermMatches} from '../src/memory/scenes.js';
import {contextSearch,estimateTokens} from '../src/memory/recall.js';
import {appendInteractions,requestCandidates,commitCandidates} from '../src/memory/curation.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';

const scene=(name:string,aliases:string[]=[])=>({requestId:'req-'+name.replace(/[^a-zA-Z0-9]/g,'')+'-001',kind:'persistent',name,aliases});
test('indexed scene name and aliases match outside recent pool; scope and archive fence survive snapshot',async()=>{
 const f=memoryFixture(),target=memoryFixture();
 try{
  const s=await createScene(f.env,f.owner,scene('Lumen 记忆',['MemoryBox','记忆工程']));
  for(let i=0;i<60;i++)await createScene(f.env,f.owner,scene('Project'+i));
  await createScene(f.env,f.other,scene('Other',['MemoryBox']));
  assert.equal((await contextSearch(f.env,f.owner,{query:'请看看MemoryBox的进度'},{knowledge:false})).scenes[0]?.id,s.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'Lumen 记忆评审完成了吗'},{knowledge:false})).scenes[0]?.id,s.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'记忆工程的下一步'},{knowledge:false})).scenes[0]?.id,s.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'notMemoryBox'},{knowledge:false})).scenes.length,0);
  const queryPlan=f.sql.prepare('EXPLAIN QUERY PLAN SELECT t.scene_id FROM json_each(?) j CROSS JOIN memory_scene_terms t ON t.scope_id=? AND t.term=j.value GROUP BY t.scene_id LIMIT 32').all(JSON.stringify(['memorybox']),'owner').map(x=>x.detail).join(' ');
  assert.match(queryPlan,/SEARCH t USING.*scope_id=.*term=/);
  await importMemorySnapshot(target.env,target.owner,await exportMemorySnapshot(f.env,f.owner),false);
  assert.equal((await namedSceneCandidates(target.env,'owner','MemoryBox')).at(0)?.id,s.id);
  const archived=await editScene(f.env,f.owner,s.id,{expectedStateRevision:1,status:'archived'});
  assert.equal((await namedSceneCandidates(f.env,'owner','MemoryBox')).length,0);
  await editScene(f.env,f.owner,s.id,{expectedStateRevision:archived.stateRevision,restore:true,aliases:['NewBox']});
  assert.equal((await namedSceneCandidates(f.env,'owner','MemoryBox')).length,0);
  assert.equal((await namedSceneCandidates(f.env,'owner','NewBox')).at(0)?.id,s.id);
  assert.ok(sceneLookupTerms('中'.repeat(4000)).length<=256);
  assert.equal(sceneTermMatches('MemoryBoxExtra','MemoryBox'),false);
 }finally{f.sql.close();target.sql.close();}
});
test('current explicit alias overrides session and ambiguous alias only offers choices',async()=>{
 const f=memoryFixture();
 try{
  const a=await createScene(f.env,f.owner,scene('Alpha',['shared']));
  const b=await createScene(f.env,f.owner,scene('Beta',['shared','BetaBox']));
  await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[{hostId:'h',seq:1,role:'user',text:'Alpha is an ongoing project',at:'2026-12-13T00:00:00.000Z',timeZone:'UTC'}]});
  f.sql.prepare("UPDATE memory_sessions SET current_scene_id=? WHERE scope_id='owner'").run(a.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'很好，继续推进',sessionId:'s'},{knowledge:false})).scenes[0]?.id,a.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'BetaBox进展',sessionId:'s'},{knowledge:false})).scenes[0]?.id,b.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'继续',previousMessage:'BetaBox的计划',sessionId:'s'},{knowledge:false})).scenes[0]?.id,b.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'Unrelated question',sessionId:'s'},{knowledge:false})).scenes.length,0);
  const ambiguous=await contextSearch(f.env,f.owner,{query:'shared进展',sessionId:'s'},{knowledge:false});
  assert.equal(ambiguous.scenes.length,0);assert.deepEqual(new Set(ambiguous.sceneChoices.map(x=>x.id)),new Set([a.id,b.id]));
  const explicit=await contextSearch(f.env,f.owner,{query:'BetaBox',sceneIds:[a.id]},{knowledge:false});
  assert.equal(explicit.scenes[0]?.id,a.id);
 }finally{f.sql.close();}
});
test('two verified hydrated ANN members suggest a scene without injecting checkpoint or another embedding',async()=>{
 const f=memoryFixture();
 try{
  const s=await createScene(f.env,f.owner,scene('Quartz'));
  const ids:string[]=[];
  for(let i=0;i<2;i++){
   await f.source('s'+i,'A durable caching fact '+i);
   const id=(await f.create('m'+i,'s'+i,'A durable caching fact '+i,{cardinality:'none',title:'Cache detail '+i})).items[0]!.id;ids.push(id);
   f.sql.prepare("UPDATE memory_index_jobs SET state='done',published_generation=1,vector_ids=? WHERE entry_id=?").run(JSON.stringify(['m:'+id+':1:0']),id);
  }
  await manageSceneMembers(f.env,f.owner,s.id,{expectedStateRevision:1,mode:'add',entryIds:ids});
  let embeddings=0,queries=0;
  const env=f.env as any;
  env.AI={run:async()=>{embeddings++;return {data:[{embedding:Array(512).fill(0.1)}]};}};
  env.MEMORY_VECTORIZE={query:async()=>{queries++;return {matches:ids.map(id=>({id:'m:'+id+':1:0',score:0.84,metadata:{scope:'owner',entry:id,gen:1}}))};}};
  const result=await contextSearch(f.env,f.owner,{query:'How does the cache work?'},{knowledge:false});
  assert.equal(embeddings,1);assert.equal(queries,1);
  assert.equal(result.scenes.length,0);assert.equal(result.sceneChoices[0]?.id,s.id);
  assert.ok(!result.rendered.includes('## Scene: Quartz'));
  f.sql.prepare("UPDATE memory_entries SET freshness='unverified' WHERE id=?").run(ids[0]!);
  assert.equal((await contextSearch(f.env,f.owner,{query:'How does the cache work?'},{knowledge:false})).sceneChoices.length,0);
 }finally{f.sql.close();}
});
test('Curator sees aliases and can reuse a named existing scene without duplicate creation',async()=>{
 const f=memoryFixture();
 try{
  const s=await createScene(f.env,f.owner,scene('Quartz',['QBox']));
  await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[{hostId:'h',seq:1,role:'user',text:'QBox is my ongoing project; improve caching',at:'2026-12-13T00:00:00.000Z',timeZone:'UTC'}]});
  const set=await requestCandidates(f.env,f.owner,{sessionId:'s'});
  assert.match(String(set.prompt?.[1]?.content),/"aliases":\["QBox"\]/);
  await commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId!,reply:JSON.stringify({ops:[],scenes:[{scene:'new',name:'QBox',kind:'persistent',sourceIds:['m1'],memories:[]}],checkpoints:[{scene:'QBox',next:[{text:'Improve caching',by:'user',sourceIds:['m1']}]}]})});
  assert.equal(f.count('memory_scenes'),1);assert.equal(f.count('memory_checkpoints',"scene_id='"+s.id+"'"),1);
 }finally{f.sql.close();}
});
test('0039 to 0040 backfills indexed live names without touching existing scene revision',async()=>{
 const f=memoryFixture('0039_memory_scene_lifecycle.sql');
 try{
  f.sql.exec("INSERT INTO memory_scenes(scope_id,id,kind,name,created_at,updated_at) VALUES('owner','one','persistent','Old Scene','t','t'); INSERT INTO memory_scenes(scope_id,id,kind,name,status,created_at,updated_at) VALUES('owner','two','persistent','Archived Scene','archived','t','t')");
  f.sql.exec(readFileSync('migrations/0040_memory_scene_aliases.sql','utf8'));
  assert.equal(f.count('memory_scene_terms'),1);
  f.sql.exec(readFileSync('migrations/0041_memory_scene_history.sql','utf8'));
  assert.equal((await namedSceneCandidates(f.env,'owner','Old Scene')).at(0)?.stateRevision,1);
  assert.equal((await namedSceneCandidates(f.env,'owner','Archived Scene')).length,0);
  assert.deepEqual(f.sql.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{f.sql.close();}
});

test('ordinary recall stays at two D1 round trips when ANN entries have no scene memberships',async()=>{
 const f=memoryFixture();
 try{
  const ids:string[]=[];
  for(let i=0;i<2;i++){
   await f.source('perf-'+i,'A relevant cache detail '+i);
   const id=(await f.create('perf-mut-'+i,'perf-'+i,'A relevant cache detail '+i,{title:'Cache detail '+i,cardinality:'none'})).items[0]!.id;ids.push(id);
   f.sql.prepare("UPDATE memory_index_jobs SET state='done',published_generation=1,vector_ids=? WHERE entry_id=?").run(JSON.stringify(['m:'+id+':1:0']),id);
  }
  const env=f.env as any,db=env.DB;
  let trips=0,statements=0,embeddings=0;
  env.DB={prepare(sql:string){
   const s=db.prepare(sql);
   for(const key of ['all','first','run']){const fn=s[key].bind(s);s[key]=async()=>{if(!s.inBatch){trips++;statements++;}return fn();};}
   return s;
  },async batch(stmts:any[]){trips++;statements+=stmts.length;for(const s of stmts)s.inBatch=true;return db.batch(stmts);}};
  env.AI={run:async()=>{embeddings++;return {data:[{embedding:Array(512).fill(0.1)}]};}};
  env.MEMORY_VECTORIZE={query:async()=>({matches:ids.map(id=>({id:'m:'+id+':1:0',score:0.84,metadata:{scope:'owner',entry:id,gen:1}}))})};
  const result=await contextSearch(f.env,f.owner,{query:'How does the cache work?'},{knowledge:false});
  assert.equal(result.items.length,2);
  assert.deepEqual(result.scenes,[]);assert.deepEqual(result.sceneChoices,[]);
  assert.equal(embeddings,1);assert.equal(trips,2);assert.equal(statements,9);
 }finally{f.sql.close();}
});

test('large checkpoints across three scenes stay within the optional injection budget',async()=>{
 const f=memoryFixture();
 try{
  const ids:string[]=[];
  const text='已完成合成测试细节'.repeat(100);
  const large=Array.from({length:8},()=>({text,sourceIds:[]}));
  const put=f.sql.prepare("INSERT INTO memory_checkpoints(scope_id,scene_id,approval_json,verified_json,reported_json,next_json,state_revision,updated_at) VALUES('owner',?,?,?,?,?,1,'t')");
  for(const name of ['Alpha','Beta','Gamma']){
   const s=await createScene(f.env,f.owner,scene(name));ids.push(s.id);
   put.run(s.id,JSON.stringify({text,sourceIds:[]}),JSON.stringify(large),JSON.stringify(large),JSON.stringify(large.map(v=>({...v,status:'confirmed'}))));
  }
  const r=await contextSearch(f.env,f.owner,{query:'Review these projects',sceneIds:ids,budgetTokens:300},{knowledge:false});
  assert.equal(r.scenes.length,3);
  assert.ok(r.budget.usedTokens<=300);
  assert.ok(r.degraded.includes('scene_context_budget_limited'));
  assert.ok(!r.degraded.includes('required_constraints_over_budget'));
  assert.doesNotMatch(r.rendered,/已完成合成测试细节/);
  for(const id of ids)assert.ok(r.rendered.includes(id),'each selected scene retains an ID when its share permits');
  assert.ok(r.scenes.every(s=>s.checkpoint?.verified.length===8),'structured scene details remain intact');
  assert.ok(estimateTokens(r.rendered)<300,'large optional checkpoint text cannot dominate the prompt');
 }finally{f.sql.close();}
});

test('mandatory rule reserves space before optional checkpoint content and other memories',async()=>{
 const f=memoryFixture();
 try{
  const s=await createScene(f.env,f.owner,scene('Alpha'));
  const text='禁止执行合成危险操作'.repeat(40);
  await f.source('budget-must',text);
  const rule=(await f.create('budget-must-mut','budget-must',text,{type:'constraint',title:'Required rule',normativeForce:'must_not',cardinality:'none'})).items[0]!.id;
  await f.source('budget-other','Alpha optional context');
  const other=(await f.create('budget-other-mut','budget-other','Alpha optional context',{title:'Alpha optional context',cardinality:'none'})).items[0]!.id;
  f.sql.prepare("INSERT INTO memory_checkpoints(scope_id,scene_id,reported_json,state_revision,updated_at) VALUES('owner',?,?,1,'t')").run(s.id,JSON.stringify([{text:'Optional checkpoint progress',sourceIds:[]}]));
  const r=await contextSearch(f.env,f.owner,{query:'Alpha',budgetTokens:300,exclude:[rule+'@1']},{knowledge:false});
  assert.ok(r.items.some(i=>i.id===rule),'hard rule retained despite exclusion and budget');
  assert.ok(!r.items.some(i=>i.id===other),'optional item cannot consume a required rule allocation');
  assert.doesNotMatch(r.rendered,/Optional checkpoint progress/);
  assert.ok(r.degraded.includes('required_constraints_over_budget'));
  assert.ok(r.degraded.includes('scene_context_budget_limited'));
 }finally{f.sql.close();}
});
