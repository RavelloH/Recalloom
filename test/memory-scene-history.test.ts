import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {createScene,editScene,manageSceneMembers,editSceneCheckpoint,sceneHistory,readScene,forgetScene} from '../src/memory/scenes.js';
import {contextSearch,renderScenes,estimateTokens} from '../src/memory/recall.js';
import {appendInteractions,requestCandidates,commitCandidates} from '../src/memory/curation.js';
import {forgetMemoryEntry} from '../src/memory/manage.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {runGroupedOperation} from '../src/mcp.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {sha256} from '../src/version.js';
const sceneInput={requestId:'scene-history-001',kind:'persistent',name:'Quartz',description:'Project'};
test('separate reports, verified progress and approval; history is metadata-only and paginated',async()=>{
 const f=memoryFixture();
 try{
  const s=await createScene(f.env,f.owner,sceneInput);
  await editScene(f.env,f.owner,s.id,{expectedStateRevision:1,name:'Quartz Project'});
  const cp=await editSceneCheckpoint(f.env,f.owner,s.id,{expectedStateRevision:2,expectedCheckpointRevision:null,reported:[{text:'Agent says prototype passed',sourceIds:[]}],next:[{text:'Review prototype',sourceIds:[],status:'proposed'}]});
  assert.equal(cp.checkpoint?.reported?.[0]?.text,'Agent says prototype passed');
  assert.deepEqual(cp.checkpoint?.verified,[]);assert.equal(cp.checkpoint?.approval,null);
  const recalled=await contextSearch(f.env,f.owner,{query:'Quartz Project'},{knowledge:false});
  assert.match(recalled.rendered,/Agent-reported progress \(unverified; check before relying\): Agent says prototype passed/);
  assert.doesNotMatch(recalled.rendered,/- Verified: Agent says/);
  const oversized={...cp,checkpoint:{...cp.checkpoint!,reported:[{text:'长'.repeat(1000),sourceIds:[]},{text:'Short report',sourceIds:[]}]}};
  const bounded=renderScenes([oversized],80);
  assert.doesNotMatch(bounded,/长{100}/);assert.match(bounded,/Short report/);assert.ok(estimateTokens(bounded)<150);
  await assert.rejects(editSceneCheckpoint(f.env,f.owner,s.id,{expectedStateRevision:3,expectedCheckpointRevision:1,verified:[{text:'Agent says prototype passed',sourceIds:[]}]}),err('EVIDENCE_REQUIRED'));
  await editSceneCheckpoint(f.env,f.owner,s.id,{expectedStateRevision:3,expectedCheckpointRevision:1,reported:[]});
  const h=await sceneHistory(f.env,f.owner,s.id,{limit:2});
  assert.deepEqual(h.items.map(x=>x.revision),[4,3]);
  assert.equal(h.nextBeforeRevision,3);
  const prev=await sceneHistory(f.env,f.owner,s.id,{beforeRevision:3});
  assert.equal(prev.items[0]?.change.nameChanged,1);
  const ch=await sceneHistory(f.env,f.owner,s.id,{stream:'checkpoint'});
  assert.equal(ch.items[0]?.change.reportedChanged,1);
  assert.equal(ch.items[0]?.change.reportedCount,0);
  assert.doesNotMatch(JSON.stringify(ch),/Agent says|Review prototype/);
  await assert.rejects(sceneHistory(f.env,f.other,s.id,{}),err('SCENE_NOT_FOUND'));
  const scopes=['memory:read'],ctx={memory:(write:boolean)=>oauthMemoryAccess(f.env,{userId:'owner',token:'owner:history:test',scope:scopes},'test',write)};
  const api=await runGroupedOperation(f.env,scopes,'test','memory_query',{operation:'memory_scene_history',args:{id:s.id.slice(0,8),stream:'checkpoint'}},ctx);
  assert.equal(api.ok,true);
 }finally{f.sql.close();}
});
test('Curator retains reported evidence and forgetting scrubs the report from live state and restored backup',async()=>{
 const f=memoryFixture(),target=memoryFixture();
 try{
  const s=await createScene(f.env,f.owner,sceneInput);
  await f.source('sensitive-source','Private prototype evidence');
  const m=(await f.create('sensitive-mut','sensitive-source','Private prototype evidence',{cardinality:'none'})).items[0]!.id;
  await manageSceneMembers(f.env,f.owner,s.id,{expectedStateRevision:1,mode:'add',entryIds:[m]});
  await editSceneCheckpoint(f.env,f.owner,s.id,{expectedStateRevision:2,expectedCheckpointRevision:null,reported:[{text:'Private prototype evidence',sourceIds:['sensitive-source']}]});
  await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[{hostId:'h',seq:1,role:'user',text:'Quartz: reviewed the design',at:'2026-12-13T00:00:00.000Z',timeZone:'UTC'}]});
  const set=await requestCandidates(f.env,f.owner,{sessionId:'s'});
  await commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId!,reply:JSON.stringify({ops:[],checkpoints:[{scene:'Quartz',verified:[{text:'Design reviewed',sourceIds:['m1']}]}]})});
  const current=await readScene(f.env,f.owner,s.id);
  assert.equal(current.checkpoint?.reported?.length,1);
  assert.equal(current.checkpoint?.verified.length,1);
  assert.match(String(f.sql.prepare('SELECT source_ids FROM memory_checkpoints WHERE scene_id=?').get(s.id)?.source_ids),/sensitive-source/);
  const old=await exportMemorySnapshot(f.env,f.owner);
  const preview=await forgetMemoryEntry(f.env,f.owner,m,{expectedStateRevision:1,confirm:'FORGET'});
  assert.equal(preview.affectedCheckpoints,1);
  await forgetMemoryEntry(f.env,f.owner,m,{expectedStateRevision:1,confirm:'FORGET',dryRun:false,previewToken:preview.previewToken});
  assert.deepEqual((await readScene(f.env,f.owner,s.id)).checkpoint?.reported,[]);
  assert.equal((await sceneHistory(f.env,f.owner,s.id,{})).items[0]?.change.memberCount,0);
  const clean=await exportMemorySnapshot(f.env,f.owner);
  assert.doesNotMatch(JSON.stringify(clean),/Private prototype evidence/);
  assert.doesNotMatch(JSON.stringify(clean.data.sceneHistory),/sensitive-source/);
  await importMemorySnapshot(target.env,target.owner,clean,false);
  await importMemorySnapshot(target.env,target.owner,old,false);
  assert.deepEqual((await readScene(target.env,target.owner,s.id)).checkpoint?.reported,[]);
  const a=await readScene(target.env,target.owner,s.id);
  await forgetScene(target.env,target.owner,s.id,{expectedStateRevision:a.stateRevision,confirm:'FORGET',dryRun:false});
  assert.equal(target.count('memory_scene_history'),0);
 }finally{f.sql.close();target.sql.close();}
});
test('scene history survives snapshots; older v3 without audit fields restores a baseline; tampered history rejected',async()=>{
 const f=memoryFixture(),target=memoryFixture(),legacy=memoryFixture();
 try{
  const s=await createScene(f.env,f.owner,sceneInput);
  await editScene(f.env,f.owner,s.id,{expectedStateRevision:1,description:'New description'});
  await editSceneCheckpoint(f.env,f.owner,s.id,{expectedStateRevision:2,expectedCheckpointRevision:null,reported:[{text:'Agent progress',sourceIds:[]}]});
  const snapshot=await exportMemorySnapshot(f.env,f.owner);
  await importMemorySnapshot(target.env,target.owner,snapshot,false);
  assert.deepEqual(await sceneHistory(target.env,target.owner,s.id,{}),await sceneHistory(f.env,f.owner,s.id,{}));
  assert.deepEqual(await sceneHistory(target.env,target.owner,s.id,{stream:'checkpoint'}),await sceneHistory(f.env,f.owner,s.id,{stream:'checkpoint'}));
  const old=structuredClone(snapshot);delete old.data.sceneHistory;for(const c of old.data.checkpoints)delete c.reported_json;
  old.sha256=await sha256(JSON.stringify(old.data));
  await importMemorySnapshot(legacy.env,legacy.owner,old,false);
  assert.equal((await sceneHistory(legacy.env,legacy.owner,s.id,{})).items.length,1);
  assert.deepEqual((await readScene(legacy.env,legacy.owner,s.id)).checkpoint?.reported,[]);
  const bad=structuredClone(snapshot);
  bad.data.sceneHistory![0]!.change_json=JSON.stringify({body:'should never be present'});
  bad.sha256=await sha256(JSON.stringify(bad.data));
  await assert.rejects(importMemorySnapshot(legacy.env,legacy.owner,bad,true),err('SNAPSHOT_INVALID'));
 }finally{f.sql.close();target.sql.close();legacy.sql.close();}
});
test('0040 to 0041 preserves existing revisions and creates honest baselines; history retention bounded',async()=>{
 const f=memoryFixture('0040_memory_scene_aliases.sql');
 try{
  f.sql.exec("INSERT INTO memory_scenes(scope_id,id,kind,name,state_revision,created_at,updated_at) VALUES('owner','one','persistent','Existing',42,'t','t'); INSERT INTO memory_checkpoints(scope_id,scene_id,state_revision,updated_at) VALUES('owner','one',7,'t')");
  f.sql.exec(readFileSync('migrations/0041_memory_scene_history.sql','utf8'));
  assert.equal((await sceneHistory(f.env,f.owner,'one',{})).items[0]?.revision,42);
  assert.equal((await sceneHistory(f.env,f.owner,'one',{stream:'checkpoint'})).items[0]?.revision,7);
  assert.deepEqual((await readScene(f.env,f.owner,'one')).checkpoint?.reported,[]);
  for(let i=0;i<110;i++)f.sql.exec("UPDATE memory_scenes SET state_revision=state_revision+1 WHERE id='one'");
  const h=await sceneHistory(f.env,f.owner,'one',{limit:100});
  assert.equal(h.items.length,100);assert.equal(h.items[0]?.revision,152);assert.equal(h.items.at(-1)?.revision,53);
  assert.deepEqual(f.sql.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{f.sql.close();}
});
