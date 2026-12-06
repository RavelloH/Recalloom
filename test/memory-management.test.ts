import test from 'node:test';
import assert from 'node:assert/strict';
import {commitMemoryMutation,readMemoryEntry,registerMemorySource,type MemoryAccess} from '../src/memory/store.js';
import {listMemoryEntries,memoryEntryHistory,memoryEntryEvidence,withdrawMemoryEntry,restoreMemoryEntry,forgetMemoryEntry,registerKeyAlias} from '../src/memory/manage.js';
import {effectiveNormativeForce,normalizeKey,memoryPlanSchema} from '../src/memory/model.js';
import {memoryFixture as fixture,memoryErr as err} from './memory-fixture.js';

test('identity keys are normalized before hashing, so formatting drift cannot create two current values',async()=>{
 assert.equal(normalizeKey(' Package-Manager '),'package_manager');
 assert.equal(normalizeKey('Package Manager'),'package_manager');
 assert.equal(normalizeKey('包管理器'),'包管理器');
 const f=fixture();await f.source('s1','uses pnpm');await f.source('s2','uses npm');
 await f.create('m1','s1','Atlas uses pnpm',{subjectId:'Atlas',attributeKey:'Package Manager'});
 await assert.rejects(f.create('m2','s2','Atlas uses npm',{subjectId:'atlas',attributeKey:'package-manager'}),err('IDENTITY_CONFLICT'));
 assert.equal(f.sql.prepare('SELECT attribute_key k FROM memory_entries').get()!.k,'package_manager');
 f.sql.close();
});
test('registered aliases resolve to the canonical key, and alias chains are flattened',async()=>{
 const f=fixture();await f.source('s1','uses pnpm');await f.source('s2','uses npm');
 await f.create('m1','s1','Atlas uses pnpm',{attributeKey:'package_manager'});
 await registerKeyAlias(f.env,f.owner,{kind:'attribute',alias:'pkg-manager',canonical:'package_manager'});
 await assert.rejects(f.create('m2','s2','Atlas uses npm',{attributeKey:'PKG manager'}),err('IDENTITY_CONFLICT'));
 // A later alias for the alias points straight at the canonical key.
 await registerKeyAlias(f.env,f.owner,{kind:'attribute',alias:'pm',canonical:'pkg_manager'});
 assert.equal(f.sql.prepare("SELECT canonical c FROM memory_key_aliases WHERE alias='pm'").get()!.c,'package_manager');
 await assert.rejects(registerKeyAlias(f.env,f.owner,{kind:'attribute',alias:'package_manager',canonical:'pm'}),err('ALIAS_CYCLE'));
 // Aliases are scope-local.
 await f.source('s3','other uses npm','user-stated',f.other);
 await f.create('m3','s3','Atlas uses npm',{attributeKey:'pkg-manager'},f.other);
 assert.equal(f.sql.prepare("SELECT attribute_key k FROM memory_entries WHERE scope_id='other'").get()!.k,'pkg_manager');
 f.sql.close();
});
test('prohibitions reach the constraint channel even when mislabelled, without false friends',()=>{
 assert.equal(effectiveNormativeForce('preference','none','部署','不要直接部署到生产环境'),'should');
 assert.equal(effectiveNormativeForce('decision','prefer','Release','Never push to main without review'),'should');
 assert.equal(effectiveNormativeForce('fact','none','Atlas','别再用旧的 API'),'should');
 assert.equal(effectiveNormativeForce('fact','none','Atlas','这个任务不要求联网'),'none');
 assert.equal(effectiveNormativeForce('fact','none','Atlas','我们不得不重启服务'),'none');
 assert.equal(effectiveNormativeForce('fact','none','Atlas','它和别人的方案有区别，特别是缓存'),'none');
 assert.equal(effectiveNormativeForce('episode','none','事件','用户说不要部署'),'none');
 assert.equal(effectiveNormativeForce('constraint','must_not','部署','不要部署'),'must_not');
});
test('normative force is stored, versioned, and recomputed when a change introduces a prohibition',async()=>{
 const f=fixture();await f.source('s1','prefers small PRs');
 const id=(await f.create('m1','s1','Prefers small PRs',{type:'preference',subjectId:undefined,attributeKey:undefined,cardinality:'none'})).items[0]!.id;
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).normative_force,'none');
 await f.source('s2','actually: never merge without review','user-corrected');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'m2',operations:[{op:'refine',targetId:id,expectedStateRevision:1,sourceIds:['s2'],
  content:'Prefers small PRs and never merges without review',reason:'added rule'}]});
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).normative_force,'should');
 const history=await memoryEntryHistory(f.env,f.owner,id);
 assert.deepEqual(history.revisions.map(r=>[r.semanticRevision,r.snapshot.normativeForce,r.disposition]),[[2,'should','current'],[1,'none','refined']]);
 assert.equal(memoryPlanSchema.safeParse({mutationId:'x',operations:[{op:'reinforce',targetId:id,expectedStateRevision:2,sourceIds:['s2'],normativeForce:'must'}]}).success,false);
 f.sql.close();
});
test('revoking one OAuth grant fences only that grant, mid-flight included',async()=>{
 const f=fixture();
 const grant=(id:string):MemoryAccess=>({scopeId:'owner',scopeEpoch:1,actorId:'agent-'+id,grantId:id});
 for(const id of ['g1','g2'])f.sql.prepare("INSERT INTO memory_grants(scope_id,grant_id,actor_id,capabilities,created_at,last_seen_at) VALUES('owner',?,?,'[]','t','t')").run(id,'agent-'+id);
 await registerMemorySource(f.env,grant('g1'),{id:'s1',sourceKind:'interaction',basis:'user-stated',content:'Atlas 8GB'});
 await registerMemorySource(f.env,grant('g2'),{id:'s2',sourceKind:'interaction',basis:'user-stated',content:'Orion 4GB'});
 f.onBatch(()=>{f.sql.prepare("UPDATE memory_grants SET revoked_at='now' WHERE grant_id='g1'").run();});
 await assert.rejects(f.create('m1','s1',undefined,{},grant('g1')),err('MEMORY_ACCESS_REVOKED'));
 assert.equal(f.count('memory_entries'),0);
 await f.create('m2','s2','Orion RAM is 4GB',{subjectId:'orion'},grant('g2'));
 await assert.rejects(readMemoryEntry(f.env,grant('g1'),'anything'),err('MEMORY_ACCESS_REVOKED'));
 await assert.rejects(registerMemorySource(f.env,grant('unknown'),{id:'s3',sourceKind:'interaction',basis:'user-stated',content:'x'}),err('MEMORY_ACCESS_REVOKED'));
 f.sql.close();
});
test('withdrawal is owner-only, hides the entry everywhere agents read, and restore re-checks identity',async()=>{
 const f=fixture();await f.source('s1','Atlas 8GB');await f.source('s2','Atlas 16GB');
 const id=(await f.create('m1','s1')).items[0]!.id;
 const agent:MemoryAccess={scopeId:'owner',scopeEpoch:1,actorId:'agent',grantId:'g'};
 f.sql.prepare("INSERT INTO memory_grants(scope_id,grant_id,actor_id,capabilities,created_at,last_seen_at) VALUES('owner','g','agent','[]','t','t')").run();
 await assert.rejects(withdrawMemoryEntry(f.env,agent,id,{expectedStateRevision:1,reason:'x'}),err('OWNER_REQUIRED'));
 await assert.rejects(withdrawMemoryEntry(f.env,f.owner,id,{expectedStateRevision:9,reason:'x'}),err('STALE_REVISION'));
 assert.deepEqual(await withdrawMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,reason:'wrong'}),{id,status:'withdrawn',stateRevision:2});
 await assert.rejects(readMemoryEntry(f.env,f.owner,id),err('MEMORY_NOT_FOUND'));
 await assert.rejects(memoryEntryHistory(f.env,agent,id),err('MEMORY_NOT_FOUND'));
 assert.equal((await listMemoryEntries(f.env,f.owner,{})).items.length,0);
 assert.equal((await listMemoryEntries(f.env,f.owner,{status:'withdrawn'})).items.length,1);
 await assert.rejects(listMemoryEntries(f.env,agent,{status:'all'}),err('OWNER_REQUIRED'));
 // A new current value takes the identity while the old one is withdrawn; restoring the old one must not create two truths.
 await f.create('m2','s2','Atlas RAM is 16GB');
 await assert.rejects(restoreMemoryEntry(f.env,f.owner,id,{expectedStateRevision:2,reason:'undo'}),err('IDENTITY_CONFLICT'));
 assert.equal(f.sql.prepare('SELECT status FROM memory_entries WHERE id=?').get(id)!.status,'withdrawn');
 assert.deepEqual((await memoryEntryHistory(f.env,f.owner,id)).events.map(e=>e.kind),['withdraw']);
 f.sql.close();
});
test('forgetting is previewed, permanent, keeps shared sources, and blocks source resurrection',async()=>{
 const f=fixture();await f.source('private','Secret diagnosis details');await f.source('shared','User mentioned Atlas and a diagnosis');
 const id=(await f.create('m1','private','Private medical fact',{subjectId:'user',attributeKey:'health',sourceIds:['private','shared']})).items[0]!.id;
 const keep=(await f.create('m2','shared','Atlas exists',{subjectId:'atlas',attributeKey:'exists'})).items[0]!.id;
 const preview=await forgetMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,confirm:'FORGET'});
 assert.equal(preview.dryRun,true);assert.equal(preview.exclusiveSources,1);assert.equal(preview.sharedSourcesKept,1);
 assert.equal(f.count('memory_entries'),2);
 await assert.rejects(forgetMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,confirm:'yes',dryRun:false}));
 await forgetMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 for(const table of ['memory_entries','memory_revisions','memory_assertions','memory_evidence'])
  assert.equal(f.count(table,(table==='memory_entries'?'id':'entry_id')+`='${id}'`),0,table);
 assert.equal(f.count('memory_sources',"id='private'"),0);
 assert.equal(f.count('memory_sources',"id='shared'"),1);
 assert.equal((await readMemoryEntry(f.env,f.owner,keep)).content,'Atlas exists');
 await assert.rejects(f.source('private','Secret diagnosis details'),err('SOURCE_FORGOTTEN'));
 await assert.rejects(memoryEntryHistory(f.env,f.owner,id),err('MEMORY_NOT_FOUND'));
 // Nothing that survives contains the forgotten body or title.
 const dump=JSON.stringify(['memory_events','memory_tombstones','memory_mutations','memory_sources'].map(t=>f.sql.prepare('SELECT * FROM '+t).all()));
 assert.equal(/Secret diagnosis|Private medical/.test(dump),false);
 f.sql.close();
});
test('owner listing pages by recency with literal query, type and force filters',async()=>{
 const f=fixture();await f.source('s','evidence');
 for(let i=0;i<5;i++)await f.create('m'+i,'s','Body number '+i+(i===3?' 100%_match':''),{subjectId:'item'+i,type:i%2?'preference':'fact'});
 const first=await listMemoryEntries(f.env,f.owner,{limit:2});
 const second=await listMemoryEntries(f.env,f.owner,{limit:2,cursor:first.page.nextCursor!});
 const third=await listMemoryEntries(f.env,f.owner,{limit:2,cursor:second.page.nextCursor!});
 const ids=[...first.items,...second.items,...third.items].map(x=>x.id);
 assert.equal(new Set(ids).size,5);assert.equal(third.page.hasMore,false);
 assert.equal((await listMemoryEntries(f.env,f.owner,{query:'100%_'})).items.length,1);
 assert.equal((await listMemoryEntries(f.env,f.owner,{query:'r%'})).items.length,0);
 assert.equal((await listMemoryEntries(f.env,f.owner,{type:'preference'})).items.length,2);
 await assert.rejects(listMemoryEntries(f.env,f.owner,{cursor:'garbage'}),err('INVALID_CURSOR'));
 f.sql.close();
});

