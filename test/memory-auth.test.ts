import test from 'node:test';
import assert from 'node:assert/strict';
import {Hono} from 'hono';
import {InMemoryTransport,LATEST_PROTOCOL_VERSION} from '@modelcontextprotocol/server';
import {validateScopeSelection,initialScopeSelection,presetOf,toggleScope} from '../src/oauth-scopes.js';
import {oauthMemoryAccess,revokeMemoryGrant,grantIdFromToken,ownerWebAccess} from '../src/memory/auth.js';
import {memoryWebApi,memoryErrorStatus} from '../src/memory/web-routes.js';
import {MemoryError} from '../src/memory/access.js';
import {createRecalloomServer} from '../src/mcp.js';
import {MEMORY_TOOLS} from '../src/mcp-guidance.js';
import {memoryFixture as fixture,memoryErr as err} from './memory-fixture.js';

test('scope selection: whitelist, at least one read, write implies its read',()=>{
 assert.deepEqual(validateScopeSelection(['notes:write','notes:read']),['notes:read','notes:write']);
 assert.deepEqual(validateScopeSelection(['memory:read']),['memory:read']);
 assert.equal(validateScopeSelection([]),null);
 assert.equal(validateScopeSelection(['notes:write']),null);
 assert.equal(validateScopeSelection(['notes:read','memory:write']),null);
 assert.equal(validateScopeSelection(['notes:read','admin']),null);
 assert.equal(presetOf(['memory:write','notes:read','memory:read']),'provider');
 assert.equal(presetOf(['memory:read']),'custom');
 assert.deepEqual(toggleScope(['notes:read'],'memory:write',true),['notes:read','memory:read','memory:write']);
 assert.deepEqual(toggleScope(['notes:read','notes:write','memory:read'],'notes:read',false),['memory:read']);
});
test('initial consent: legacy clients keep knowledge read/write, Memory only when asked, Provider taken literally',()=>{
 assert.deepEqual(initialScopeSelection(['notes:read']),['notes:read','notes:write']);
 assert.deepEqual(initialScopeSelection([]),['notes:read','notes:write']);
 assert.deepEqual(initialScopeSelection(['notes:read','memory:read','memory:write']),['notes:read','memory:read','memory:write']);
 assert.deepEqual(initialScopeSelection(['memory:write']),['memory:read','memory:write']);
 assert.deepEqual(initialScopeSelection(['memory:read','unknown']),['memory:read']);
});
test('OAuth Memory access derives the grant from the verified token and fails closed when revoked',async()=>{
 const f=fixture();
 assert.equal(grantIdFromToken('owner:grant_1:secret'),'grant_1');
 assert.equal(grantIdFromToken('malformed'),null);
 const auth={token:'owner:g1:s',userId:'owner',scope:['memory:read','memory:write']};
 const a=await oauthMemoryAccess(f.env,auth,'grant:actor',true);
 assert.deepEqual(a,{scopeId:'owner',scopeEpoch:1,actorId:'grant:actor',grantId:'g1'});
 assert.equal(f.sql.prepare('SELECT capabilities FROM memory_grants WHERE grant_id=?').get('g1')!.capabilities,'["memory:read","memory:write"]');
 await assert.rejects(oauthMemoryAccess(f.env,{...auth,scope:['notes:read','notes:write']},'grant:actor',false),err('INSUFFICIENT_SCOPE'));
 await assert.rejects(oauthMemoryAccess(f.env,{...auth,scope:['memory:read']},'grant:actor',true),err('INSUFFICIENT_SCOPE'));
 await assert.rejects(oauthMemoryAccess(f.env,{...auth,userId:'someone'},'grant:actor',false),err('INSUFFICIENT_SCOPE'));
 await revokeMemoryGrant(f.env,'g1');
 await assert.rejects(oauthMemoryAccess(f.env,auth,'grant:actor',false),err('MEMORY_ACCESS_REVOKED'));
 f.sql.close();
});

