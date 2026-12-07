import test from 'node:test';
import assert from 'node:assert/strict';
import {createMcpHandler} from '@modelcontextprotocol/server';
import {memoryFixture} from './memory-fixture.js';
import {handleProviderRequest} from '../src/memory/provider-api.js';
import {createRecalloomServer} from '../src/mcp.js';
import {handleMcpRequest} from '../src/mcp-http.js';
import {PROVIDER_OPERATIONS,MAX_RESULT_CHARS,boundResult} from '../src/provider-knowledge.js';
import {ID_REF_PATTERN} from '../src/short-id.js';

const READ=['notes:read','memory:read','memory:write'],WRITE=['notes:read','notes:write','memory:read','memory:write'];
function provider(env:any,scope:string[],onWrite?:()=>void){
 return async(path:string,body:unknown)=>{
  const response=await handleProviderRequest(new Request('https://r.test/mcp/provider/v1/'+path,{method:'POST',
   headers:{'content-type':'application/json'},body:JSON.stringify(body)}),env,{scope,userId:'owner',token:'owner:grant1:secret'},'grant:test',onWrite);
  return {status:response.status,body:await response.json() as any};
 };
}

test('knowledge proxy mirrors MCP tools without Memory writes',()=>{
 assert.ok(PROVIDER_OPERATIONS.includes('create_record')&&PROVIDER_OPERATIONS.includes('delete_folder')&&PROVIDER_OPERATIONS.includes('get_help'));
 assert.ok(!PROVIDER_OPERATIONS.some(name=>name.startsWith('memory_')));
});

test('read-only grants can read but never write, with zero side effects',async()=>{
 const {env,count}=memoryFixture();
 let writes=0;
 const call=provider(env,READ,()=>writes++);
 const before=count('records');
 const denied=await call('knowledge/call',{operation:'create_record',args:{name:'x.md',content:'x'}});
 assert.equal(denied.status,200);assert.equal(denied.body.error.code,'INSUFFICIENT_SCOPE');
 assert.equal(count('records'),before);assert.equal(writes,0);
 const help=await call('knowledge/help',{});
 assert.equal(help.body.operations.find((o:any)=>o.name==='create_record').available,false);
 assert.equal(help.body.operations.find((o:any)=>o.name==='read_record').available,true);
 const memory=await call('knowledge/call',{operation:'memory_create',args:{}});
 assert.equal(memory.body.error.code,'UNKNOWN_OPERATION');
 const none=provider(env,['memory:read']);
 assert.equal((await none('knowledge/search',{query:'x'})).status,403);
 assert.equal((await none('knowledge/call',{operation:'read_record',args:{id:'ac96d8c5'}})).body.error.code,'INSUFFICIENT_SCOPE');
});

test('write grants create, read by short ID, edit with revisions and wake indexing',async()=>{
 const {env}=memoryFixture();
 let writes=0;
 const call=provider(env,WRITE,()=>writes++);
 const folder=(await call('knowledge/call',{operation:'create_folder',args:{name:'Projects',description:'Ongoing projects'}})).body.result;
 const created=(await call('knowledge/call',{operation:'create_record',args:{name:'notes.md',folderId:folder.id.slice(0,8),
  content:Array.from({length:450},(_,i)=>'line '+(i+1)).join('\n')}})).body.result;
 assert.equal(created.revision,1);assert.equal(writes,2);
 const read=(await call('knowledge/call',{operation:'read_record',args:{id:created.id.slice(0,8)}})).body.result;
 assert.equal(read.id,created.id,'output keeps the full UUID');
 assert.equal(read.path,'/Projects/notes.md');
 assert.equal(read.returnedLines,400,'Provider whole-document reads are bounded by default');
 const edited=(await call('knowledge/call',{operation:'edit_record',args:{id:created.id.slice(0,10),expectedRevision:1,mode:'append',content:'\nmore'}})).body.result;
 assert.equal(edited.revision,2);
 const stale=(await call('knowledge/call',{operation:'edit_record',args:{id:created.id,expectedRevision:1,mode:'append',content:'x'}})).body;
 assert.equal(stale.error.code,'VERSION_CONFLICT');assert.equal(stale.error.retryable,true);assert.equal(writes,3);
 const conflict=(await call('knowledge/call',{operation:'create_record',args:{name:'notes.md',folderId:folder.id}})).body;
 assert.equal(conflict.error.code,'PATH_CONFLICT');
 const bad=(await call('knowledge/call',{operation:'read_record',args:{id:'zzzzzzzz'}})).body;
 assert.equal(bad.error.code,'INVALID_ARGUMENT');
 const found=(await call('knowledge/search',{query:'notes',mode:'metadata'})).body;
 assert.deepEqual(found.items.map((i:any)=>[i.id,i.path,i.revision]),[[created.id.slice(0,8),'/Projects/notes.md',2]]);
 const schema=(await call('knowledge/help',{operation:'edit_record'})).body;
 assert.equal(schema.write,true);assert.equal(schema.arguments.properties.id.pattern,ID_REF_PATTERN);
});

