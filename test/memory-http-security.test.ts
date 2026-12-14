import test from 'node:test';
import assert from 'node:assert/strict';
import {handleProviderRequest} from '../src/memory/provider-api.js';
import {memoryFixture,memoryErr as err} from './memory-fixture.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {appendInteractions,requestCandidates,commitCandidates,readReceipt} from '../src/memory/curation.js';
import {recordAgentMemory} from '../src/memory/mcp-operations.js';
import type {Env} from '../src/types.js';
const scopes=['memory:read','memory:write'];
const caller=(grant:string)=>({userId:'owner',token:'owner:'+grant+':test',scope:scopes});
const encode=(s:string)=>new TextEncoder().encode(s);
function streamRequest(path:string,parts:Uint8Array[],headers:Record<string,string>={}){
 let pulled=0;
 const body=new ReadableStream<Uint8Array>({pull(c){if(pulled===parts.length)c.close();else c.enqueue(parts[pulled++]!);}},{highWaterMark:0});
 const req=new Request('https://r.test/mcp/provider/v1/'+path,{method:'POST',headers:{'content-type':'application/json',...headers},body,duplex:'half'} as RequestInit);
 return {req,pulled:()=>pulled};
}
test('Provider enforces declared and actual byte limits before buffering the rest of a stream',async()=>{
 const call=(req:Request)=>handleProviderRequest(req,{} as Env,caller('test'),'actor',undefined,2);
 const declared=streamRequest('memory/help',[encode('{}')],{'content-length':'64001'});
 assert.equal((await call(declared.req)).status,413);assert.equal(declared.pulled(),0);
 const chunks=Array.from({length:12},()=>encode('中'.repeat(10000)));
 const oversized=streamRequest('memory/help',chunks);
 const response=await call(oversized.req);
 assert.equal(response.status,413);assert.equal((await response.json() as any).code,'PAYLOAD_TOO_LARGE');
 assert.equal(oversized.pulled(),3,'60k bytes accepted, next 30k chunk stops further reads');
 const utf8=encode('{"operation":"不存在"}');
 const split=streamRequest('memory/help',[utf8.slice(0,15),utf8.slice(15,16),utf8.slice(16)]);
 assert.equal((await call(split.req)).status,404,'split multibyte UTF-8 remains valid');
 const exact=streamRequest('memory/help',[encode('{}'+' '.repeat(63998))]);
 assert.equal((await call(exact.req)).status,200);
});
test('read and idempotent replay of receipts are fenced after a grant revocation',async()=>{
 const f=memoryFixture();
 try{
  const a=await oauthMemoryAccess(f.env,caller('legacy'),'actor',true);
  await appendInteractions(f.env,a,{sessionId:'receipt',messages:[{hostId:'1',seq:1,role:'user',text:'Synthetic note',at:'2026-01-01T00:00:00.000Z',timeZone:'UTC'}]});
  const set=await requestCandidates(f.env,a,{sessionId:'receipt'});
  const input={candidateSetId:set.candidateSetId!,reply:'{"ops":[]}'};
  const committed=await commitCandidates(f.env,a,input);
  assert.ok((await readReceipt(f.env,a,committed.mutationId)).mutationId);
  const revoke=()=>f.sql.prepare("UPDATE memory_grants SET revoked_at='now' WHERE grant_id='legacy'").run();
  f.onBatch(revoke);await assert.rejects(readReceipt(f.env,a,committed.mutationId),err('MEMORY_ACCESS_REVOKED'));
  f.sql.prepare("UPDATE memory_grants SET revoked_at=NULL WHERE grant_id='legacy'").run();
  f.onBatch(revoke);await assert.rejects(commitCandidates(f.env,a,input),err('MEMORY_ACCESS_REVOKED'));
  const renewed=await oauthMemoryAccess(f.env,caller('renewed'),'actor',true,2);
  const draft={requestId:'receipt-test-001',type:'fact',title:'Synthetic',content:'Synthetic observation',reason:'Testing replay'};
  const first=await recordAgentMemory(f.env,renewed,draft);
  assert.deepEqual(await recordAgentMemory(f.env,renewed,draft),first);
  f.onBatch(()=>f.sql.prepare("UPDATE memory_grants SET revoked_at='now' WHERE grant_id='renewed'").run());
  await assert.rejects(recordAgentMemory(f.env,renewed,draft),err('MEMORY_ACCESS_REVOKED'));
  assert.equal(f.count('memory_entries'),1);
 }finally{f.sql.close();}
});