async function mcpClient(scopes:string[],memory?:Parameters<typeof createRecalloomServer>[5],useOAuth=false){
 const f=fixture();
 if(useOAuth)memory=write=>oauthMemoryAccess(f.env,{token:'owner:test-grant:fixture',userId:'owner',scope:scopes},'grant:test',write);
 const server=createRecalloomServer(f.env,scopes,'grant:test',undefined,undefined,memory);
 const [serverTransport,clientTransport]=InMemoryTransport.createLinkedPair();
 const pending=new Map<number,(x:any)=>void>();
 clientTransport.onmessage=(m:any)=>{if(typeof m.id==='number'){pending.get(m.id)?.(m);pending.delete(m.id);}};
 await server.connect(serverTransport);await clientTransport.start();
 let id=0;
 const call=async(method:string,params:Record<string,unknown>)=>{const n=++id;const r=new Promise<any>(res=>pending.set(n,res));
  await clientTransport.send({jsonrpc:'2.0',id:n,method,params});return r;};
 await call('initialize',{protocolVersion:LATEST_PROTOCOL_VERSION,capabilities:{},clientInfo:{name:'memory-scope-test',version:'1'}});
 await clientTransport.send({jsonrpc:'2.0',method:'notifications/initialized'});
 return {f,call,tools:async()=>((await call('tools/list',{})).result.tools as {name:string}[]).map(t=>t.name)};
}
test('MCP discovery and calls follow scope areas: knowledge-only, Memory-only and combined',async()=>{
 const notes=await mcpClient(['notes:read','notes:write']);
 assert.equal((await notes.tools()).some(n=>(MEMORY_TOOLS as readonly string[]).includes(n)),false);
 const direct=await notes.call('tools/call',{name:'memory_list',arguments:{}});
 assert.ok(direct.error||direct.result?.isError,'filtered tool must not be callable');
 notes.f.sql.close();

 const memoryOnly=await mcpClient(['memory:read'],async write=>{if(write)throw new MemoryError('INSUFFICIENT_SCOPE');return {scopeId:'owner',scopeEpoch:1,actorId:'grant:test',grantId:null};});
 assert.deepEqual(new Set(await memoryOnly.tools()),new Set(['get_help',...MEMORY_TOOLS]));
 const listed=await memoryOnly.call('tools/call',{name:'memory_list',arguments:{}});
 assert.equal(listed.result.isError,undefined,JSON.stringify(listed));
 assert.deepEqual(JSON.parse(listed.result.content[0].text).items,[]);
 const missing=await memoryOnly.call('tools/call',{name:'memory_read',arguments:{id:crypto.randomUUID()}});
 assert.equal(JSON.parse(missing.result.content[0].text).code,'MEMORY_NOT_FOUND');
 const help=await memoryOnly.call('tools/call',{name:'get_help',arguments:{}});
 assert.equal(help.result.isError,undefined);
 memoryOnly.f.sql.close();
});

function webApp(){
 const f=fixture();
 const app=new Hono<{Variables:{webSession:any}}>();
 app.use('*',async(c,next)=>{c.set('webSession',{id:'session-1'});await next();});
 app.onError(e=>e instanceof MemoryError?Response.json({code:e.code},{status:memoryErrorStatus(e.code)}):Response.json({code:'INVALID_ARGUMENT',message:String(e)},{status:400}));
 app.route('/api/memory',memoryWebApi);
 const send=(method:string,path:string,body?:unknown)=>app.request('/api/memory'+path,{method,...(body===undefined?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)})},f.env);
 return {f,send};
}
test('owner Web API: create, idempotent retry, change kinds, withdraw and previewed forget',async()=>{
 const {f,send}=webApp();
 assert.equal((await ownerWebAccess(f.env,'session-1')).actorId,'web:owner:session-1');
 const input={requestId:'req-create-01',type:'preference',title:'部署习惯',content:'不要在周五部署生产环境',cardinality:'none'};
 const created=await send('POST','/entries',input);assert.equal(created.status,201);
 const receipt=await created.json() as any,id=receipt.items[0].id;
 assert.deepEqual(await (await send('POST','/entries',input)).json(),receipt,'same requestId returns the original receipt');
 const conflict=await send('POST','/entries',{...input,content:'different text'});
 assert.equal(conflict.status,409);
 const entry=await (await send('GET','/entries/'+id)).json() as any;
 assert.equal(entry.normative_force,'should');assert.equal(entry.state_revision,1);
 const correct=await send('POST','/entries/'+id+'/change',{requestId:'req-change-01',kind:'correct',expectedStateRevision:1,content:'不要在周五或周末部署生产环境',reason:'用户纠正'});
 assert.equal(correct.status,200,await correct.clone().text());
 const stale=await send('POST','/entries/'+id+'/change',{requestId:'req-change-02',kind:'refine',expectedStateRevision:1,content:'x',reason:'y'});
 assert.equal(stale.status,409);assert.equal((await stale.json() as any).code,'STALE_REVISION');
 const history=await (await send('GET','/entries/'+id+'/history')).json() as any;
 assert.deepEqual(history.revisions.map((r:any)=>[r.changeKind,r.disposition,r.evidence[0].basis]),[['correct','current','user-corrected'],['create','corrected_error','user-stated']]);
 assert.equal((await send('POST','/entries/'+id+'/withdraw',{expectedStateRevision:2,reason:'暂时隐藏'})).status,200);
 assert.equal((await send('GET','/entries/'+id)).status,404);
 assert.equal(((await (await send('GET','/entries?status=withdrawn')).json()) as any).items.length,1);
 const archive=(await (await send('GET','/entries?status=archived')).json()) as any;
 assert.equal(archive.items[0].assertionStatus,'active');
 const archived=await send('GET','/entries/'+id+'?includeArchived=true');
 assert.equal(archived.status,200);assert.equal((await archived.json() as any).lifecycle,'archived');
 const preview=await (await send('POST','/entries/'+id+'/forget',{expectedStateRevision:3,confirm:'FORGET'})).json() as any;
 assert.equal(preview.dryRun,true);
 const forgotten=await send('POST','/entries/'+id+'/forget',{expectedStateRevision:3,confirm:'FORGET',dryRun:false});
 assert.equal(forgotten.status,200);
 assert.equal((await send('GET','/entries/'+id+'/history')).status,404);
 assert.equal((await send('POST','/entries',{...input,requestId:'req-create-02'})).status,201,'new request ids still work after forgetting');
 const replay=await send('POST','/entries',input);
 assert.equal(replay.status,409,'replaying a forgotten request cannot resurrect its content');
 assert.equal((await replay.json() as any).code,'SOURCE_FORGOTTEN');
 assert.equal(f.count('memory_sources',"id='web:req-create-01'"),0);
 assert.equal((await send('GET','/entries/not-a-uuid')).status,400);
 f.sql.close();
});