test('oversized results are refused instead of flooding the context',async()=>{
 const {env}=memoryFixture();
 const call=provider(env,WRITE);
 const created=(await call('knowledge/call',{operation:'create_record',args:{name:'big.md',content:('x'.repeat(200)+'\n').repeat(400)}})).body.result;
 const whole=(await call('knowledge/call',{operation:'read_record',args:{id:created.id,maxLines:400}})).body;
 assert.equal(whole.error.code,'RESULT_TOO_LARGE');
 assert.ok(MAX_RESULT_CHARS<80_000);
 const part=(await call('knowledge/call',{operation:'read_record',args:{id:created.id,maxLines:50}})).body;
 assert.equal(part.result.returnedLines,50);
});

test('MCP accepts short IDs through SDK validation and advertises the widened schema',async()=>{
 const {env}=memoryFixture();
 const call=provider(env,WRITE);
 const created=(await call('knowledge/call',{operation:'create_record',args:{name:'a.md',content:'hello'}})).body.result;
 const handler=createMcpHandler(()=>createRecalloomServer(env,WRITE,'mcp-test'));
 const rpc=async(method:string,params:unknown)=>{
  const response=await handleMcpRequest(handler,new Request('https://r.test/mcp',{method:'POST',headers:{
   'content-type':'application/json',accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-06-18'},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}));
  const text=await response.text();
  return JSON.parse(text.startsWith('{')?text:text.split('\n').find(l=>l.startsWith('data:'))!.slice(5));
 };
 await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'t',version:'1'}});
 const tools=(await rpc('tools/list',{})).result.tools;
 const read=tools.find((t:any)=>t.name==='read_record');
 assert.equal(read.inputSchema.properties.id.pattern,ID_REF_PATTERN);assert.equal(read.inputSchema.properties.id.format,undefined);
 const ok=(await rpc('tools/call',{name:'read_record',arguments:{id:created.id.slice(0,8)}})).result;
 assert.equal(ok.isError,undefined);assert.equal(ok.structuredContent.result.content,'hello');
 const invalid=(await rpc('tools/call',{name:'read_record',arguments:{id:created.id,maxLines:0}})).result;
 assert.equal(invalid.isError,true);assert.equal(invalid.structuredContent.code,'INVALID_ARGUMENT');
 await handler.close();
});

test('an applied write is never reported as a failure because its receipt is large',async()=>{
 const huge={id:'ac96d8c5-b1d5-4e79-9aec-cdccccc27de7',revision:3,changed:true,items:Array.from({length:5000},(_,i)=>({i,text:'x'.repeat(20)}))};
 const write=boundResult('mutate_tasks',{ok:true,value:huge}) as any;
 assert.equal(write.ok,true);
 assert.deepEqual({id:write.value.id,revision:write.value.revision,truncated:write.value.resultTruncated},{id:huge.id,revision:3,truncated:true});
 assert.equal(write.value.items,undefined);
 const read=boundResult('read_many',{ok:true,value:huge}) as any;
 assert.equal(read.ok,false);assert.equal(read.error.code,'RESULT_TOO_LARGE');
 const {env}=memoryFixture();
 const bad=await provider(env,WRITE)('knowledge/search',{query:'x',folderId:'not-a-uuid-but-36-characters-long!!!'});
 assert.equal(bad.status,422);
});
