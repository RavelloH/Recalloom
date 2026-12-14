import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {oauthMemoryAccess,revokeMemoryGrant} from '../src/memory/auth.js';
import {editMemoryEntry,readMemoryEntry,changeMemoryTrust} from '../src/memory/store.js';
import {recordAgentMemory} from '../src/memory/mcp-operations.js';
import {archiveMemoryEntry,forgetMemoryEntry,memoryEntryHistory} from '../src/memory/manage.js';
import {contextSearch} from '../src/memory/recall.js';
import {runGroupedOperation} from '../src/mcp.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';

const scopes=['memory:read','memory:write'],actor='grant:test';
const auth=(grant='new',scope=scopes)=>({userId:'owner',token:'owner:'+grant+':test',scope});
const input=(revision:number,changes:Record<string,unknown>,requestId='edit-test-001')=>({requestId,expectedStateRevision:revision,reason:'Organize durable memories',changes});
async function create(f:ReturnType<typeof memoryFixture>,name:string,opts:Record<string,unknown>={}){
 await f.source('src-'+name,name+' statement');
 return (await f.create('mut-'+name,'src-'+name,name+' statement',{title:name,subjectId:name,cardinality:'none',...opts})).items[0]!.id;
}
const index=(f:ReturnType<typeof memoryFixture>,id:string)=>f.sql.prepare('SELECT generation FROM memory_index_jobs WHERE entry_id=?').get(id)?.generation;
test('active metadata edits preserve evidence, support pin/review and are replay-safe',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2),old=await oauthMemoryAccess(f.env,auth('old'),actor,true);
  const id=await create(f,'Quartz',{normativeForce:'must'}),generation=index(f,id);
  const patch=input(1,{type:'preference',normativeForce:'should',corePolicy:'pinned'});
  await assert.rejects(editMemoryEntry(f.env,old,id,patch),err('MEMORY_RECONSENT_REQUIRED'));
  const edited=await editMemoryEntry(f.env,a,id,patch);
  assert.deepEqual(await editMemoryEntry(f.env,a,id,patch),edited);
  const row=await readMemoryEntry(f.env,a,id);
  assert.equal(row.freshness,'verified');assert.equal(row.core_policy,'pinned');assert.equal(row.normative_force,'should');
  assert.equal(row.type,'preference');assert.equal(row.body_revision,1);assert.equal(row.semantic_revision,2);
  assert.equal(index(f,id),generation);
  assert.equal((await memoryEntryHistory(f.env,a,id)).revisions[0]!.evidence[0]!.basis,'user-stated');
  await assert.rejects(editMemoryEntry(f.env,a,id,input(2,{normativeForce:'must'},'edit-test-002')),err('EVIDENCE_REQUIRED'));
  const recalled=await contextSearch(f.env,a,{query:'unrelated topic'},{knowledge:false});
  assert.ok(recalled.items.some(x=>x.id===id));
  await editMemoryEntry(f.env,a,id,input(2,{review:true},'edit-test-003'));
  const review=await readMemoryEntry(f.env,a,id);
  assert.equal(review.freshness,'needs_review');assert.equal(review.core_policy,'none');assert.equal(review.normative_force,'none');
  assert.equal(index(f,id),generation);
  await assert.rejects(editMemoryEntry(f.env,a,id,input(3,{corePolicy:'pinned'},'edit-test-004')),err('EVIDENCE_REQUIRED'));
  await assert.rejects(editMemoryEntry(f.env,a,id,input(1,{corePolicy:'relevant'},'edit-test-005')),err('STALE_REVISION'));
 }finally{f.sql.close();}
});
test('semantic active edits use weak attributed sources, preserve old revision and reindex changed content',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2);
  const id=await create(f,'Amber'),oldIndex=index(f,id);
  const patch={...input(1,{content:'Amber revised statement'},'edit-text-001'),kind:'refine'};
  const changed=await editMemoryEntry(f.env,a,id,patch);
  assert.equal(changed.items[0]!.bodyRevision,2);
  const row=await readMemoryEntry(f.env,a,id);
  assert.equal(row.content,'Amber revised statement');assert.equal(row.freshness,'unverified');
  assert.equal(row.normative_force,'none');assert.equal(index(f,id),Number(oldIndex)+1);
  const history=await memoryEntryHistory(f.env,a,id);
  assert.equal(history.revisions[0]!.evidence[0]!.basis,'assistant-reported');
  assert.equal(history.revisions[1]!.snapshot.freshness,'verified');
  assert.equal(history.revisions[1]!.content,'Amber statement');
  assert.deepEqual(await editMemoryEntry(f.env,a,id,patch),changed);
  const single=await create(f,'Single',{cardinality:'single'});
  await assert.rejects(editMemoryEntry(f.env,a,single,{...input(1,{content:'new'},'edit-text-002'),kind:'correct'}),err('EVIDENCE_REQUIRED'));
  await assert.rejects(editMemoryEntry(f.env,a,id,input(2,{content:'no kind'},'edit-text-003')),err('INVALID_ARGUMENT'));
 }finally{f.sql.close();}
});
test('renewed Agent deletion requires archived target and bound preview; shared-source changes invalidate preview',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,auth(),actor,true,2),old=await oauthMemoryAccess(f.env,auth('old'),actor,true);
  const id=await create(f,'Delete'),keep=await create(f,'Keep');
  const dry={expectedStateRevision:1,confirm:'FORGET'};
  await assert.rejects(forgetMemoryEntry(f.env,old,id,dry),err('MEMORY_RECONSENT_REQUIRED'));
  const activePreview=await forgetMemoryEntry(f.env,a,id,dry);
  await assert.rejects(forgetMemoryEntry(f.env,a,id,{...dry,dryRun:false,previewToken:activePreview.previewToken}),err('ARCHIVE_REQUIRED'));
  await archiveMemoryEntry(f.env,a,id,{expectedStateRevision:1,reason:'archive'});
  const req={expectedStateRevision:2,confirm:'FORGET'};
  const preview=await forgetMemoryEntry(f.env,a,id,req);
  assert.equal(preview.exclusiveSources,1);assert.equal(preview.sharedSourcesKept,0);
  await assert.rejects(forgetMemoryEntry(f.env,a,id,{...req,dryRun:false}),err('PREVIEW_REQUIRED'));
  const attach=()=>f.sql.prepare("INSERT INTO memory_evidence(scope_id,entry_id,semantic_revision,source_id,recorded_at) VALUES('owner',?,1,'src-Delete','t')").run(keep);
  f.onBatch(attach);
  await assert.rejects(forgetMemoryEntry(f.env,a,id,{...req,dryRun:false,previewToken:preview.previewToken}),err('STALE_REVISION'));
  assert.equal(f.count('memory_entries'),2);
  await assert.rejects(forgetMemoryEntry(f.env,a,id,{...req,dryRun:false,previewToken:preview.previewToken}),err('PREVIEW_CHANGED'));
  const fresh=await forgetMemoryEntry(f.env,a,id,req);
  assert.equal(fresh.sharedSourcesKept,1);assert.equal(fresh.exclusiveSources,0);
  const other=await oauthMemoryAccess(f.env,auth('other'),actor,true,2);
  await assert.rejects(forgetMemoryEntry(f.env,other,id,{...req,dryRun:false,previewToken:fresh.previewToken}),err('PREVIEW_CHANGED'));
  await forgetMemoryEntry(f.env,a,id,{...req,dryRun:false,previewToken:fresh.previewToken});
  assert.equal(f.count('memory_entries'),1);assert.equal(f.count('memory_sources',"id='src-Delete'"),1);
  assert.equal(f.count('memory_tombstones',"kind='entry'"),1);
 }finally{f.sql.close();}
});
test('MCP and Provider use the shared edit/delete operations with short archived IDs',async()=>{
 const f=memoryFixture();
 try{
  const id=await create(f,'Proxy'),ctx={memory:(w:boolean)=>oauthMemoryAccess(f.env,auth(),actor,w,2)};
  const edit=await runGroupedOperation(f.env,scopes,actor,'memory_manage',{operation:'memory_edit',args:{id:id.slice(0,8),...input(1,{corePolicy:'relevant'})}},ctx);
  assert.equal(edit.ok,true);
  await archiveMemoryEntry(f.env,await ctx.memory(true),id,{expectedStateRevision:2,reason:'archive'});
  const call=async(operation:string,args:unknown,version?:number)=>{
   const response=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/memory/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation,args})}),f.env,auth('provider'),actor,undefined,version);
   return await response.json() as any;
  };
  const args={id:id.slice(0,8),expectedStateRevision:3,confirm:'FORGET'};
  const preview=await call('memory_forget',args,2);assert.ok(preview.result.previewToken);
  const deleted=await call('memory_forget',{...args,dryRun:false,previewToken:preview.result.previewToken},2);
  assert.equal(deleted.result.forgotten,true);assert.equal(f.count('memory_entries'),0);
 }finally{f.sql.close();}
});
