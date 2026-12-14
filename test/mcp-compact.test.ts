import test from 'node:test';
import assert from 'node:assert/strict';
import {createMcpHandler} from '@modelcontextprotocol/server';
import {memoryFixture} from './memory-fixture.js';
import {createRecalloomServer,isMcpTool,publicToolNames,TOOL_NAMES,toolInfo} from '../src/mcp.js';
import {handleMcpRequest,MCP_MAX_REQUEST_BODY_SIZE} from '../src/mcp-http.js';

const FULL=['notes:read','notes:write','memory:read','memory:write'];
function client(f:ReturnType<typeof memoryFixture>,scopes:string[],version:string,compact=true,managementVersion:number|null=2){
 let id=0;
 return async (method:string,params:Record<string,unknown>={})=>{
  const modern=version==='2026-07-28',name=typeof params.name==='string'?params.name:undefined;
  const headers:Record<string,string>={'content-type':'application/json',accept:'application/json, text/event-stream','MCP-Protocol-Version':version};
  if(modern){headers['Mcp-Method']=method;if(method==='tools/call'&&name)headers['Mcp-Name']=name;}
  const body=JSON.stringify({jsonrpc:'2.0',id:++id,method,params:{...params,...(modern?{_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'compact-test',version:'1'}}}:{})}});
  let handler:ReturnType<typeof createMcpHandler>|undefined;
  try{
   const response=await handleMcpRequest(requested=>(handler=createMcpHandler(()=>createRecalloomServer(f.env,scopes,'test',undefined,requested&&isMcpTool(requested)?requested:undefined,async()=>f.owner,compact,managementVersion??undefined),{legacy:'stateless',maxRequestBodySize:MCP_MAX_REQUEST_BODY_SIZE})),new Request('https://recalloom.test/mcp',{method:'POST',headers,body}));
   const text=await response.text();
   assert.equal(response.status,200,text);
   return JSON.parse(text.startsWith('{')?text:text.split('\n').find(l=>l.startsWith('data:'))!.slice(5));
  }finally{await handler?.close();}
 };
}
const result=(r:any)=>r.result?.structuredContent?.result;
const code=(r:any)=>r.result?.structuredContent?.code;
for(const version of ['2025-06-18','2026-07-28']){
 test('compact list, hidden legacy calls, on-demand schemas and scope checks ('+version+')',async()=>{
  const f=memoryFixture();
  try{
   const rpc=client(f,FULL,version),readOnly=client(f,['notes:read'],version);
   const list=(await rpc('tools/list')).result.tools;
   assert.deepEqual(new Set(list.map((t:any)=>t.name)),new Set(publicToolNames(FULL,2)));
   assert.equal(list.length,13);
   const oldGrant=client(f,FULL,version,true,null);
   const oldPublic=(await oldGrant('tools/list')).result.tools;
   assert.ok(!oldPublic.some((t:any)=>t.name==='scene_manage'));
   assert.ok(oldPublic.some((t:any)=>t.name==='memory_manage'));
   const oldHelp=result(await oldGrant('tools/call',{name:'get_help',arguments:{tool:'memory_manage'}}));
   assert.ok(oldHelp.operations.some((x:any)=>x.name==='memory_create'));
   assert.ok(!oldHelp.operations.some((x:any)=>x.name==='memory_record'||x.name==='memory_forget'));
   assert.equal(code(await oldGrant('tools/call',{name:'get_help',arguments:{tool:'memory_query',operation:'memory_evidence_candidates'}})),'UNKNOWN_OPERATION');
   const freshHelp=result(await rpc('tools/call',{name:'get_help',arguments:{tool:'memory_manage'}}));
   assert.ok(freshHelp.operations.some((x:any)=>x.name==='memory_record'));
   assert.ok(!list.some((t:any)=>t.name==='create_record'||t.name==='memory_list'));
   const group=list.find((t:any)=>t.name==='knowledge_manage');
   assert.deepEqual(Object.keys(group.inputSchema.properties),['operation','args']);
   assert.equal(group.annotations.destructiveHint,true);
   const operations=result(await rpc('tools/call',{name:'get_help',arguments:{tool:'knowledge_manage'}}));
   assert.ok(operations.operations.some((x:any)=>x.name==='create_record'));
   const schema=result(await rpc('tools/call',{name:'get_help',arguments:{tool:'knowledge_manage',operation:'create_record'}}));
   assert.deepEqual(schema.inputSchema,toolInfo('create_record').inputSchema);
   const created=result(await rpc('tools/call',{name:'knowledge_manage',arguments:{operation:'create_record',args:{name:'new.md',content:'hello'}}}));
   assert.equal(created.revision,1);
   const legacy=result(await rpc('tools/call',{name:'create_record',arguments:{name:'legacy.md',content:'old'}}));
   assert.equal(legacy.revision,1);
   assert.equal(result(await rpc('tools/call',{name:'read_record',arguments:{id:legacy.id.slice(0,8)}})).content,'old');
   assert.equal(code(await rpc('tools/call',{name:'knowledge_query',arguments:{operation:'create_record',args:{name:'bad.md'}}})),'UNKNOWN_OPERATION');
   assert.equal(code(await rpc('tools/call',{name:'knowledge_manage',arguments:{operation:'__proto__',args:{}}})),'UNKNOWN_OPERATION');
   assert.equal(code(await rpc('tools/call',{name:'knowledge_manage',arguments:{operation:'create_record',args:{}}})),'INVALID_ARGUMENT');
   const ro=(await readOnly('tools/list')).result.tools;
   assert.ok(!ro.some((t:any)=>['knowledge_manage','edit_record','memory_manage','memory_search'].includes(t.name)));
   assert.equal(code(await readOnly('tools/call',{name:'knowledge_manage',arguments:{operation:'create_record',args:{name:'denied.md'}}})),'INSUFFICIENT_SCOPE');
   assert.equal(code(await readOnly('tools/call',{name:'create_record',arguments:{name:'denied.md'}})),'INSUFFICIENT_SCOPE');
   assert.equal(code(await readOnly('tools/call',{name:'get_help',arguments:{tool:'knowledge_manage',operation:'create_record'}})),'UNKNOWN_OPERATION');
   assert.equal(f.count('records'),2);
   assert.deepEqual(result(await rpc('tools/call',{name:'memory_query',arguments:{operation:'memory_scene_list',args:{}}})).items,[]);
   const oldList=(await client(f,FULL,version,false)('tools/list')).result.tools;
   const before=Buffer.byteLength(JSON.stringify(oldList)),after=Buffer.byteLength(JSON.stringify(list));
   console.log('Discovery baseline: '+JSON.stringify({oldTools:oldList.length,newTools:list.length,oldBytes:before,newBytes:after,reductionPct:Math.round(100*(before-after)/before)}));
   assert.equal(oldList.length,TOOL_NAMES.length);assert.ok(after<before/2);
  }finally{f.sql.close();}
 });
}
