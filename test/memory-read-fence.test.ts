
import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {readMemoryEntry,readMemoryRevision,findMemoryAt} from '../src/memory/store.js';
import {listMemoryEntries,memoryEntryHistory,archiveMemoryEntry} from '../src/memory/manage.js';
import {createScene,manageSceneMembers,readScene,listScenes,sceneHistory} from '../src/memory/scenes.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';
const scope=['memory:read','memory:write'];
const auth=(grant:string)=>({token:'owner:'+grant+':fixture',userId:'owner',scope});
test('private Memory reads reject a grant revoked immediately before the D1 snapshot',async()=>{
 const f=memoryFixture();
 try{
  await f.source('source','Synthetic value');
  const id=(await f.create('mutation','source','Synthetic value')).items[0]!.id;
  const scene=await createScene(f.env,f.owner,{requestId:'read-fence-scene',kind:'persistent',name:'Synthetic project'});
  await manageSceneMembers(f.env,f.owner,scene.id,{expectedStateRevision:1,mode:'add',entryIds:[id]});
  const reads=[
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>readMemoryEntry(f.env,a,id),
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>readMemoryRevision(f.env,a,id,1),
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>findMemoryAt(f.env,a,'atlas','ram','2026-01-01T00:00:00.000Z'),
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>listMemoryEntries(f.env,a,{}),
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>memoryEntryHistory(f.env,a,id),
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>readScene(f.env,a,scene.id),
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>listScenes(f.env,a,{}),
   (a:Awaited<ReturnType<typeof oauthMemoryAccess>>)=>sceneHistory(f.env,a,scene.id,{})
  ];
  for(const [i,read] of reads.entries()){
   const grant='read-'+i,a=await oauthMemoryAccess(f.env,auth(grant),'actor',false,2);
   f.onBatch(()=>f.sql.prepare("UPDATE memory_grants SET revoked_at='now' WHERE grant_id=?").run(grant));
   await assert.rejects(read(a),err('MEMORY_ACCESS_REVOKED'),'read '+i);
  }
  const a=await oauthMemoryAccess(f.env,auth('unrelated'),'actor',false,2);
  assert.equal((await readMemoryEntry(f.env,a,id)).content,'Synthetic value');
  f.onBatch(()=>f.sql.prepare("UPDATE memory_scopes SET epoch=epoch+1 WHERE id='owner'").run());
  await assert.rejects(memoryEntryHistory(f.env,a,id),err('MEMORY_ACCESS_REVOKED'));
 }finally{f.sql.close();}
});
test('archive visibility and historical page evidence are consistent in one read snapshot',async()=>{
 const f=memoryFixture();
 try{
  await f.source('source','Synthetic value');
  const id=(await f.create('mutation','source','Synthetic value')).items[0]!.id;
  const old=await oauthMemoryAccess(f.env,auth('old'),'actor',false);
  f.onBatch(()=>f.sql.prepare("UPDATE memory_entries SET status='withdrawn',archived_from='active',state_revision=2 WHERE id=?").run(id));
  await assert.rejects(memoryEntryHistory(f.env,old,id),err('MEMORY_NOT_FOUND'));
  const a=await oauthMemoryAccess(f.env,auth('new'),'actor',false,2);
  const h=await memoryEntryHistory(f.env,a,id,1);
  assert.equal(h.status,'withdrawn');assert.equal(h.revisions.length,1);
  assert.equal(h.revisions[0]!.evidence[0]!.id,'source');
 }finally{f.sql.close();}
});
test('Provider scene REST and MCP operation preserve renewed grant member visibility',async()=>{
 const f=memoryFixture();
 try{
  await f.source('source','Synthetic value');
  const id=(await f.create('mutation','source','Synthetic value')).items[0]!.id;
  const scene=await createScene(f.env,f.owner,{requestId:'rest-scene-test',kind:'persistent',name:'Synthetic project'});
  await manageSceneMembers(f.env,f.owner,scene.id,{expectedStateRevision:1,mode:'add',entryIds:[id]});
  await archiveMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,reason:'Archive'});
  const get=async(version?:number)=>{
   const res=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/scenes/'+scene.id),f.env,auth('rest'),'actor',undefined,version);
   assert.equal(res.status,200);return await res.json() as any;
  };
  assert.deepEqual((await get()).members,[]);
  const renewed=await get(2);assert.equal(renewed.members[0].id,id);
  const res=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/memory/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation:'memory_scene_read',args:{id:scene.id}})}),f.env,auth('rest'),'actor',undefined,2);
  const data=await res.json() as any;
  assert.equal(data.result.members[0].id,id);
 }finally{f.sql.close();}
});
