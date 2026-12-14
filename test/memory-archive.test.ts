import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {archiveMemoryEntry,restoreMemoryEntry,listMemoryEntries,memoryEntryHistory} from '../src/memory/manage.js';
import {readMemoryEntry} from '../src/memory/store.js';
import {contextSearch} from '../src/memory/recall.js';
import {oauthMemoryAccess,revokeMemoryGrant} from '../src/memory/auth.js';
import {runGroupedOperation,runTool} from '../src/mcp.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {sha256} from '../src/version.js';

const actor='grant:test', scopes=['memory:read','memory:write'];
const token=(grant:string,scope=scopes)=>({token:'owner:'+grant+':fixture',userId:'owner',scope});
const state=(revision:number)=>({expectedStateRevision:revision,reason:'organize memories'});
async function create(f:ReturnType<typeof memoryFixture>,name:string,options:Record<string,unknown>={}){
 await f.source('s-'+name,name+' memory');
 return (await f.create('m-'+name,'s-'+name,name+' memory',{subjectId:name,title:name,...options})).items[0]!.id;
}
const range={start:{kind:'known',at:'2025-01-01T00:00:00.000Z'},end:{kind:'known',at:'2025-02-01T00:00:00.000Z'},precision:'day'};
test('archive and restore preserve active, retired and disputed state, body, evidence and vector manifest',async()=>{
 const f=memoryFixture();
 try{
  const active=await create(f,'Quartz'),retired=await create(f,'Amber',{historical:true,time:range}),disputed=await create(f,'Topaz');
  f.sql.prepare("UPDATE memory_entries SET status='disputed' WHERE id=?").run(disputed);
  f.sql.prepare("UPDATE memory_assertions SET disposition='disputed' WHERE entry_id=?").run(disputed);
  for(const [id,status] of [[active,'active'],[retired,'retired'],[disputed,'disputed']] as const){
   const before=await readMemoryEntry(f.env,f.owner,id);
   const index=JSON.stringify(f.sql.prepare('SELECT * FROM memory_index_jobs WHERE entry_id=?').get(id));
   await archiveMemoryEntry(f.env,f.owner,id,state(1));
   await assert.rejects(readMemoryEntry(f.env,f.owner,id),err('MEMORY_NOT_FOUND'));
   const archived=await readMemoryEntry(f.env,f.owner,id,true);
   assert.equal(archived.assertionStatus,status);assert.equal(archived.lifecycle,'archived');
   assert.equal(archived.content,before.content);assert.equal(archived.semantic_revision,before.semantic_revision);
   assert.deepEqual(archived.time,before.time);
   assert.equal((await listMemoryEntries(f.env,f.owner,{status:'archived'})).items.find(i=>i.id===id)?.assertionStatus,status);
   const recalled=await contextSearch(f.env,f.owner,{query:before.title},{knowledge:false});
   assert.ok(!recalled.items.some(i=>i.id===id));
   await restoreMemoryEntry(f.env,f.owner,id,state(2));
   const after=await readMemoryEntry(f.env,f.owner,id);
   assert.equal(after.status,status);assert.equal(after.lifecycle,'normal');assert.equal(after.state_revision,3);
   assert.equal(after.content,before.content);assert.equal(after.semantic_revision,before.semantic_revision);
   assert.equal(JSON.stringify(f.sql.prepare('SELECT * FROM memory_index_jobs WHERE entry_id=?').get(id)),index);
   assert.deepEqual((await memoryEntryHistory(f.env,f.owner,id)).events.map(e=>e.kind),['restore','withdraw']);
  }
 }finally{f.sql.close();}
});
test('upgrade migration restores only provable legacy statuses without changing historical data',async()=>{
 const f=memoryFixture('0037_memory_index_read_efficiency.sql');
 try{
  const active=await create(f,'Active'),retired=await create(f,'Retired',{historical:true,time:range}),disputed=await create(f,'Disputed'),unknown=await create(f,'Unknown');
  f.sql.prepare("UPDATE memory_assertions SET disposition='disputed' WHERE entry_id=?").run(disputed);
  f.sql.prepare("UPDATE memory_assertions SET disposition='withdrawn' WHERE entry_id=?").run(unknown);
  f.sql.exec("UPDATE memory_entries SET status='withdrawn',state_revision=2");
  const before=JSON.stringify(f.sql.prepare('SELECT * FROM memory_revisions ORDER BY entry_id').all());
  f.sql.exec(readFileSync('migrations/0038_memory_archive_state.sql','utf8'));
  assert.equal(JSON.stringify(f.sql.prepare('SELECT * FROM memory_revisions ORDER BY entry_id').all()),before);
  for(const [id,expected] of [[active,'active'],[retired,'retired'],[disputed,'disputed'],[unknown,null]] as const){
   assert.equal((await readMemoryEntry(f.env,f.owner,id,true)).assertionStatus,expected);
   if(expected===null)await assert.rejects(restoreMemoryEntry(f.env,f.owner,id,state(2)),err('ARCHIVE_STATUS_UNKNOWN'));
   else assert.equal((await restoreMemoryEntry(f.env,f.owner,id,state(2))).status,expected);
  }
  assert.deepEqual(f.sql.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{f.sql.close();}
});
test('archived historical intervals cannot be restored over another known historical value',async()=>{
 const f=memoryFixture();
 try{
  const first=await create(f,'History1',{subjectId:'same',historical:true,time:range});
  await archiveMemoryEntry(f.env,f.owner,first,state(1));
  await create(f,'History2',{subjectId:'same',historical:true,time:range});
  await assert.rejects(restoreMemoryEntry(f.env,f.owner,first,state(2)),err('HISTORY_CONFLICT'));
  assert.equal((await readMemoryEntry(f.env,f.owner,first,true)).lifecycle,'archived');
 }finally{f.sql.close();}
});
test('MCP and Provider allow renewed grants to archive, explicitly inspect and restore; old grants cannot',async()=>{
 const f=memoryFixture();
 try{
  const id=await create(f,'Scope');
  const ctx=(grant:string,version?:number)=>({memory:(write:boolean)=>oauthMemoryAccess(f.env,token(grant),actor,write,version)});
  const archive={operation:'memory_archive',args:{id,...state(1)}};
  const old=await runGroupedOperation(f.env,scopes,actor,'memory_manage',archive,ctx('old'));
  assert.equal(old.ok?null:old.error.code,'MEMORY_RECONSENT_REQUIRED');
  const yes=await runGroupedOperation(f.env,scopes,actor,'memory_manage',archive,ctx('new',2));
  assert.equal(yes.ok,true);
  const list=await runGroupedOperation(f.env,scopes,actor,'memory_query',{operation:'memory_list',args:{status:'archived'}},ctx('new',2));
  assert.equal(list.ok,true);
  const read=await runTool(f.env,scopes,actor,'memory_read',{id:id.slice(0,8),includeArchived:true},ctx('new',2));
  assert.equal(read.ok,true);
  const hidden=await runTool(f.env,scopes,actor,'memory_read',{id,includeArchived:true},ctx('old'));
  assert.equal(hidden.ok?null:hidden.error.code,'MEMORY_NOT_FOUND');
  const ordinary=await runTool(f.env,scopes,actor,'memory_read',{id},ctx('new',2));
  assert.equal(ordinary.ok?null:ordinary.error.code,'MEMORY_NOT_FOUND');
  const call=async(operation:string,args:unknown,version?:number)=>{
   const response=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/memory/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation,args})}),f.env,token('provider'),actor,undefined,version);
   return await response.json() as any;
  };
  assert.equal((await call('memory_restore',{id,...state(2)})).error.code,'MEMORY_RECONSENT_REQUIRED');
  assert.equal((await call('memory_restore',{id:id.slice(0,8),...state(2)},2)).result.status,'active');
  const a=await oauthMemoryAccess(f.env,token('new'),actor,true,2);
  f.onBatch(()=>f.sql.prepare("UPDATE memory_grants SET revoked_at='now' WHERE grant_id='new'").run());
  await assert.rejects(archiveMemoryEntry(f.env,a,id,state(3)),err('MEMORY_ACCESS_REVOKED'));
  assert.equal((await readMemoryEntry(f.env,f.owner,id)).status,'active');
  await revokeMemoryGrant(f.env,'provider');
 }finally{f.sql.close();}
});
test('v1 snapshots still verify and recover legacy archive state; v2 carries exact archived status',async()=>{
 const f=memoryFixture(),target=memoryFixture(),target2=memoryFixture();
 try{
  const id=await create(f,'Legacy'),disputed=await create(f,'Dispute');
  f.sql.prepare("UPDATE memory_entries SET status='disputed' WHERE id=?").run(disputed);
  await archiveMemoryEntry(f.env,f.owner,id,state(1));
  await archiveMemoryEntry(f.env,f.owner,disputed,state(1));
  const modern=await exportMemorySnapshot(f.env,f.owner);
  assert.equal(modern.format,'recalloom-memory-snapshot-v3');
  await importMemorySnapshot(target.env,target.owner,modern,false);
  assert.equal((await restoreMemoryEntry(target.env,target.owner,disputed,state(2))).status,'disputed');
  const old=structuredClone(modern);old.format='recalloom-memory-snapshot-v1';
  for(const e of old.data.entries)delete e.archived_from;
  // In a legacy snapshot a disputed assertion is independently recorded as such.
  old.data.assertions.find(a=>a.entry_id===disputed)!.disposition='disputed';
  old.sha256=await sha256(JSON.stringify(old.data));
  await importMemorySnapshot(target2.env,target2.owner,old,false);
  assert.equal((await restoreMemoryEntry(target2.env,target2.owner,id,state(2))).status,'active');
  assert.equal((await restoreMemoryEntry(target2.env,target2.owner,disputed,state(2))).status,'disputed');
 }finally{f.sql.close();target.sql.close();target2.sql.close();}
});
