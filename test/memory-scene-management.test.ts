import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {createScene,editScene,manageSceneMembers,editSceneCheckpoint,forgetScene,readScene,listScenes} from '../src/memory/scenes.js';
import {appendInteractions,requestCandidates,commitCandidates} from '../src/memory/curation.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {contextSearch} from '../src/memory/recall.js';
import {runGroupedOperation} from '../src/mcp.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';
const scopes=['memory:read','memory:write'],actor='grant:test';
const auth=(grant='new')=>({userId:'owner',token:'owner:'+grant+':test',scope:scopes});
const createInput={requestId:'scene-test-001',kind:'persistent',name:'Quartz',description:'Ongoing project'};
test('agent scene creation, replay, member management, rename, archive and exact restoration',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2),old=await oauthMemoryAccess(f.env,auth('old'),actor,true);
  await assert.rejects(createScene(f.env,old,createInput),err('MEMORY_RECONSENT_REQUIRED'));
  const s=await createScene(f.env,a,createInput);
  assert.equal(s.stateRevision,1);assert.deepEqual(s.members,[]);
  assert.equal((await createScene(f.env,a,createInput)).id,s.id);
  await assert.rejects(createScene(f.env,a,{...createInput,name:'Other'}),err('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(createScene(f.env,a,{...createInput,requestId:'scene-test-002',name:'quartz'}),err('SCENE_NAME_CONFLICT'));
  await f.source('src','Quartz uses a cache');
  const m=(await f.create('mut','src','Quartz uses a cache',{cardinality:'none'})).items[0]!.id;
  const added=await manageSceneMembers(f.env,a,s.id,{expectedStateRevision:1,mode:'add',entryIds:[m]});
  assert.equal(added.stateRevision,2);assert.equal(added.members.length,1);
  const other=await createScene(f.env,a,{...createInput,requestId:'scene-test-003',name:'Other'});
  await manageSceneMembers(f.env,a,other.id,{expectedStateRevision:1,mode:'add',entryIds:[m]});
  assert.equal(f.count('memory_scene_members'),2);
  await assert.rejects(manageSceneMembers(f.env,a,s.id,{expectedStateRevision:1,mode:'remove',entryIds:[m]}),err('STALE_REVISION'));
  await editScene(f.env,a,s.id,{expectedStateRevision:2,name:'Quartz project',status:'dormant'});
  const archived=await editScene(f.env,a,s.id,{expectedStateRevision:3,status:'archived'});
  assert.equal(archived.archivedFrom,'dormant');assert.equal(archived.members.length,1);
  assert.equal((await contextSearch(f.env,a,{query:'Quartz',sceneIds:[s.id]},{knowledge:false})).scenes.length,0);
  await assert.rejects(manageSceneMembers(f.env,a,s.id,{expectedStateRevision:4,mode:'remove',entryIds:[m]}),err('SCENE_ARCHIVED'));
  const restored=await editScene(f.env,a,s.id,{expectedStateRevision:4,restore:true});
  assert.equal(restored.status,'dormant');assert.equal(restored.archivedFrom,null);
  await manageSceneMembers(f.env,a,s.id,{expectedStateRevision:5,mode:'replace',entryIds:[]});
  assert.equal(f.count('memory_entries'),1);assert.equal(f.count('memory_scene_members'),1);
 }finally{f.sql.close();}
});
test('checkpoint patch can clear or reorder existing fields but cannot invent approval or verified progress',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2),s=await createScene(f.env,a,createInput);
  const args={expectedStateRevision:1,expectedCheckpointRevision:null};
  await assert.rejects(editSceneCheckpoint(f.env,a,s.id,{...args,approval:{text:'Invented approval',sourceIds:[]}}),err('EVIDENCE_REQUIRED'));
  await assert.rejects(editSceneCheckpoint(f.env,a,s.id,{...args,verified:[{text:'Invented result',sourceIds:[]}]}),err('EVIDENCE_REQUIRED'));
  await assert.rejects(editSceneCheckpoint(f.env,a,s.id,{...args,next:[{text:'Invented permission',sourceIds:[],status:'confirmed'}]}),err('EVIDENCE_REQUIRED'));
  const cp=await editSceneCheckpoint(f.env,a,s.id,{...args,next:[{text:'Try the prototype',sourceIds:[],status:'proposed'}]});
  assert.equal(cp.checkpoint?.stateRevision,1);assert.equal(cp.stateRevision,2);
  await assert.rejects(editSceneCheckpoint(f.env,a,s.id,{...args,next:[]}),err('STALE_REVISION'));
  const cleared=await editSceneCheckpoint(f.env,a,s.id,{expectedStateRevision:2,expectedCheckpointRevision:1,next:[]});
  assert.deepEqual(cleared.checkpoint?.next,[]);assert.equal(cleared.checkpoint?.stateRevision,2);
 }finally{f.sql.close();}
});
test('archived scene deletion binds impact and keeps members; old snapshots cannot revive it',async()=>{
 const f=memoryFixture(),target=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2),s=await createScene(f.env,a,createInput);
  await f.source('src','Quartz uses a cache');const m=(await f.create('mut','src','Quartz uses a cache')).items[0]!.id;
  await manageSceneMembers(f.env,a,s.id,{expectedStateRevision:1,mode:'add',entryIds:[m]});
  await editSceneCheckpoint(f.env,a,s.id,{expectedStateRevision:2,expectedCheckpointRevision:null,next:[{text:'Prototype',sourceIds:[],status:'proposed'}]});
  const snapshot=await exportMemorySnapshot(f.env,f.owner);
  const active=await forgetScene(f.env,a,s.id,{expectedStateRevision:3,confirm:'FORGET'});
  await assert.rejects(forgetScene(f.env,a,s.id,{expectedStateRevision:3,confirm:'FORGET',dryRun:false,previewToken:active.previewToken}),err('ARCHIVE_REQUIRED'));
  await editScene(f.env,a,s.id,{expectedStateRevision:3,status:'archived'});
  const p=await forgetScene(f.env,a,s.id,{expectedStateRevision:4,confirm:'FORGET'});
  assert.equal(p.memberMemoriesKept,1);assert.equal(p.checkpointDeleted,true);
  await assert.rejects(forgetScene(f.env,a,s.id,{expectedStateRevision:4,confirm:'FORGET',dryRun:false}),err('PREVIEW_REQUIRED'));
  await forgetScene(f.env,a,s.id,{expectedStateRevision:4,confirm:'FORGET',dryRun:false,previewToken:p.previewToken});
  assert.equal(f.count('memory_entries'),1);assert.equal(f.count('memory_scene_members'),0);assert.equal(f.count('memory_checkpoints'),0);
  await importMemorySnapshot(f.env,f.owner,snapshot,false);
  assert.equal(f.count('memory_scenes'),0);
  const after=await exportMemorySnapshot(f.env,f.owner);
  await importMemorySnapshot(target.env,target.owner,after,false);
  await importMemorySnapshot(target.env,target.owner,snapshot,false);
  assert.equal(target.count('memory_scenes'),0);assert.equal(target.count('memory_entries'),1);
 }finally{f.sql.close();target.sql.close();}
});
test('curator scene-only commit and stale scene attachment are separated from active management',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2),s=await createScene(f.env,a,createInput);
  await appendInteractions(f.env,f.owner,{sessionId:'scene-test',messages:[{hostId:'h1',seq:1,role:'user',text:'Quartz is my ongoing project; plan the next steps',at:'2026-12-13T00:00:00.000Z',timeZone:'UTC'}]});
  const set=await requestCandidates(f.env,f.owner,{sessionId:'scene-test'});
  await editScene(f.env,a,s.id,{expectedStateRevision:1,status:'archived'});
  await assert.rejects(commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId!,reply:JSON.stringify({ops:[],checkpoints:[{scene:'s1',next:[{text:'Plan next steps',by:'user',sourceIds:['m1']}]}]})}),err('STALE_CANDIDATES'));
  const retry=await requestCandidates(f.env,f.owner,{sessionId:'scene-test'});
  await commitCandidates(f.env,f.owner,{candidateSetId:retry.candidateSetId!,reply:JSON.stringify({ops:[],scenes:[{scene:'new',name:'Quartz successor',kind:'persistent',memories:[],sourceIds:['m1']}]})});
  assert.ok((await listScenes(f.env,f.owner,{})).items.some(x=>x.name==='Quartz successor'));
 }finally{f.sql.close();}
});
test('scene_manage and Provider active API share the registry and management consent',async()=>{
 const f=memoryFixture();
 try{
  const ctx={memory:(w:boolean)=>oauthMemoryAccess(f.env,auth(),actor,w,2)};
  const created=await runGroupedOperation(f.env,scopes,actor,'scene_manage',{operation:'memory_scene_create',args:createInput},ctx);
  assert.equal(created.ok,true);
  const wrong=await runGroupedOperation(f.env,scopes,actor,'memory_manage',{operation:'memory_scene_create',args:createInput},ctx);
  assert.equal(wrong.ok,false);
  const response=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/memory/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation:'memory_scene_edit',args:{id:(await listScenes(f.env,f.owner,{})).items[0]!.id.slice(0,8),expectedStateRevision:1,description:'New description'}})}),f.env,auth('provider'),actor,undefined,2);
  const result=await response.json() as any;assert.equal(result.result.description,'New description');
 }finally{f.sql.close();}
});
