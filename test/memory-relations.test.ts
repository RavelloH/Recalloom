import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {createScene,editSceneCheckpoint,readScene} from '../src/memory/scenes.js';
import {renderScenes} from '../src/memory/recall.js';
import {runGroupedOperation} from '../src/mcp.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';
import {restructureMemory} from '../src/memory/restructure.js';
import {memoryLineage,forgetMemoryEntry,archiveMemoryEntry,memoryEntryHistory} from '../src/memory/manage.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {repairLegacyArchive,confirmMemoryEvidence,memoryEvidenceCandidates,readMemoryEntry,registerMemorySource} from '../src/memory/store.js';

const scopes=['memory:read','memory:write'],notes=[...scopes,'notes:read'],actor='grant:test';
const token=(grant='new',scope=scopes)=>({userId:'owner',token:'owner:'+grant+':test',scope});
const sceneInput={requestId:'scene-links-001',kind:'persistent',name:'Project'};
const recordId='cb8a41fb-2370-45f1-8f35-b4033513d402',otherRecord='da2d3a4e-63d4-4b4a-aae2-39dd3ea6b4a3';
function record(f:ReturnType<typeof memoryFixture>,id:string,name:string){
 f.sql.prepare("INSERT INTO records(id,name,kind,created_at,updated_at) VALUES(?,?,'document','t','t')").run(id,name);
}
async function create(f:ReturnType<typeof memoryFixture>,name:string,opts:Record<string,unknown>={}){
 await f.source('source-'+name,name+' statement');
 return (await f.create('mutation-'+name,'source-'+name,name+' statement',{title:name,subjectId:name,attributeKey:'detail',cardinality:'none',...opts})).items[0]!.id;
}
test('typed scene record links require notes read and management consent; no record content is copied',async()=>{
 const f=memoryFixture();
 try{
  record(f,recordId,'Private record');
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2);
  const s=await createScene(f.env,a,sceneInput),ctx={memory:(w:boolean)=>oauthMemoryAccess(f.env,token(),actor,w,2)};
  const input={id:s.id,expectedStateRevision:1,expectedCheckpointRevision:null,resourceRecordIds:[recordId]};
  const denied=await runGroupedOperation(f.env,scopes,actor,'scene_manage',{operation:'memory_scene_checkpoint',args:input},ctx);
  assert.equal(denied.ok,false);if(!denied.ok)assert.equal(denied.error.code,'INSUFFICIENT_SCOPE');
  const added=await runGroupedOperation(f.env,notes,actor,'scene_manage',{operation:'memory_scene_checkpoint',args:input},ctx);
  assert.equal(added.ok,true);
  const scene=await readScene(f.env,a,s.id);
  assert.deepEqual(scene.checkpoint?.resourceRefs,['record:'+recordId]);
  assert.doesNotMatch(JSON.stringify(scene),/Private record/);
  assert.doesNotMatch(renderScenes([scene],200,0),/Linked knowledge record/);
  assert.match(renderScenes([scene],200,80),new RegExp(recordId));
  assert.doesNotMatch(renderScenes([scene],200,1),/Linked knowledge record/);
  await assert.rejects(editSceneCheckpoint(f.env,a,s.id,{expectedStateRevision:2,expectedCheckpointRevision:1,resourceRefs:['https://example.test']},true),err('INSUFFICIENT_SCOPE'));
  await assert.rejects(editSceneCheckpoint(f.env,a,s.id,{expectedStateRevision:2,expectedCheckpointRevision:1,resourceRecordIds:[otherRecord]},true),err('RESOURCE_NOT_FOUND'));
  record(f,otherRecord,'Temporary record');
  f.onWriteBatch(()=>f.sql.prepare("UPDATE records SET status='archived' WHERE id=?").run(otherRecord));
  await assert.rejects(editSceneCheckpoint(f.env,a,s.id,{expectedStateRevision:2,expectedCheckpointRevision:1,resourceRecordIds:[otherRecord]},true),err('STALE_REVISION'));
  assert.deepEqual((await readScene(f.env,a,s.id)).checkpoint?.resourceRefs,['record:'+recordId]);
  // Without notes:read an agent may still remove an existing pointer.
  const removed=await editSceneCheckpoint(f.env,a,s.id,{expectedStateRevision:2,expectedCheckpointRevision:1,resourceRecordIds:[]});
  assert.deepEqual(removed.checkpoint?.resourceRefs,[]);
  const res=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/memory/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation:'memory_scene_checkpoint',args:{...input,expectedStateRevision:3,expectedCheckpointRevision:2}})}),f.env,token('new',notes),actor,undefined,2);
  const body=await res.json() as any;assert.deepEqual(body.result.checkpoint.resourceRefs,['record:'+recordId]);
 }finally{f.sql.close();}
});
test('direct lineage is indexed, paginated, scope-fenced, and survives snapshots and original forgetting',async()=>{
 const f=memoryFixture(),target=memoryFixture();
 try{
  const original=await create(f,'Original');
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2),old=await oauthMemoryAccess(f.env,token('old'),actor,true);
  const args={requestId:'lineage-test-001',mode:'split',originals:[{id:original,expectedStateRevision:1}],outputs:[{type:'fact',title:'First',content:'First derived statement'},{type:'fact',title:'Second',content:'Second derived statement'}],reason:'Separate'};
  const p=await restructureMemory(f.env,a,args);
  const result=await restructureMemory(f.env,a,{...args,dryRun:false,previewToken:p.previewToken});
  const first=await memoryLineage(f.env,a,original,{direction:'derived',limit:1});
  assert.equal(first.items.length,1);assert.ok(first.nextAfterId);
  const second=await memoryLineage(f.env,a,original,{direction:'derived',afterId:first.nextAfterId});
  assert.equal(second.items.length,1);
  assert.deepEqual(new Set([first.items[0]!.id,second.items[0]!.id]),new Set(result.created));
  const id=result.created[0];
  const origins=await memoryLineage(f.env,a,id,{direction:'origins'});
  assert.equal(origins.items[0]?.id,original);assert.equal(origins.items[0]?.status,'withdrawn');
  assert.equal((await memoryLineage(f.env,old,id,{direction:'origins'})).items.length,0);
  await assert.rejects(memoryLineage(f.env,old,original,{direction:'derived'}),err('MEMORY_NOT_FOUND'));
  await assert.rejects(memoryLineage(f.env,f.other,id,{direction:'origins'}),err('MEMORY_NOT_FOUND'));
  const pre=await forgetMemoryEntry(f.env,f.owner,original,{expectedStateRevision:2,confirm:'FORGET'});
  assert.equal(pre.directDerivedEntriesKept,2);
  await forgetMemoryEntry(f.env,f.owner,original,{expectedStateRevision:2,confirm:'FORGET',dryRun:false,previewToken:pre.previewToken});
  const missing=(await memoryLineage(f.env,a,id,{direction:'origins'})).items[0];
  assert.equal(missing?.missing,true);assert.equal(missing?.title,null);
  const surviving=await memoryLineage(f.env,a,original,{direction:'derived'});
  assert.equal(surviving.rootMissing,true);assert.equal(surviving.items.length,2);
  await assert.rejects(memoryLineage(f.env,old,original,{direction:'derived'}),err('MEMORY_NOT_FOUND'));
  await assert.rejects(memoryLineage(f.env,a,original,{direction:'origins'}),err('MEMORY_NOT_FOUND'));
  assert.equal((await readMemoryEntry(f.env,a,id)).origin,'derived');
  await importMemorySnapshot(target.env,target.owner,await exportMemorySnapshot(f.env,f.owner),false);
  assert.equal((await memoryLineage(target.env,target.owner,id,{direction:'origins'})).items[0]?.missing,true);
  const plan=f.sql.prepare("EXPLAIN QUERY PLAN SELECT derived_id FROM memory_derivations WHERE scope_id=? AND original_id=?").all('owner',original).map(x=>x.detail).join(' ');
  assert.match(plan,/memory_derivations_original/);
 }finally{f.sql.close();target.sql.close();}
});
test('0041 to 0042 backfills derivations from existing revisions without rewriting bodies',async()=>{
 const f=memoryFixture('0041_memory_scene_history.sql');
 try{
  const id=await create(f,'Legacy');
  const args={requestId:'lineage-legacy-001',mode:'split',originals:[{id,expectedStateRevision:1}],outputs:[{type:'fact',title:'A',content:'Derived A'},{type:'fact',title:'B',content:'Derived B'}],reason:'Separate'};
  const p=await restructureMemory(f.env,f.owner,args);
  const result=await restructureMemory(f.env,f.owner,{...args,dryRun:false,previewToken:p.previewToken});
  f.sql.exec(readFileSync('migrations/0042_memory_derivations.sql','utf8'));
  assert.equal(f.count('memory_derivations'),2);
  assert.equal((await memoryLineage(f.env,f.owner,result.created[0],{direction:'origins'})).items[0]?.id,id);
  assert.equal((await readMemoryEntry(f.env,f.owner,result.created[0])).semantic_revision,1);
  assert.deepEqual(f.sql.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{f.sql.close();}
});
test('evidence discovery returns exact same-actor metadata and dispute confirmation rejects identity conflict',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2),old=await oauthMemoryAccess(f.env,token('old'),actor,true);
  const id=await create(f,'Legacy',{subjectId:'atlas',attributeKey:'ram',cardinality:'single'});
  f.sql.prepare("UPDATE memory_entries SET status='withdrawn',archived_from=NULL,state_revision=2 WHERE id=?").run(id);
  await repairLegacyArchive(f.env,a,id,{requestId:'repair-lineage-001',expectedStateRevision:2,reason:'Unknown'});
  const competitor=await create(f,'Other',{subjectId:'atlas',attributeKey:'ram',cardinality:'single'});
  await registerMemorySource(f.env,a,{id:'matching',sourceKind:'interaction',basis:'user-stated',content:'Legacy statement'});
  await registerMemorySource(f.env,a,{id:'wrong',sourceKind:'interaction',basis:'user-stated',content:'Different statement'});
  await registerMemorySource(f.env,a,{id:'weak',sourceKind:'interaction',basis:'assistant-reported',content:'Legacy statement'});
  await f.source('other-client','Legacy statement');
  await assert.rejects(memoryEvidenceCandidates(f.env,old,id,{}),err('MEMORY_RECONSENT_REQUIRED'));
  const candidates=await memoryEvidenceCandidates(f.env,a,id,{});
  assert.deepEqual(candidates.items.map(s=>s.id),['matching']);
  assert.doesNotMatch(JSON.stringify(candidates),/Legacy statement/);
  const plan=f.sql.prepare("EXPLAIN QUERY PLAN SELECT id FROM memory_sources WHERE scope_id=? AND content_sha256=? AND actor_id=? AND basis IN ('user-stated','user-corrected')").all('owner','a'.repeat(64),actor).map(r=>r.detail).join(' ');
  assert.match(plan,/memory_sources_confirmation/);
  const ctx={memory:(w:boolean)=>oauthMemoryAccess(f.env,token(),actor,w,2)};
  assert.equal((await runGroupedOperation(f.env,scopes,actor,'memory_query',{operation:'memory_evidence_candidates',args:{id:id.slice(0,8)}},ctx)).ok,true);
  const x={requestId:'resolve-lineage-001',expectedStateRevision:3,sourceId:'matching',reason:'New user statement',resolveDispute:true};
  await assert.rejects(confirmMemoryEvidence(f.env,a,id,{...x,resolveDispute:false}),err('MEMORY_NOT_ACTIVE'));
  await assert.rejects(confirmMemoryEvidence(f.env,a,id,x),err('IDENTITY_CONFLICT'));
  assert.equal((await readMemoryEntry(f.env,a,id)).status,'disputed');
  await archiveMemoryEntry(f.env,a,competitor,{expectedStateRevision:1,reason:'Other value no longer active'});
  const done=await confirmMemoryEvidence(f.env,a,id,x);
  assert.deepEqual(await confirmMemoryEvidence(f.env,a,id,x),done);
  const current=await readMemoryEntry(f.env,a,id);
  assert.equal(current.status,'active');assert.equal(current.freshness,'verified');
  assert.equal(current.body_revision,1);assert.equal(current.normative_force,'none');
  const h=await memoryEntryHistory(f.env,a,id);
  assert.equal(h.revisions.filter(r=>r.disposition==='current').length,1);
  assert.equal(h.revisions[0]?.snapshot.management,'resolve_dispute');
  assert.equal((await memoryEvidenceCandidates(f.env,a,id,{})).items.length,0);
 }finally{f.sql.close();}
});