test('MCP memory lifecycle, idempotency and authorization using synthetic fixtures',async()=>{
 const r=await mcpClient(['memory:read','memory:write'],undefined,true);
 const call=async(name:string,args:Record<string,unknown>)=>{
  const response=await r.call('tools/call',{name,arguments:args});
  return {error:response.result?.isError,data:JSON.parse(response.result.content[0].text)};
 };
 const input={requestId:'fixture-create',type:'fact',title:'Atlas RAM',content:'Atlas has 8GB',subjectId:'atlas',attributeKey:'ram',cardinality:'single',reason:'Sizing',evidenceText:'Atlas has 8GB.'};
 const created=await call('memory_create',input);assert.ok(!created.error,JSON.stringify(created));const id=created.data.items[0].id;
 assert.deepEqual((await call('memory_create',input)).data,created.data);
 const update={id,requestId:'fixture-update',kind:'supersede',expectedStateRevision:1,content:'Atlas has 16GB',reason:'Upgrade',evidenceText:'I upgraded Atlas to 16GB.'};
 assert.ok(!(await call('memory_update',update)).error);
 assert.equal((await call('memory_update',{...update,requestId:'fixture-stale'})).data.code,'STALE_REVISION');
 assert.ok(!(await call('memory_reinforce',{id,requestId:'fixture-confirm',expectedStateRevision:2,evidenceText:'Yes, Atlas has 16GB.'})).error);
 const h=await call('memory_history',{id});assert.equal(h.data.revisions[0].content,'Atlas has 16GB');assert.equal(h.data.revisions[0].evidence.length,2);
 assert.ok(!(await call('memory_search',{query:'Atlas'})).error);
 assert.ok(!(await call('memory_scene_list',{})).error);
 assert.ok(!(await call('memory_invalidate',{id,requestId:'fixture-retire',expectedStateRevision:3,reason:'Retired',evidenceText:'Atlas has been retired.'})).error);
 assert.equal((await call('memory_read',{id})).data.status,'retired');
 const read=await mcpClient(['memory:read'],undefined,true);
 const denied=await read.call('tools/call',{name:'memory_create',arguments:input});
 assert.ok(denied.error||denied.result?.isError);
 await revokeMemoryGrant(r.f.env,'test-grant');
 assert.equal((await call('memory_create',{...input,requestId:'fixture-revoked'})).data.code,'MEMORY_ACCESS_REVOKED');
 read.f.sql.close();r.f.sql.close();
});