test('formation reason and original evidence are version-bound and owner-only, with no history body leak',async()=>{
 const f=fixture();
 await f.source('s1','User explicitly said the server uses 8GB.');
 await f.source('s2','Unrelated private source.');
 const id=(await f.create('m1','s1','Atlas has 8GB',{reason:'Useful for deployment sizing'})).items[0]!.id;
 const other=(await f.create('m2','s2','Other project',{subjectId:'orion'})).items[0]!.id;
 const h=await memoryEntryHistory(f.env,f.owner,id);
 assert.equal(h.revisions[0]!.reason,'Useful for deployment sizing');
 assert.ok(!JSON.stringify(h).includes('User explicitly said'));
 assert.equal((await memoryEntryEvidence(f.env,f.owner,id,1,'s1')).content,'User explicitly said the server uses 8GB.');
 await assert.rejects(memoryEntryEvidence(f.env,f.owner,id,1,'s2'),err('MEMORY_NOT_FOUND'));
 await assert.rejects(memoryEntryEvidence(f.env,f.owner,other,1,'s1'),err('MEMORY_NOT_FOUND'));
 await assert.rejects(memoryEntryEvidence(f.env,f.owner,id,2,'s1'),err('MEMORY_NOT_FOUND'));
 await assert.rejects(memoryEntryEvidence(f.env,f.other,id,1,'s1'),err('MEMORY_NOT_FOUND'));
 await assert.rejects(memoryEntryEvidence(f.env,{...f.owner,grantId:'g'},id,1,'s1'),err('OWNER_REQUIRED'));
 await forgetMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 await assert.rejects(memoryEntryEvidence(f.env,f.owner,id,1,'s1'),err('MEMORY_NOT_FOUND'));
 f.sql.close();
});
