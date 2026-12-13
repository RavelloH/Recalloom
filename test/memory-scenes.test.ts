import test from 'node:test';
import assert from 'node:assert/strict';
import {appendInteractions,requestCandidates,commitCandidates} from '../src/memory/curation.js';
import {curatorScenePlan,type CuratorScene,type CuratorSource} from '../src/memory/curator.js';
import {listScenes,readScene,forgetScene,updateScene} from '../src/memory/scenes.js';
import {contextSearch} from '../src/memory/recall.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';

const AT='2026-12-05T02:00:00.000Z';
let seq=0;
const msg=(role:'user'|'assistant'|'observed',text:string)=>({hostId:String(++seq),seq,role,text,at:AT,timeZone:'Asia/Shanghai'});
const reply=(x:Record<string,unknown>)=>JSON.stringify({ops:[],...x});
async function batch(f:ReturnType<typeof memoryFixture>,session:string,messages:ReturnType<typeof msg>[]){
 await appendInteractions(f.env,f.owner,{sessionId:session,messages});
 return requestCandidates(f.env,f.owner,{sessionId:session});
}

test('scene plan: explicit refs only, user words for new scenes and approvals, assistant next steps stay proposals',()=>{
 const sources:CuratorSource[]=[{id:'m1',role:'user',text:'',at:AT,timeZone:'UTC'},{id:'m2',role:'assistant',text:'',at:AT,timeZone:'UTC'},{id:'m3',role:'observed',text:'',at:AT,timeZone:'UTC'}];
 const scenes:CuratorScene[]=[{handle:'s1',id:'11111111-1111-4111-8111-111111111111',name:'Atlas 运维',kind:'persistent',goalStatus:null,checkpointRevision:4,checkpoint:null}];
 const candidates=[{handle:'c1',id:'22222222-2222-4222-8222-222222222222',stateRevision:1,type:'fact',title:'',content:'',subjectId:null,attributeKey:null,cardinality:'none',normativeForce:'none',
  validity:{start:{kind:'unknown' as const},end:{kind:'unknown' as const},precision:'unknown' as const}}];
 const plan=curatorScenePlan([
  {scene:'s1',memories:['#0','c1','#5']},
  {scene:'new',name:'Lumen 记忆',kind:'goal',memories:['#1'],sourceIds:['m1']},
  {scene:'new',name:'助手想的项目',memories:[],sourceIds:['m2']},
  {scene:'atlas 运维',memories:['c1']},
  {scene:'s9',memories:['c1']}
 ],[
  {scene:'s1',approval:{text:'助手说已批准',sourceIds:['m2']},verified:[{text:'测试通过',sourceIds:['m3']},{text:'助手说部署了',sourceIds:['m2']}],
   next:[{text:'写迁移',by:'assistant',sourceIds:['m2']},{text:'先做设计',by:'user',sourceIds:['m1']}],constraints:['c1']},
  {scene:'new:Lumen 记忆',approval:{text:'可以开始研究',sourceIds:['m1']}}
 ],scenes,candidates,sources,new Map([[0,0],[1,1]]));
 assert.deepEqual(plan.creates,[{name:'Lumen 记忆',kind:'goal'}]);
 assert.deepEqual(plan.attach.map(x=>[x.scene,x.memories]),[
  [{existing:scenes[0]!.id},[{op:0},{entry:candidates[0]!.id}]],[{create:'Lumen 记忆',kind:'goal'},[{op:1}]],[{existing:scenes[0]!.id},[{entry:candidates[0]!.id}]]]);
 assert.deepEqual(plan.deferred.map(d=>d.reason),["new scene needs the user's words",'unknown scene handle',"approval needs the user's words"]);
 const [atlas,lumen]=plan.checkpoints;
 assert.equal(atlas!.expectedRevision,4);assert.equal(atlas!.approval,undefined);
 assert.deepEqual(atlas!.verified,[{text:'测试通过',sourceIds:['m3']}]);
 assert.deepEqual(atlas!.next!.map(n=>n.status),['proposed','confirmed']);
 assert.deepEqual(lumen!.scene,{create:'Lumen 记忆',kind:'goal'});assert.equal(lumen!.expectedRevision,null);
});
test('goal lifecycle: created from the user, checkpoint updated across batches, recalled for the session, no blind resume',async()=>{
 const f=memoryFixture();seq=0;
 const first=await batch(f,'chat-1',[msg('user','新目标：做 Lumen 记忆功能。先研究召回，不要写代码。'),msg('assistant','好的，我先整理召回方案。')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:first.candidateSetId!,reply:reply({
  ops:[{op:'create',type:'constraint',title:'Lumen 研究阶段',content:'Lumen 记忆功能目前只研究召回，不写代码',normativeForce:'must_not',sourceIds:['m1']}],
  scenes:[{scene:'new',name:'Lumen 记忆',kind:'goal',memories:['#0'],sourceIds:['m1']}],
  checkpoints:[{scene:'new:Lumen 记忆',approval:{text:'可以研究召回',sourceIds:['m1']},next:[{text:'整理召回方案',by:'assistant',sourceIds:['m2']}],constraints:['#0']}]})});
 const [goal]=(await listScenes(f.env,f.owner,{})).items;
 assert.equal(goal!.name,'Lumen 记忆');assert.equal(goal!.goalStatus,'active');assert.equal(goal!.memories,1);
 assert.equal(goal!.checkpoint!.stateRevision,1);assert.deepEqual(goal!.checkpoint!.next.map(n=>n.status),['proposed']);
 const second=await batch(f,'chat-1',[msg('user','Lumen 召回方案已经评审通过了，下一步做原型。')]);
 assert.equal(second.scenes,1);assert.match(String(second.prompt![1]!.content),/"handle":"s1","name":"Lumen 记忆"/);
 await commitCandidates(f.env,f.owner,{candidateSetId:second.candidateSetId!,reply:reply({checkpoints:[{scene:'s1',verified:[{text:'召回方案评审通过',sourceIds:['m1']}],
  next:[{text:'做原型',by:'user',sourceIds:['m1']}]}]})});
 const scene=await readScene(f.env,f.owner,goal!.id);
 assert.equal(scene.checkpoint!.stateRevision,2);assert.deepEqual(scene.checkpoint!.next.map(n=>[n.text,n.status]),[['做原型','confirmed']]);
 assert.equal(scene.checkpoint!.approval!.text,'可以研究召回','unchanged fields are kept');
 const resumed=await contextSearch(f.env,f.owner,{query:'继续',sessionId:'chat-1'},{knowledge:false});
 assert.equal(resumed.scenes.length,1);
 assert.match(resumed.rendered,/Scene: Lumen 记忆 \(goal: active\)/);
 assert.match(resumed.rendered,/Prior approval \(not proof of execution or current authorization/);assert.match(resumed.rendered,/Next step \(user-confirmed\): 做原型/);
 assert.ok(resumed.items.some(i=>i.section==='scene'&&i.normativeForce==='must_not'),'checkpoint constraints are injected with the scene');
 // A different session saying only "继续" gets choices, not a guessed project.
 const fresh=await contextSearch(f.env,f.owner,{query:'继续',sessionId:'chat-2'},{knowledge:false});
 assert.equal(fresh.scenes.length,0);assert.deepEqual(fresh.sceneChoices.map(s=>s.name),['Lumen 记忆']);
 assert.match(fresh.rendered,/ask the user to confirm rather than choosing one yourself/);
 f.sql.close();
});
test('concurrent checkpoint updates from two sessions: the stale one is refused',async()=>{
 const f=memoryFixture();seq=0;
 const seed=await batch(f,'a',[msg('user','新项目：Atlas 运维')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:seed.candidateSetId!,reply:reply({scenes:[{scene:'new',name:'Atlas 运维',memories:[],sourceIds:['m1']}],
  checkpoints:[{scene:'new:Atlas 运维',next:[{text:'检查磁盘',by:'user',sourceIds:['m1']}]}]})});
 const x=await batch(f,'a',[msg('user','Atlas 运维：磁盘已检查')]);
 const y=await batch(f,'b',[msg('user','Atlas 运维：内存已升级')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:x.candidateSetId!,reply:reply({checkpoints:[{scene:'s1',verified:[{text:'磁盘已检查',sourceIds:['m1']}]}]})});
 await assert.rejects(commitCandidates(f.env,f.owner,{candidateSetId:y.candidateSetId!,reply:reply({checkpoints:[{scene:'s1',verified:[{text:'内存已升级',sourceIds:['m1']}]}]})}),err('STALE_CANDIDATES'));
 const retry=await requestCandidates(f.env,f.owner,{sessionId:'b'});
 await commitCandidates(f.env,f.owner,{candidateSetId:retry.candidateSetId!,reply:reply({checkpoints:[{scene:'s1',verified:[{text:'内存已升级',sourceIds:['m1']}]}]})});
 const [scene]=(await listScenes(f.env,f.owner,{})).items;
 assert.deepEqual(scene!.checkpoint!.verified.map(v=>v.text).sort(),['内存已升级','磁盘已检查']);
 f.sql.close();
});
test('scenes survive backup and restore; forgetting a scene removes its checkpoint and session pointer',async()=>{
 const f=memoryFixture();seq=0;
 const s=await batch(f,'a',[msg('user','新目标：迁移博客。批准先做设计。')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:s.candidateSetId!,reply:reply({ops:[{op:'create',type:'decision',content:'博客迁移先做设计',sourceIds:['m1']}],
  scenes:[{scene:'new',name:'博客迁移',kind:'goal',memories:['#0'],sourceIds:['m1']}],checkpoints:[{scene:'new:博客迁移',approval:{text:'先做设计',sourceIds:['m1']}}]})});
 const snapshot=await exportMemorySnapshot(f.env,f.owner);
 const target=memoryFixture();await importMemorySnapshot(target.env,target.owner,snapshot,false);
 const restored=(await listScenes(target.env,target.owner,{})).items[0]!;
 assert.equal(restored.name,'博客迁移');assert.equal(restored.memories,1);assert.equal(restored.checkpoint!.approval!.text,'先做设计');
 const [scene]=(await listScenes(f.env,f.owner,{})).items;
 await assert.rejects(updateScene(f.env,f.owner,scene!.id,{expectedStateRevision:1,goalStatus:'nonsense'}));
 await forgetScene(f.env,f.owner,scene!.id,{expectedStateRevision:scene!.stateRevision,confirm:'FORGET'});
 assert.equal(f.count('memory_checkpoints'),0);assert.equal(f.count('memory_scene_members'),0);
 assert.equal(f.sql.prepare('SELECT current_scene_id FROM memory_sessions').get()!.current_scene_id,null);
 assert.equal(f.count('memory_entries'),1,'member memories are kept');
 f.sql.close();target.sql.close();
});

test('Curator rejects credential-like scene/checkpoint proposals and does not clear previous next steps',async()=>{
 const f=memoryFixture();seq=0;
 try{
  const first=await batch(f,'guarded',[msg('user','新项目：Quartz。下一步检查查询计划。')]);
  await commitCandidates(f.env,f.owner,{candidateSetId:first.candidateSetId!,reply:reply({scenes:[{scene:'new',name:'Quartz',kind:'persistent',sourceIds:['m1']}],checkpoints:[{scene:'new:Quartz',next:[{text:'检查查询计划',by:'user',sourceIds:['m1']}]}]})});
  const original=(await listScenes(f.env,f.owner,{})).items[0]!;
  const second=await batch(f,'guarded',[msg('user','Quartz 的第一轮检查已经完成。')]);
  const fake='token: synthetic-placeholder-only';
  await commitCandidates(f.env,f.owner,{candidateSetId:second.candidateSetId!,reply:reply({scenes:[{scene:'new',name:fake,sourceIds:['m1']},{scene:'new:'+'x'.repeat(121),sourceIds:['m1']}],checkpoints:[{scene:'s1',approval:{text:fake,sourceIds:['m1']},verified:[{text:fake,sourceIds:['m1']},{text:'第一轮检查完成',sourceIds:['m1']}],next:[{text:fake,sourceIds:['m1'],by:'user'},{text:'未知来源的下一步',sourceIds:['missing'],by:'user'}]}]})});
  const after=await readScene(f.env,f.owner,original.id);
  assert.equal((await listScenes(f.env,f.owner,{})).items.length,1);
  assert.equal(after.checkpoint?.approval,null);
  assert.deepEqual(after.checkpoint?.verified.map(v=>v.text),['第一轮检查完成']);
  assert.deepEqual(after.checkpoint?.next.map(v=>v.text),['检查查询计划']);
  const snapshot=await exportMemorySnapshot(f.env,f.owner);
  assert.ok(!JSON.stringify(snapshot).includes(fake),'rejected proposal must not persist');
  const third=await batch(f,'guarded',[msg('user','Quartz 的结果记录已经完成。')]);
  await commitCandidates(f.env,f.owner,{candidateSetId:third.candidateSetId!,reply:reply({checkpoints:[{scene:'s1',next:[]}]})});
  assert.deepEqual((await readScene(f.env,f.owner,original.id)).checkpoint?.next.map(v=>v.text),['检查查询计划']);
 }finally{f.sql.close();}
});
test('empty project scene supports continuation; multi-scene batch clears ambiguous session target',async()=>{
 const f=memoryFixture();seq=0;
 try{
  const first=await batch(f,'multi',[msg('user','Quartz 是我长期维护的项目，今天先读代码。')]);
  await commitCandidates(f.env,f.owner,{candidateSetId:first.candidateSetId!,reply:reply({scenes:[{scene:'new',name:'Quartz',kind:'persistent',sourceIds:['m1']}]})});
  const q=(await listScenes(f.env,f.owner,{})).items[0]!;
  assert.equal(q.memories,0);assert.equal(q.checkpoint,null);
  assert.equal(f.sql.prepare('SELECT current_scene_id FROM memory_sessions').get()?.current_scene_id,q.id);
  assert.equal((await contextSearch(f.env,f.owner,{query:'继续',sessionId:'multi'},{knowledge:false})).scenes[0]?.id,q.id);
  const second=await batch(f,'multi',[msg('user','Quartz 的检查完成；同时开启长期项目 Lumen，后续做索引研究。')]);
  await commitCandidates(f.env,f.owner,{candidateSetId:second.candidateSetId!,reply:reply({scenes:[{scene:'new',name:'Lumen',kind:'persistent',sourceIds:['m1']}],checkpoints:[{scene:'s1',verified:[{text:'Quartz 的检查完成',sourceIds:['m1']}]}]})});
  assert.equal((await listScenes(f.env,f.owner,{})).items.length,2);
  assert.equal(f.sql.prepare('SELECT current_scene_id FROM memory_sessions').get()?.current_scene_id,null);
  assert.equal((await contextSearch(f.env,f.owner,{query:'继续',sessionId:'multi'},{knowledge:false})).scenes.length,0);
 }finally{f.sql.close();}
});
