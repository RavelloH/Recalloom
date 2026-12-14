import test from 'node:test';
import assert from 'node:assert/strict';
import {commitMemoryMutation,readMemoryEntry,type MemoryAccess} from '../src/memory/store.js';
import {memoryEntryHistory,withdrawMemoryEntry,forgetMemoryEntry,registerKeyAlias} from '../src/memory/manage.js';
import {exportMemorySnapshot,importMemorySnapshot} from '../src/memory/snapshot.js';
import {normalizeDayRange} from '../src/memory/time.js';
import {memoryFixture as fixture,memoryErr as err} from './memory-fixture.js';

async function populated(){
 const f=fixture();
 await f.source('s1','Atlas 8GB');await f.source('s2','Atlas upgraded to 16GB');await f.source('s3','Prefers pnpm');await f.source('s4','secret thing');
 const atlas=(await f.create('m1','s1',undefined,{time:normalizeDayRange('2026-10-01','2026-11-30','UTC')})).items[0]!.id;
 await commitMemoryMutation(f.env,f.owner,{mutationId:'m2',operations:[{op:'supersede',targetId:atlas,expectedStateRevision:1,content:'Atlas RAM is 16GB',reason:'upgrade',sourceIds:['s2'],
  time:{start:{kind:'known',at:'2026-12-01T00:00:00.000Z'},end:{kind:'unbounded'},precision:'day'}}]});
 const pref=(await f.create('m3','s3','不要用 npm，用 pnpm',{type:'preference',subjectId:'user',attributeKey:'package_manager'})).items[0]!.id;
 await withdrawMemoryEntry(f.env,f.owner,pref,{expectedStateRevision:1,reason:'hide'});
 const secret=(await f.create('m4','s4','Secret',{subjectId:'user',attributeKey:'secret'})).items[0]!.id;
 await registerKeyAlias(f.env,f.owner,{kind:'attribute',alias:'pkg',canonical:'package_manager'});
 return {f,atlas,pref,secret};
}
const tableDump=(f:ReturnType<typeof fixture>,table:string)=>f.sql.prepare(`SELECT * FROM ${table} ORDER BY 1,2,3`).all().map(r=>({...r}));

