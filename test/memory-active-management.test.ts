import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {oauthMemoryAccess,revokeMemoryGrant} from '../src/memory/auth.js';
import {recordAgentMemory,commitMcpMemory} from '../src/memory/mcp-operations.js';
import {commitMemoryMutation,registerMemorySource,readMemoryEntry} from '../src/memory/store.js';
import {contextSearch} from '../src/memory/recall.js';
import {memoryEntryHistory} from '../src/memory/manage.js';
import {runTool,runGroupedOperation} from '../src/mcp.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';

const scopes=['memory:read','memory:write'];
const actor='grant:test';
const token=(grant='new',scope=scopes)=>({token:'owner:'+grant+':fixture',userId:'owner',scope});
const input={requestId:'agent-record-1',type:'fact',title:'Quartz worker',content:'Quartz worker uses a separate cache.',source:'inference',reason:'Useful for the next maintenance task'};
test('new grant can record agent-authored facts without quotes; old and read-only grants cannot',async()=>{
 const f=memoryFixture();
 try{
  const old=await oauthMemoryAccess(f.env,token('old'),actor,true);
  await assert.rejects(recordAgentMemory(f.env,old,input),err('MEMORY_RECONSENT_REQUIRED'));
  assert.equal(f.count('memory_sources'),0);
  const legacy=await commitMcpMemory(f.env,old,'create',{requestId:'old-record-1',evidenceText:'I prefer quartz',type:'preference',title:'Preference',content:'I prefer quartz',reason:'User said so'});
  assert.equal((await readMemoryEntry(f.env,old,legacy.items[0]!.id)).freshness,'verified');
  await assert.rejects(oauthMemoryAccess(f.env,token('readonly',['memory:read']),actor,true,2),err('INSUFFICIENT_SCOPE'));
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2);
  assert.equal(a.managementVersion,2);
  const created=await recordAgentMemory(f.env,a,input);
  assert.deepEqual(await recordAgentMemory(f.env,a,input),created);
  const id=created.items[0]!.id,row=await readMemoryEntry(f.env,a,id);
  assert.equal(row.freshness,'unverified');assert.equal(row.content,input.content);
  assert.equal(row.normative_force,'none');assert.equal(f.sql.prepare('SELECT last_verified_at FROM memory_entries WHERE id=?').get(id)?.last_verified_at,null);
  const history=await memoryEntryHistory(f.env,a,id);
  assert.equal(history.revisions[0]!.snapshot.writeMode,'agent');
  assert.equal(history.revisions[0]!.evidence[0]!.basis,'inferred');
  await assert.rejects(recordAgentMemory(f.env,a,{...input,content:'Changed'}),err('SOURCE_ID_CONFLICT'));
  const recalled=await contextSearch(f.env,a,{query:'Quartz worker'},{knowledge:false});
  assert.equal(recalled.items.find(x=>x.id===id)?.trust?.freshness,'unverified');
  assert.match(recalled.rendered,/\[Unverified\]/);
  await revokeMemoryGrant(f.env,'new');
  await assert.rejects(recordAgentMemory(f.env,a,{...input,requestId:'agent-record-2'}),err('MEMORY_ACCESS_REVOKED'));
 }finally{f.sql.close();}
});
test('agent source cannot bypass automatic evidence policy, single identity, or credentials',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,token(),actor,true,2);
  const op={op:'create',type:'fact',title:'fact',content:'fact',cardinality:'none',sourceIds:['weak-source']};
  await registerMemorySource(f.env,a,{id:'weak-source',sourceKind:'interaction',basis:'inferred',content:'fact'});
  await assert.rejects(commitMemoryMutation(f.env,a,{mutationId:'auto-1',operations:[op]}),err('INVALID_EVIDENCE'));
  await assert.rejects(commitMemoryMutation(f.env,a,{mutationId:'agent-1',operations:[{...op,cardinality:'single'}]},undefined,'agent-create'),err('INVALID_AGENT_MEMORY'));
  await assert.rejects(commitMemoryMutation(f.env,a,{mutationId:'agent-2',operations:[{...op,normativeForce:'must'}]},undefined,'agent-create'),err('INVALID_AGENT_MEMORY'));
  await assert.rejects(recordAgentMemory(f.env,a,{...input,content:'token: abcdef123456'}),err('INVALID_AGENT_MEMORY'));
  const malformed=await runTool(f.env,scopes,actor,'memory_record',{...input,source:'user-stated'},{memory:w=>oauthMemoryAccess(f.env,token(),actor,w,2)});
  assert.equal(malformed.ok,false);
  assert.equal(f.count('memory_entries'),0);
 }finally{f.sql.close();}
});
test('MCP group and Provider active endpoint share the same operation and consent fence',async()=>{
 const f=memoryFixture();
 try{
  const grouped=await runGroupedOperation(f.env,scopes,actor,'memory_manage',{operation:'memory_record',args:{...input,source:'observation'}},{memory:w=>oauthMemoryAccess(f.env,token(),actor,w,2)});
  assert.equal(grouped.ok,true);
  let writes=0;
  const call=async(path:string,body:unknown,version?:number,scope=scopes)=>{
   const response=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),f.env,token('provider',scope),actor,()=>writes++,version);
   return {status:response.status,body:await response.json() as any};
  };
  const old=await call('memory/call',{operation:'memory_record',args:input});
  assert.equal(old.body.error.code,'MEMORY_RECONSENT_REQUIRED');assert.equal(writes,0);
  const helpOld=await call('memory/help',{});assert.ok(!helpOld.body.operations.some((x:any)=>x.name==='memory_record'));
  const help=await call('memory/help',{},2);assert.ok(help.body.operations.some((x:any)=>x.name==='memory_record'));
  const readOnly=await call('memory/call',{operation:'memory_record',args:input},2,['memory:read']);assert.equal(readOnly.body.error.code,'INSUFFICIENT_SCOPE');
  const created=await call('memory/call',{operation:'memory_record',args:{...input,source:'external',reference:'https://example.test/docs'}},2);
  assert.equal(created.body.result.items.length,1);assert.equal(writes,1);
  const wrong=await call('memory/call',{operation:'create_record',args:{name:'no.md'}},2);
  assert.equal(wrong.body.error.code,'UNKNOWN_OPERATION');
  assert.equal(f.count('memory_entries'),2);
 }finally{f.sql.close();}
});
