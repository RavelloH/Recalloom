import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {reclassifyMemoryIdentity,repairLegacyArchive,confirmMemoryEvidence,readMemoryEntry,registerMemorySource,commitMemoryMutation,findMemoryAt} from '../src/memory/store.js';
import {registerKeyAlias,memoryEntryHistory,restoreMemoryEntry} from '../src/memory/manage.js';
import {recordAgentMemory} from '../src/memory/mcp-operations.js';
import {runGroupedOperation} from '../src/mcp.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';
const actor='grant:test',scopes=['memory:read','memory:write'];
const token=(grant='new')=>({userId:'owner',token:'owner:'+grant+':test',scope:scopes});
const args=(revision:number,patch:Record<string,unknown>={})=>({requestId:'identity-test-001',expectedStateRevision:revision,subjectId:'Atlas',attributeKey:'RAM',qualifierKey:null,cardinality:'single',reason:'Organize identity',...patch});
async function create(f:ReturnType<typeof memoryFixture>,name:string,opts:Record<string,unknown>={}){
 await f.source('source-'+name,name+' statement');
 return (await f.create('mutation-'+name,'source-'+name,name+' statement',{title:name,subjectId:name,attributeKey:'detail',cardinality:'none',...opts})).items[0]!.id;
}
const generation=(f:ReturnType<typeof memoryFixture>,id:string)=>f.sql.prepare('SELECT generation FROM memory_index_jobs WHERE entry_id=?').get(id)?.generation;
test('identity preview resolves aliases, preserves evidence and reindexes only subject changes; no duplicate active identity',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2),old=await oauthMemoryAccess(f.env,token('old'),actor,true);
  const id=await create(f,'One'),second=await create(f,'Two');
  await registerKeyAlias(f.env,f.owner,{kind:'subject',alias:'atlas',canonical:'atlas_pc'});
  await assert.rejects(reclassifyMemoryIdentity(f.env,old,id,args(1)),err('MEMORY_RECONSENT_REQUIRED'));
  const before=generation(f,id),p=await reclassifyMemoryIdentity(f.env,a,id,args(1)) as any;
  assert.equal(p.subjectId,'atlas_pc');assert.equal(p.attributeKey,'ram');assert.deepEqual(p.conflicts,[]);
  await assert.rejects(reclassifyMemoryIdentity(f.env,a,id,{...args(1),dryRun:false}),err('PREVIEW_REQUIRED'));
  const request={...args(1),dryRun:false,previewToken:p.previewToken};
  const result=await reclassifyMemoryIdentity(f.env,a,id,request);
  assert.deepEqual(await reclassifyMemoryIdentity(f.env,a,id,request),result);
  const row=await readMemoryEntry(f.env,a,id);
  assert.equal(row.subject_id,'atlas_pc');assert.equal(row.cardinality,'single');assert.equal(row.body_revision,1);assert.equal(row.freshness,'verified');
  assert.equal(generation(f,id),Number(before)+1);
  assert.equal((await memoryEntryHistory(f.env,a,id)).revisions[0]?.evidence[0]?.basis,'user-stated');
  const conflict=await reclassifyMemoryIdentity(f.env,a,second,args(1,{requestId:'identity-test-002'})) as any;
  assert.equal(conflict.conflicts[0].id,id);
  await assert.rejects(reclassifyMemoryIdentity(f.env,a,second,{...args(1,{requestId:'identity-test-002'}),dryRun:false,previewToken:conflict.previewToken}),err('IDENTITY_CONFLICT'));
  const demote=args(2,{requestId:'identity-test-003',subjectId:'atlas_pc',cardinality:'multi'});
  const dp=await reclassifyMemoryIdentity(f.env,a,id,demote) as any;
  await reclassifyMemoryIdentity(f.env,a,id,{...demote,dryRun:false,previewToken:dp.previewToken});
  assert.equal((await readMemoryEntry(f.env,a,id)).identity_key,null);assert.equal(generation(f,id),Number(before)+1);
 }finally{f.sql.close();}
});
test('identity changes reject historical timelines and alias races, and detect historical interval overlaps',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2);
  const range={start:{kind:'known',at:'2025-01-01T00:00:00.000Z'},end:{kind:'known',at:'2025-02-01T00:00:00.000Z'},precision:'day'};
  const historical=await create(f,'History',{subjectId:'atlas',attributeKey:'ram',cardinality:'single',historical:true,time:range});
  const id=await create(f,'Candidate',{time:range});
  const p=await reclassifyMemoryIdentity(f.env,a,id,args(1)) as any;
  assert.equal(p.historicalConflicts[0].id,historical);
  await assert.rejects(reclassifyMemoryIdentity(f.env,a,id,{...args(1),dryRun:false,previewToken:p.previewToken}),err('HISTORY_CONFLICT'));
  const free=args(1,{subjectId:'Free',requestId:'identity-test-free'});
  const fp=await reclassifyMemoryIdentity(f.env,a,id,free) as any;
  f.onWriteBatch(()=>f.sql.prepare("INSERT INTO memory_key_aliases(scope_id,kind,alias,canonical,created_at) VALUES('owner','subject','free','other','t')").run());
  await assert.rejects(reclassifyMemoryIdentity(f.env,a,id,{...free,dryRun:false,previewToken:fp.previewToken}),err('STALE_REVISION'));
  assert.equal((await readMemoryEntry(f.env,a,id)).state_revision,1);
  await assert.rejects(reclassifyMemoryIdentity(f.env,a,id,{...free,dryRun:false,previewToken:fp.previewToken}),err('PREVIEW_CHANGED'));
  const active=await create(f,'Timeline',{subjectId:'lumen',attributeKey:'ram',cardinality:'single',time:range});
  await f.source('new-value','New value');
  await commitMemoryMutation(f.env,f.owner,{mutationId:'new-value',operations:[{op:'supersede',targetId:active,expectedStateRevision:1,content:'New value',reason:'Changed',sourceIds:['new-value'],time:{start:{kind:'known',at:'2025-02-01T00:00:00.000Z'},end:{kind:'unbounded'},precision:'day'}}]});
  await assert.rejects(reclassifyMemoryIdentity(f.env,a,active,args(2)),err('IDENTITY_HISTORY_REQUIRES_REVIEW'));
  assert.equal((await findMemoryAt(f.env,a,'lumen','ram','2025-01-15T00:00:00.000Z'))[0]?.content,'Timeline statement');
 }finally{f.sql.close();}
});
test('legacy unknown archive repairs only to disputed and needs_review, retains evidence and history',async()=>{
 const f=memoryFixture();
 try{
  const id=await create(f,'Legacy',{normativeForce:'must'});
  f.sql.prepare("UPDATE memory_entries SET status='withdrawn',archived_from=NULL,state_revision=2 WHERE id=?").run(id);
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2);
  await assert.rejects(restoreMemoryEntry(f.env,a,id,{expectedStateRevision:2,reason:'Review'}),err('ARCHIVE_STATUS_UNKNOWN'));
  const input={requestId:'repair-test-001',expectedStateRevision:2,reason:'Unknown original status'};
  const result=await repairLegacyArchive(f.env,a,id,input);
  assert.deepEqual(await repairLegacyArchive(f.env,a,id,input),result);
  const row=await readMemoryEntry(f.env,a,id);
  assert.equal(row.status,'disputed');assert.equal(row.freshness,'needs_review');assert.equal(row.normative_force,'none');
  assert.equal(row.body_revision,1);assert.equal(row.semantic_revision,2);
  const history=await memoryEntryHistory(f.env,a,id);
  assert.equal(history.revisions[0]?.disposition,'disputed');assert.equal(history.revisions[0]?.evidence[0]?.basis,'user-stated');
  assert.equal(history.revisions[1]?.content,'Legacy statement');
 }finally{f.sql.close();}
});
test('stored user evidence confirmation rejects weak, unrelated and cross-client sources; preserves body and index',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2),old=await oauthMemoryAccess(f.env,token('old'),actor,true);
  const result=await recordAgentMemory(f.env,a,{requestId:'record-confirm-001',type:'fact',title:'Quartz',content:'Quartz is stable',reason:'Report'});
  const id=result.items[0]!.id,gen=generation(f,id);
  const input={requestId:'confirm-test-001',expectedStateRevision:1,sourceId:'user-match',reason:'User statement matches'};
  await assert.rejects(confirmMemoryEvidence(f.env,old,id,input),err('MEMORY_RECONSENT_REQUIRED'));
  await registerMemorySource(f.env,a,{id:'wrong',sourceKind:'interaction',basis:'user-stated',content:'Great, continue'});
  await registerMemorySource(f.env,a,{id:'weak',sourceKind:'interaction',basis:'assistant-reported',content:'Quartz is stable'});
  await f.source('other-client','Quartz is stable');
  for(const sourceId of ['wrong','weak','other-client','absent'])await assert.rejects(confirmMemoryEvidence(f.env,a,id,{...input,sourceId}),err('EVIDENCE_REQUIRED'));
  await assert.rejects(reclassifyMemoryIdentity(f.env,a,id,args(1)),err('EVIDENCE_REQUIRED'));
  await registerMemorySource(f.env,a,{id:'user-match',sourceKind:'interaction',basis:'user-stated',content:'Quartz is stable'});
  const confirmed=await confirmMemoryEvidence(f.env,a,id,input);
  assert.deepEqual(await confirmMemoryEvidence(f.env,a,id,input),confirmed);
  const row=await readMemoryEntry(f.env,a,id);
  assert.equal(row.freshness,'verified');assert.equal(row.body_revision,1);assert.equal(row.normative_force,'none');assert.equal(generation(f,id),gen);
  assert.equal((await memoryEntryHistory(f.env,a,id)).revisions[0]?.snapshot.evidence,'client-attested-user-source');
 }finally{f.sql.close();}
});
test('MCP and Provider expose identity and repair through shared management registry',async()=>{
 const f=memoryFixture();
 try{
  const id=await create(f,'Proxy'),ctx={memory:(w:boolean)=>oauthMemoryAccess(f.env,token(),actor,w,2)};
  const p=await runGroupedOperation(f.env,scopes,actor,'memory_manage',{operation:'memory_identity',args:{id:id.slice(0,8),...args(1)}},ctx);
  assert.equal(p.ok,true);
  f.sql.prepare("UPDATE memory_entries SET status='withdrawn',archived_from=NULL,state_revision=2 WHERE id=?").run(id);
  const response=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/memory/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation:'memory_archive_repair',args:{id:id.slice(0,8),requestId:'repair-proxy-001',expectedStateRevision:2,reason:'Review unknown'}})}),f.env,token(),actor,undefined,2);
  const body=await response.json() as any;assert.equal(body.result.items[0].stateRevision,3);
 }finally{f.sql.close();}
});
