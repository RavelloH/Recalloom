// Local-only SDK upgrade test. Synthetic clients and grants; no production credentials.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
// Resolve the simulator and bundler from Wrangler's pinned dependencies, not
// from a hoisted node_modules layout.
const requireWrangler=createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const {build}=requireWrangler('esbuild');
const {Miniflare,convertV4MiniflareOptions}=requireWrangler('miniflare');
const root=resolve('.'),dir=mkdtempSync(join(tmpdir(),'recalloom-oauth-upgrade-'));
const base='http://localhost:8787',resource=base+'/mcp',callback='http://127.0.0.1:7365/callback';
const scope=['memory:read','memory:write'];
const common={bundle:true,write:false,format:'esm',platform:'node',conditions:['workerd','worker','browser'],target:'es2022',external:['cloudflare:*','node:*'],logLevel:'warning'};
const issuerSource=[
 "import OAuthProvider from '@cloudflare/workers-oauth-provider';",
 "export default new OAuthProvider({apiRoute:'/mcp',apiHandler:{fetch(){return new Response('fixture')}},",
 "defaultHandler:{async fetch(req,env){const url=new URL(req.url);if(url.pathname!=='/authorize')return new Response('Not found',{status:404});",
 "const request=await env.OAUTH_PROVIDER.parseAuthRequest(req);",
 "const version=url.searchParams.get('state')==='renewed'?2:undefined;",
 "const props={actorId:version?'synthetic-renewed':'synthetic-legacy',clientName:'Synthetic client',...(version?{memoryManagementVersion:version}:{})};",
 "const {redirectTo}=await env.OAUTH_PROVIDER.completeAuthorization({request,userId:'owner',metadata:{},scope:request.scope,props});",
 "return Response.redirect(redirectTo,302);}},authorizeEndpoint:'/authorize',tokenEndpoint:'/oauth/token',clientRegistrationEndpoint:'/oauth/register',",
 "scopesSupported:['notes:read','notes:write','memory:read','memory:write'],requiredScopes:['notes:read'],",
 "resourceMetadata:{resource:"+JSON.stringify(resource)+",authorization_servers:["+JSON.stringify(base)+"],resource_name:'Recalloom'},refreshTokenTTL:90*24*3600,refreshTokenIdleTTL:30*24*3600});"
].join('\n');
const opts={name:'recalloom-oauth-fixture',modules:true,compatibilityDate:'2026-10-26',compatibilityFlags:['nodejs_compat','global_fetch_strictly_public'],kvNamespaces:{OAUTH_KV:'oauth-test'},d1Databases:{DB:'d1-test'},bindings:{MCP_BASE_URL:base,INDEX_BACKGROUND_ENABLED:'false'}};
let mf;
async function request(path,init={}){
 const res=await mf.dispatchFetch(base+path,{redirect:'manual',...init});
 const body=await res.text();let data;
 try{data=JSON.parse(body)}catch{data=body}
 return {status:res.status,headers:res.headers,data};
}
const form=(path,data)=>request(path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(data)});
const json=(path,data,token)=>request(path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(data)});
const status=(x,n)=>assert.equal(x.status,n,JSON.stringify(x.data));
async function issue(version){
 const reg=await json('/oauth/register',{client_name:'Synthetic '+version,redirect_uris:[callback],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'});status(reg,201);
 const client=reg.data.client_id,verifier=randomBytes(32).toString('base64url');
 const query=new URLSearchParams({client_id:client,redirect_uri:callback,response_type:'code',scope:scope.join(' '),resource,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',state:version});
 const approval=await request('/authorize?'+query);status(approval,302);
 const code=new URL(approval.headers.get('location')).searchParams.get('code');assert.ok(code);
 const token=await form('/oauth/token',{grant_type:'authorization_code',client_id:client,redirect_uri:callback,code,code_verifier:verifier,resource});status(token,200);
 return {client,...token.data};
}
async function refresh(t,scopes){
 const res=await form('/oauth/token',{grant_type:'refresh_token',client_id:t.client,refresh_token:t.refresh_token,resource,...(scopes?{scope:scopes.join(' ')}:{})});
 status(res,200);return {client:t.client,...res.data};
}
let rpcId=0;
async function mcp(t,method,params={}){
 const res=await request('/mcp',{method:'POST',headers:{authorization:'Bearer '+t.access_token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-06-18'},body:JSON.stringify({jsonrpc:'2.0',id:++rpcId,method,params})});
 status(res,200);
 return typeof res.data==='string'?JSON.parse(res.data.split('\n').find(l=>l.startsWith('data:')).slice(5)):res.data;
}
async function check(t,renewed,write=true){
 const cap=await request('/mcp/provider/v1/capabilities',{headers:{authorization:'Bearer '+t.access_token}});status(cap,200);
 assert.equal(cap.data.memoryManagement,renewed&&write);
 const help=await json('/mcp/provider/v1/memory/help',{},t.access_token);status(help,200);
 const names=help.data.operations.map(x=>x.name);
 assert.ok(names.includes('memory_list'));
 assert.equal(names.includes('memory_record'),renewed&&write);
 assert.equal(names.includes('memory_create'),write);
 const args={requestId:'synthetic-oauth-test',type:'fact',title:'Fixture',content:'token: synthetic-placeholder',reason:'Test consent gate'};
 const call=await json('/mcp/provider/v1/memory/call',{operation:'memory_record',args},t.access_token);status(call,200);
 // Valid request reaches domain gate. New write grant then fails the synthetic
 // credential-like input check before any Memory body/source write.
 assert.equal(call.data.error.code,write?(renewed?'INVALID_AGENT_MEMORY':'MEMORY_RECONSENT_REQUIRED'):'INSUFFICIENT_SCOPE');
 const listed=await mcp(t,'tools/list');
 const publicNames=listed.result.tools.map(x=>x.name);
 assert.ok(publicNames.includes('memory_query'));
 assert.equal(publicNames.includes('memory_manage'),write);
 assert.equal(publicNames.includes('scene_manage'),renewed&&write);
 const hidden=await mcp(t,'tools/call',{name:'get_help',arguments:{tool:'memory_manage',operation:'memory_record'}});
 if(renewed&&write)assert.equal(hidden.result.structuredContent.result.operation,'memory_record');
 else assert.equal(hidden.result.structuredContent.code,'UNKNOWN_OPERATION');
 const direct=await mcp(t,'tools/call',{name:'memory_record',arguments:args});
 assert.equal(direct.result.structuredContent.code,call.data.error.code);
}
try{
 const issuer=(await build({...common,stdin:{contents:issuerSource,resolveDir:root,sourcefile:'synthetic-oauth-issuer.js'}})).outputFiles[0].text;
 const current=(await build({...common,entryPoints:['src/index.ts']})).outputFiles[0].text;
 mf=new Miniflare({...convertV4MiniflareOptions({...opts,script:issuer}),resourcePersistencePath:dir,host:'127.0.0.1',port:0});
 const old=await issue('legacy'),fresh=await issue('renewed');
 const kvCount=(await (await mf.getKVNamespace('OAUTH_KV')).list()).keys.length;assert.ok(kvCount>0);
 await mf.dispose();mf=undefined;
 // Cold runtime restart: real SDK reads the previously encrypted KV grant data.
 mf=new Miniflare({...convertV4MiniflareOptions({...opts,script:current}),resourcePersistencePath:dir,host:'127.0.0.1',port:0});
 assert.equal((await (await mf.getKVNamespace('OAUTH_KV')).list()).keys.length,kvCount,'KV grants persist across runtime restart');
 const db=await mf.getD1Database('DB');
 await db.batch([
  db.prepare("CREATE TABLE memory_scopes (id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,epoch INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL)"),
  db.prepare("INSERT INTO memory_scopes VALUES('owner','owner',1,'active','fixture')"),
  db.prepare("CREATE TABLE memory_grants(scope_id TEXT NOT NULL,grant_id TEXT NOT NULL,actor_id TEXT NOT NULL,capabilities TEXT NOT NULL,created_at TEXT NOT NULL,last_seen_at TEXT NOT NULL,revoked_at TEXT,PRIMARY KEY(scope_id,grant_id))")
 ]);
 await check(old,false);await check(fresh,true);
 const oldRefresh=await refresh(old),freshRefresh=await refresh(fresh);
 await check(oldRefresh,false);await check(freshRefresh,true);
 const narrowed=await refresh(freshRefresh,['memory:read']);await check(narrowed,true,false);
 console.log('PASS actual OAuth SDK + current Worker: legacy and renewed grants across cold restart, both refreshes, narrowed scope, MCP/Provider discovery and direct management gate');
}finally{if(mf)await mf.dispose();rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
