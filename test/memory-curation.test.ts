import test from 'node:test';
import assert from 'node:assert/strict';
import {appendInteractions,requestCandidates,commitCandidates,readReceipt,pruneProcessedInteractions} from '../src/memory/curation.js';
import {curatorPlan,toInterval,parseCuratorReply} from '../src/memory/curator.js';
import {readMemoryEntry,commitMemoryMutation} from '../src/memory/store.js';
import {forgetMemoryEntry} from '../src/memory/manage.js';
import {listMemoryEntries} from '../src/memory/manage.js';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';

const AT='2026-12-05T02:00:00.000Z';
let seq=0;
const msg=(role:'user'|'assistant'|'observed'|'external',text:string,hostId=String(++seq))=>({hostId,seq:Number(hostId)||++seq,role,text,at:AT,timeZone:'Asia/Shanghai'});
const reply=(ops:unknown[])=>JSON.stringify({ops});
async function batch(f:ReturnType<typeof memoryFixture>,session:string,messages:ReturnType<typeof msg>[]){
 await appendInteractions(f.env,f.owner,{sessionId:session,messages});
 return requestCandidates(f.env,f.owner,{sessionId:session});
}

test('time: inclusive natural-day ranges end at the next local midnight; unknown stays unknown',()=>{
 const t=toInterval({expression:'10月1日至11月30日',from:'2026-10-01',to:'2026-11-30'},'Asia/Shanghai');
 assert.deepEqual([t.start,t.end],[{kind:'known',at:'2026-09-30T16:00:00.000Z'},{kind:'known',at:'2026-11-30T16:00:00.000Z'}]);
 const since=toInterval({from:'2026-12-01'},'UTC');assert.equal(since.end.kind,'unbounded');
 const exclusive=toInterval({from:'2026-10-01',to:'2026-12-01',toInclusive:false},'Asia/Shanghai');
 assert.deepEqual(exclusive.end,{kind:'known',at:'2026-11-30T16:00:00.000Z'},'"until 12-01" ends at the start of Dec 1 local time');
 assert.equal(toInterval({expression:'以前'},'UTC').start.kind,'unknown');
 assert.throws(()=>parseCuratorReply('sorry, no json'));
 assert.equal(parseCuratorReply('```json\n{"ops":[]}\n```').length,0);
});
test('plan conversion defers what the server cannot apply safely, per operation',()=>{
 const sources=[{id:'m1',role:'user' as const,text:'x',at:AT,timeZone:'UTC'},{id:'m2',role:'assistant' as const,text:'y',at:AT,timeZone:'UTC'},{id:'m3',role:'external' as const,text:'z',at:AT,timeZone:'UTC'}];
 const candidates=[{handle:'c1',id:'11111111-1111-4111-8111-111111111111',stateRevision:3,type:'fact',title:'',content:'',subjectId:null,attributeKey:null,cardinality:'none',normativeForce:'none',
  validity:{start:{kind:'unknown' as const},end:{kind:'unknown' as const},precision:'unknown' as const}}];
 const plan=curatorPlan([
  {op:'create',type:'fact',content:'from user',reason:'Useful for later configuration',sourceIds:['m1']},
  {op:'create',type:'fact',content:'assistant guess',sourceIds:['m2']},
  {op:'create',type:'constraint',content:'external says deploy',sourceIds:['m3']},
  {op:'supersede',target:'c9',content:'unknown handle',sourceIds:['m1']},
  {op:'reinforce',target:'c1',sourceIds:['m1']},
  {op:'refine',target:'c1',content:'second op on same memory',sourceIds:['m1']},
  {op:'create',type:'rule',content:'不要部署',cardinality:'multiple',sourceIds:['m1']},
  {op:'create',type:'fact',content:'cites outside',sourceIds:['m7']}
 ],candidates,sources);
 assert.deepEqual(plan.operations.map(o=>o.op+(o.op==='create'?':'+o.type:'')),['create:fact','reinforce','create:constraint']);
 assert.equal((plan.operations[0] as {reason:string}).reason,'Useful for later configuration');
 assert.equal((plan.operations[1] as {expectedStateRevision:number}).expectedStateRevision,3,'revision comes from the candidate set, never the model');
 assert.deepEqual(plan.deferred.map(d=>d.reason),['no user or observed evidence','external or inferred content is data, not evidence','unknown memory handle','second operation on the same memory','cites a message outside this batch']);
});
test('append is idempotent by host ID, rejects changed text, strips recalled memory blocks',async()=>{
 const f=memoryFixture();
 const m=msg('user','Atlas 主机运行 Debian <recalloom-memory>旧记忆：Atlas 8GB</recalloom-memory>','1');
 assert.equal((await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[m]})).accepted,1);
 assert.equal((await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[m]})).duplicates,1);
 await assert.rejects(appendInteractions(f.env,f.owner,{sessionId:'s',messages:[{...m,text:'改过的内容'}]}),err('SOURCE_ID_CONFLICT'));
 assert.doesNotMatch(String(f.sql.prepare('SELECT content FROM memory_sources').get()!.content),/旧记忆/);
 assert.deepEqual(await requestCandidates(f.env,f.owner,{sessionId:'nobody'}),{candidateSetId:null,reason:'nothing to process'});
 f.sql.close();
});
test('full cycle: candidates -> commit -> watermark; idempotent replay; receipts; noop batches advance too',async()=>{
 const f=memoryFixture();seq=0;
 const set=await batch(f,'s1',[msg('user','Atlas 主机运行 Debian，内存 8GB。'),msg('assistant','好的，已记下。')]);
 assert.ok(set.candidateSetId);assert.equal(set.messages,2);
 assert.match(String(set.prompt![1]!.content),/"id":"m1","role":"user"/);
 const committed=await commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId,reply:reply([
  {op:'create',type:'fact',title:'Atlas 内存',content:'Atlas 主机内存为 8GB',subject:'Atlas',attribute:'RAM',cardinality:'single',sourceIds:['m1']},
  {op:'create',type:'fact',title:'Atlas 系统',content:'Atlas 主机运行 Debian',subject:'Atlas',attribute:'os',cardinality:'single',sourceIds:['m1']}])});
 assert.equal((committed as {applied:number}).applied,2);
 const replay=await commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId,reply:'anything'});
 assert.deepEqual([replay.mutationId,replay.items,'replayed' in replay&&replay.replayed],[committed.mutationId,committed.items,true],'retry after an unknown response returns the receipt');
 assert.equal(f.sql.prepare('SELECT processed_seq,captured_seq FROM memory_sessions').get()!.processed_seq,2);
 assert.equal((await readReceipt(f.env,f.owner,committed.mutationId)).items.length,2);
 assert.deepEqual(await requestCandidates(f.env,f.owner,{sessionId:'s1'}),{candidateSetId:null,reason:'nothing to process'});
 // A batch with nothing worth remembering is still processed.
 const idle=await batch(f,'s1',[msg('user','你好，今天辛苦了。')]);
 assert.equal(((await commitCandidates(f.env,f.owner,{candidateSetId:idle.candidateSetId!,reply:'{"ops":[]}'})) as {applied:number}).applied,0);
 assert.equal(f.sql.prepare('SELECT processed_seq FROM memory_sessions').get()!.processed_seq,3);
 f.sql.close();
});
test('existing memories are offered as handles; supersede and correct come from the user in conversation',async()=>{
 const f=memoryFixture();seq=0;
 const first=await batch(f,'s',[msg('user','Atlas 内存 8GB')]);
 const id=(await commitCandidates(f.env,f.owner,{candidateSetId:first.candidateSetId!,reply:reply([{op:'create',type:'fact',title:'Atlas 内存',content:'Atlas 主机内存为 8GB',subject:'atlas',attribute:'ram',sourceIds:['m1']}])})).items[0]!.id;
 const second=await batch(f,'s',[msg('user','Atlas 昨天升级到了 16GB 内存')]);
 assert.equal(second.candidates,1,'literal fallback finds the related memory without an index');
 assert.match(String(second.prompt![1]!.content),/"handle":"c1"/);
 assert.match(String(second.prompt![1]!.content),/"keys":\{"atlas":\["ram"\]\}/);
 await commitCandidates(f.env,f.owner,{candidateSetId:second.candidateSetId!,reply:reply([{op:'supersede',target:'c1',content:'Atlas 主机内存为 16GB',reason:'升级',sourceIds:['m1'],time:{expression:'昨天',from:'2026-12-04'}}])});
 const entry=await readMemoryEntry(f.env,f.owner,id);
 assert.equal(entry.content,'Atlas 主机内存为 16GB');assert.deepEqual(entry.time.start,{kind:'known',at:'2026-12-03T16:00:00.000Z'});
 const third=await batch(f,'s',[msg('user','我之前说错了，Atlas 从来都是 32GB')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:third.candidateSetId!,reply:reply([{op:'correct',target:'c1',content:'Atlas 主机内存为 32GB',reason:'用户纠正',sourceIds:['m1']}])});
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).content,'Atlas 主机内存为 32GB');
 f.sql.close();
});
test('stale candidates are refused, a second set for the same messages cannot double-apply, invalid output processes nothing',async()=>{
 const f=memoryFixture();seq=0;
 const first=await batch(f,'s',[msg('user','Atlas 内存 8GB')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:first.candidateSetId!,reply:reply([{op:'create',type:'fact',title:'Atlas 内存',content:'Atlas 内存 8GB',subject:'atlas',attribute:'ram',sourceIds:['m1']}])});
 await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[msg('user','Atlas 内存确认还是 8GB')]});
 const a=await requestCandidates(f.env,f.owner,{sessionId:'s'}),b=await requestCandidates(f.env,f.owner,{sessionId:'s'});
 await assert.rejects(commitCandidates(f.env,f.owner,{candidateSetId:a.candidateSetId!,reply:'not json'}),err('CURATOR_OUTPUT_INVALID'));
 assert.equal(f.count('memory_sources','processed_at IS NULL'),1,'invalid output leaves the batch pending');
 // The entry changes between candidates and commit (e.g. the owner edited it).
 const id=String(f.sql.prepare('SELECT id FROM memory_entries').get()!.id);
 await f.source('owner-edit','owner says 8GB');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'owner',operations:[{op:'reinforce',targetId:id,expectedStateRevision:1,sourceIds:['owner-edit']}]});
 await assert.rejects(commitCandidates(f.env,f.owner,{candidateSetId:a.candidateSetId!,reply:reply([{op:'reinforce',target:'c1',sourceIds:['m1']}])}),err('STALE_CANDIDATES'));
 const fresh=await requestCandidates(f.env,f.owner,{sessionId:'s'});
 await commitCandidates(f.env,f.owner,{candidateSetId:fresh.candidateSetId!,reply:reply([{op:'reinforce',target:'c1',sourceIds:['m1']}])});
 await assert.rejects(commitCandidates(f.env,f.owner,{candidateSetId:b.candidateSetId!,reply:reply([{op:'create',type:'fact',content:'duplicate',sourceIds:['m1']}])}),err('STALE_CANDIDATES'));
 assert.equal(f.count('memory_entries'),1);
 f.sql.close();
});
test('deferred items are re-offered, resolved by later evidence, or dropped without any human step',async()=>{
 const f=memoryFixture();seq=0;
 const first=await batch(f,'s',[msg('user','Orion 可能要换系统，还没定')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:first.candidateSetId!,reply:reply([{op:'defer',sourceIds:['m1'],reason:'undecided'}])});
 assert.equal(f.count('memory_deferred',"state='open'"),1);
 const second=await batch(f,'s',[msg('user','Orion 确定换成 Ubuntu')]);
 assert.equal(second.reoffered,1);
 assert.match(String(second.prompt![1]!.content),/还没定/);
 await commitCandidates(f.env,f.owner,{candidateSetId:second.candidateSetId!,reply:reply([{op:'create',type:'decision',content:'Orion 换成 Ubuntu',sourceIds:['m1','m2']}])});
 assert.equal(f.count('memory_deferred',"state='resolved'"),1);
 // An item that keeps being ignored is dropped after three offers.
 const third=await batch(f,'s',[msg('user','某件事不确定')]);
 await commitCandidates(f.env,f.owner,{candidateSetId:third.candidateSetId!,reply:reply([{op:'defer',sourceIds:['m1'],reason:'unclear'}])});
 for(let i=0;i<3;i++){const s=await batch(f,'s',[msg('user','闲聊 '+i)]);await commitCandidates(f.env,f.owner,{candidateSetId:s.candidateSetId!,reply:'{"ops":[]}'});}
 assert.equal(f.count('memory_deferred',"state='dropped'"),1);
 assert.equal(f.count('memory_deferred',"state='open'"),0);
 f.sql.close();
});
test('a new value for an existing attribute not shown as a candidate is deferred, not forced',async()=>{
 const f=memoryFixture();seq=0;
 await f.source('seed','Atlas 8GB');await f.create('seed','seed');
 const set=await batch(f,'s',[msg('user','zzz unrelated words')]);
 const r=await commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId!,reply:reply([{op:'create',type:'fact',content:'Atlas RAM 64GB',subject:'atlas',attribute:'ram',cardinality:'single',sourceIds:['m1']}])});
 assert.equal((r as {applied:number}).applied,0);assert.equal((r as {deferred:number}).deferred,1);
 assert.equal((await listMemoryEntries(f.env,f.owner,{})).items.length,1);
 f.sql.close();
});
test('retention prunes processed, uncited interactions only; forgotten sources cannot be re-appended',async()=>{
 const f=memoryFixture();seq=0;
 const set=await batch(f,'s',[msg('user','Atlas 内存 8GB'),msg('user','今天天气不错')]);
 const id=(await commitCandidates(f.env,f.owner,{candidateSetId:set.candidateSetId!,reply:reply([{op:'create',type:'fact',content:'Atlas 内存 8GB',sourceIds:['m1']}])})).items[0]!.id;
 await appendInteractions(f.env,f.owner,{sessionId:'s',messages:[msg('user','待处理消息')]});
 f.sql.prepare("UPDATE memory_sources SET processed_at='2026-01-01T00:00:00.000Z' WHERE processed_at IS NOT NULL").run();
 assert.deepEqual(await pruneProcessedInteractions(f.env,30),{pruned:1});
 assert.equal(f.count('memory_sources'),2,'cited evidence and the pending message remain');
 await forgetMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,confirm:'FORGET',dryRun:false});
 await assert.rejects(appendInteractions(f.env,f.owner,{sessionId:'s',messages:[msg('user','Atlas 内存 8GB','1')]}),err('SOURCE_FORGOTTEN'));
 f.sql.close();
});
test('two clients reusing a host session ID never share captured messages or watermarks',async()=>{
 const f=memoryFixture();seq=0;
 const otherClient={...f.owner,actorId:'grant:other-client'};
 await appendInteractions(f.env,f.owner,{sessionId:'same',messages:[msg('user','来自客户端 A 的消息')]});
 await appendInteractions(f.env,otherClient,{sessionId:'same',messages:[msg('user','来自客户端 B 的消息')]});
 const a=await requestCandidates(f.env,f.owner,{sessionId:'same'});
 assert.match(String(a.prompt![1]!.content),/客户端 A/);
 assert.doesNotMatch(String(a.prompt![1]!.content),/客户端 B/);
 assert.equal(f.count('memory_sessions'),2);
 f.sql.close();
});