test('restore drill: export then import into an empty instance reproduces entries, history and hashes',async()=>{
 const {f,atlas,pref,secret}=await populated();
 await forgetMemoryEntry(f.env,f.owner,secret,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 const snapshot=await exportMemorySnapshot(f.env,f.owner);
 assert.equal(snapshot.format,'recalloom-memory-snapshot-v3');
 assert.equal(snapshot.watermark.entries,2);
 assert.doesNotMatch(JSON.stringify(snapshot),/secret thing|"Secret"/,'forgotten content is not exported');
 const target=fixture();
 const preview=await importMemorySnapshot(target.env,target.owner,snapshot);
 assert.equal(preview.dryRun,true);assert.equal(preview.entries,2);assert.equal(preview.conflictCount,0);
 assert.equal(target.count('memory_entries'),0,'preview writes nothing');
 await importMemorySnapshot(target.env,target.owner,snapshot,false);
 for(const table of ['memory_entries','memory_revisions','memory_assertions','memory_sources','memory_evidence','memory_key_aliases','memory_tombstones','memory_mutations'])
  assert.deepEqual(tableDump(target,table),tableDump(f,table),table);
 assert.equal((await readMemoryEntry(target.env,target.owner,atlas)).content,'Atlas RAM is 16GB');
 const history=await memoryEntryHistory(target.env,target.owner,atlas);
 assert.deepEqual(history.revisions.map(r=>[r.content,r.disposition]),[['Atlas RAM is 16GB','current'],['Atlas RAM is 8GB','valid_history']]);
 assert.equal(target.sql.prepare('SELECT status FROM memory_entries WHERE id=?').get(pref)!.status,'withdrawn');
 // The forgotten source tombstone travels with the backup.
 await assert.rejects(target.source('s4','secret thing'),err('SOURCE_FORGOTTEN'));
 // Re-importing the same snapshot is a no-op.
 const again=await importMemorySnapshot(target.env,target.owner,snapshot,false);
 assert.equal(again.entries,0);assert.equal(again.skippedIdentical,2);
 f.sql.close();target.sql.close();
});
test('an older backup never resurrects what was forgotten after it was taken',async()=>{
 const {f,secret}=await populated();
 const before=await exportMemorySnapshot(f.env,f.owner);
 await forgetMemoryEntry(f.env,f.owner,secret,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 const preview=await importMemorySnapshot(f.env,f.owner,before);
 assert.deepEqual(preview.skippedForgotten,{entries:1,sources:1});
 assert.equal(preview.entries,0);assert.equal(preview.conflictCount,0);
 await importMemorySnapshot(f.env,f.owner,before,false);
 assert.equal(f.count('memory_entries',`id='${secret}'`),0);
 assert.equal(f.count('memory_sources',"id='s4'"),0);
 f.sql.close();
});
test('tampering and malformed bundles are rejected before touching the database',async()=>{
 const {f}=await populated();
 const snapshot=await exportMemorySnapshot(f.env,f.owner);
 const target=fixture();
 const edited=structuredClone(snapshot);edited.data.revisions[0]!.content='forged';
 await assert.rejects(importMemorySnapshot(target.env,target.owner,edited),err('SNAPSHOT_HASH_MISMATCH'));
 // A consistent re-hash still fails content verification.
 const {sha256}=await import('../src/version.js');
 edited.sha256=await sha256(JSON.stringify(edited.data));
 await assert.rejects(importMemorySnapshot(target.env,target.owner,edited),err('SNAPSHOT_INVALID'));
 const dangling=structuredClone(snapshot);dangling.data.sources=[];dangling.sha256=await sha256(JSON.stringify(dangling.data));
 await assert.rejects(importMemorySnapshot(target.env,target.owner,dangling),err('SNAPSHOT_INVALID'));
 await assert.rejects(importMemorySnapshot(target.env,target.owner,{format:'recalloom-snapshot-v5'}),err('SNAPSHOT_INVALID'));
 assert.equal(target.count('memory_entries'),0);
 f.sql.close();target.sql.close();
});
test('collisions abort the whole import; agents cannot export or import',async()=>{
 const {f,atlas}=await populated();
 const snapshot=await exportMemorySnapshot(f.env,f.owner);
 // Local change after the backup: same ID, different state.
 await f.source('s9','confirmed again');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'m9',operations:[{op:'reinforce',targetId:atlas,expectedStateRevision:2,sourceIds:['s9']}]});
 const preview=await importMemorySnapshot(f.env,f.owner,snapshot);
 assert.deepEqual(preview.conflicts,[{kind:'entry',id:atlas}]);
 await assert.rejects(importMemorySnapshot(f.env,f.owner,snapshot,false),err('SNAPSHOT_CONFLICT'));
 // An identity collision with a different live entry is also refused.
 const target=fixture();await target.source('x','Atlas 32GB');await target.create('mx','x','Atlas RAM is 32GB');
 assert.ok((await importMemorySnapshot(target.env,target.owner,snapshot)).conflicts.some(c=>c.kind==='identity'));
 const agent:MemoryAccess={scopeId:'owner',scopeEpoch:1,actorId:'agent',grantId:'g'};
 f.sql.prepare("INSERT INTO memory_grants(scope_id,grant_id,actor_id,capabilities,created_at,last_seen_at) VALUES('owner','g','agent','[]','t','t')").run();
 await assert.rejects(exportMemorySnapshot(f.env,agent),err('OWNER_REQUIRED'));
 await assert.rejects(importMemorySnapshot(f.env,agent,snapshot),err('OWNER_REQUIRED'));
 f.sql.close();target.sql.close();
});

test('incoming tombstones cannot coexist with live target rows or live bundle rows',async()=>{
 const {f,secret}=await populated(),target=fixture(),race=fixture();
 try{
  const before=await exportMemorySnapshot(f.env,f.owner);
  await importMemorySnapshot(target.env,target.owner,before,false);
  await forgetMemoryEntry(f.env,f.owner,secret,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
  const after=await exportMemorySnapshot(f.env,f.owner);
  const preview=await importMemorySnapshot(target.env,target.owner,after);
  assert.ok(preview.conflicts.some(c=>c.kind==='entry'&&c.id===secret));
  assert.ok(preview.conflicts.some(c=>c.kind==='source'&&c.id==='s4'));
  await assert.rejects(importMemorySnapshot(target.env,target.owner,after,false),err('SNAPSHOT_CONFLICT'));
  assert.equal(target.count('memory_tombstones',"id='"+secret+"'"),0);
  assert.equal((await readMemoryEntry(target.env,target.owner,secret)).content,'Secret');
  const inconsistent=structuredClone(before);
  inconsistent.data.tombstones.push(...after.data.tombstones);
  const {sha256}=await import('../src/version.js');
  inconsistent.sha256=await sha256(JSON.stringify(inconsistent.data));
  await assert.rejects(importMemorySnapshot(race.env,race.owner,inconsistent),err('SNAPSHOT_INVALID'));
  // Simulate a source being created after the preview but before the write transaction.
  race.onBatch(()=>race.sql.prepare("INSERT INTO memory_sources(scope_id,id,actor_id,source_kind,basis,content,content_sha256,recorded_at) VALUES('owner','s4','test','manual','user-stated','race',?,'t')").run('a'.repeat(64)));
  await assert.rejects(importMemorySnapshot(race.env,race.owner,after,false),err('SNAPSHOT_CHANGED'));
  assert.equal(race.count('memory_tombstones',"id='s4'"),0);
 }finally{f.sql.close();target.sql.close();race.sql.close();}
});
