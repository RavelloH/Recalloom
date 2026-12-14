import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {restructureMemory} from '../src/memory/restructure.js';
import {readMemoryEntry} from '../src/memory/store.js';
import {memoryEntryHistory,restoreMemoryEntry,forgetMemoryEntry} from '../src/memory/manage.js';
import {createScene,manageSceneMembers,readScene} from '../src/memory/scenes.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {runGroupedOperation} from '../src/mcp.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';
const scopes=['memory:read','memory:write'],actor='test';
const auth=(grant='new')=>({userId:'owner',token:'owner:'+grant+':test',scope:scopes});
const output=(title:string)=>({type:'experience',title,content:title+' details'});
async function create(f:ReturnType<typeof memoryFixture>,name:string,opts:Record<string,unknown>={}){
 await f.source('source-'+name,name+' original evidence');
 return (await f.create('mutation-'+name,'source-'+name,name+' original evidence',{title:name,subjectId:name,cardinality:'none',...opts})).items[0]!.id;
}
const original=(id:string,expectedStateRevision=1)=>({id,expectedStateRevision});
test('merge archives originals with preserved history and creates unverified derived memory, shared evidence and memberships',async()=>{
 const f=memoryFixture(),target=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2),old=await oauthMemoryAccess(f.env,auth('old'),actor,true);
  const one=await create(f,'One'),two=await create(f,'Two');
  const s=await createScene(f.env,f.owner,{requestId:'merge-scene-001',kind:'persistent',name:'Project'});
  await manageSceneMembers(f.env,f.owner,s.id,{expectedStateRevision:1,mode:'add',entryIds:[one,two]});
  const args={requestId:'merge-test-001',mode:'merge',originals:[original(one),original(two)],outputs:[output('Combined')],reason:'Combine related work'};
  await assert.rejects(restructureMemory(f.env,old,args),err('MEMORY_RECONSENT_REQUIRED'));
  const preview=await restructureMemory(f.env,a,args);
  assert.equal(preview.sourceReferences,2);assert.equal(f.count('memory_entries'),2);
  await assert.rejects(restructureMemory(f.env,a,{...args,dryRun:false}),err('PREVIEW_REQUIRED'));
  const result=await restructureMemory(f.env,a,{...args,dryRun:false,previewToken:preview.previewToken});
  assert.deepEqual(await restructureMemory(f.env,a,{...args,dryRun:false,previewToken:preview.previewToken}),result);
  assert.equal(f.count('memory_entries'),3);
  for(const id of [one,two]){
   const row=await readMemoryEntry(f.env,a,id,true);assert.equal(row.lifecycle,'archived');assert.equal(row.state_revision,2);
   assert.equal(row.semantic_revision,1);
  }
  const id=result.created[0],row=await readMemoryEntry(f.env,a,id);
  assert.equal(row.freshness,'unverified');assert.equal(row.origin,'derived');assert.equal(row.normative_force,'none');
  const h=await memoryEntryHistory(f.env,a,id);assert.equal(h.revisions[0]?.evidence.length,3);
  assert.equal(h.revisions[0]?.snapshot.derivedFrom.length,2);
  assert.equal((await readScene(f.env,a,s.id)).members.length,3);
  assert.equal(f.count('memory_index_jobs'),3);
  await importMemorySnapshot(target.env,target.owner,await exportMemorySnapshot(f.env,f.owner),false);
  assert.equal((await readMemoryEntry(target.env,target.owner,id)).origin,'derived');
  await restoreMemoryEntry(f.env,a,one,{expectedStateRevision:2,reason:'Restore original'});
  assert.equal((await readMemoryEntry(f.env,a,one)).freshness,'verified');
  const p=await forgetMemoryEntry(f.env,f.owner,two,{expectedStateRevision:2,confirm:'FORGET'});
  assert.equal(p.sharedSourcesKept,1);
 }finally{f.sql.close();target.sql.close();}
});
test('split is atomic; preview expires on membership changes and transaction races',async()=>{
 const f=memoryFixture();
 try{
  const id=await create(f,'Split'),a=await oauthMemoryAccess(f.env,auth(),actor,true,2);
  const s=await createScene(f.env,f.owner,{requestId:'split-scene-001',kind:'persistent',name:'Project'});
  const args={requestId:'split-test-001',mode:'split',originals:[original(id)],outputs:[output('First'),output('Second')],reason:'Separate topics'};
  const preview=await restructureMemory(f.env,a,args);
  f.onWriteBatch(()=>f.sql.prepare("INSERT INTO memory_scene_members(scope_id,scene_id,entry_id,created_at) VALUES('owner',?,?,'t')").run(s.id,id));
  await assert.rejects(restructureMemory(f.env,a,{...args,dryRun:false,previewToken:preview.previewToken}),err('STALE_REVISION'));
  assert.equal(f.count('memory_entries'),1);
  await assert.rejects(restructureMemory(f.env,a,{...args,dryRun:false,previewToken:preview.previewToken}),err('PREVIEW_CHANGED'));
  const fresh=await restructureMemory(f.env,a,args);
  const other=await oauthMemoryAccess(f.env,auth('other'),actor,true,2);
  await assert.rejects(restructureMemory(f.env,other,{...args,dryRun:false,previewToken:fresh.previewToken}),err('PREVIEW_CHANGED'));
  const result=await restructureMemory(f.env,a,{...args,dryRun:false,previewToken:fresh.previewToken});
  assert.equal(result.created.length,2);assert.equal(f.count('memory_scene_members'),3);
  await assert.rejects(restructureMemory(f.env,a,{...args,reason:'Different'}),err('IDEMPOTENCY_CONFLICT'));
 }finally{f.sql.close();}
});
test('protected identity and normative entries cannot be silently reorganized',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2);
  for(const [name,opts] of [['Single',{cardinality:'single',attributeKey:'value'}],['Rule',{normativeForce:'must'}],['Constraint',{type:'constraint'}]] as const){
   const id=await create(f,name,opts);
   await assert.rejects(restructureMemory(f.env,a,{requestId:'protected-'+name,mode:'split',originals:[original(id)],outputs:[output('First'),output('Second')],reason:'Separate'}),err('RESTRUCTURE_REQUIRES_EVIDENCE'));
  }
 }finally{f.sql.close();}
});
test('MCP and Provider share restructure operation with short IDs',async()=>{
 const f=memoryFixture();
 try{
  const id=await create(f,'Proxy'),ctx={memory:(w:boolean)=>oauthMemoryAccess(f.env,auth(),actor,w,2)};
  const args={requestId:'proxy-split-001',mode:'split',originals:[original(id.slice(0,8))],outputs:[output('First'),output('Second')],reason:'Separate'};
  const preview=await runGroupedOperation(f.env,scopes,actor,'memory_manage',{operation:'memory_restructure',args},ctx);
  assert.equal(preview.ok,true);
  const call=async(args:unknown)=>{
   const response=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/memory/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation:'memory_restructure',args})}),f.env,auth(),actor,undefined,2);
   return await response.json() as any;
  };
  const p=await call(args);assert.ok(p.result.previewToken);
  const result=await call({...args,dryRun:false,previewToken:p.result.previewToken});
  assert.equal(result.result.created.length,2);
  assert.deepEqual((await call({...args,dryRun:false,previewToken:p.result.previewToken})).result,result.result);
 }finally{f.sql.close();}
});
