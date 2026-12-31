import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {generateChallenge} from 'capjs-core';
import {readLocalAuthVars} from './local-auth-config.mjs';

const base = process.env.RECALLOOM_TEST_BASE || 'http://127.0.0.1:8897';
const raw=readLocalAuthVars().split(/\r?\n/).find(line=>/^\s*MCP_AUTH_SECRET\s*=/.test(line));
const secret=process.env.RECALLOOM_TEST_SECRET??raw?.slice(raw.indexOf('=')+1).trim().replace(/^["']|["']$/g,'');
assert.ok(secret,'Local test secret is required');
const callback = 'http://127.0.0.1:7365/oauth/callback';
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');

async function request(path, init={}) {
  const res = await fetch(new URL(path,base),{redirect:'manual',...init});
  const body = await res.text();
  let data;
  try { data=JSON.parse(body); } catch { data=body; }
  return { status:res.status, headers:res.headers, data, body };
}
const json = (path,data) => request(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
const formPost = (path,data,headers={}) => request(path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',...headers},body:data instanceof URLSearchParams?data:new URLSearchParams(data)});
const signatureOf=res=>/<input type="hidden" name="consentSignature" value="([^"]+)"/.exec(res.body)?.[1];
async function capProof(handle){
 assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(base).hostname),'isolated OAuth fixture only');
 const key=createHmac('sha256',secret).update('recalloom:web:v1:cap').digest('hex');
 const scope='recalloom:oauth-consent:'+createHash('sha256').update(handle).digest('hex');
 const c=await generateChallenge(key,{scope,format:2,protocols:['sha256-pow'],challengeCount:1,challengeDifficulty:1});
 const challenge=c.challenges[0].payload;let nonce=0;
 while(!createHash('sha256').update(challenge.salt+nonce).digest('hex').startsWith(challenge.target))nonce++;
 const result=await request('/api/auth/oauth-cap/'+handle+'/redeem',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({token:c.token,solutions:[{nonce}]})});
 status(result,200,'redeem OAuth proof');return result.data.token;
}
function status(res,expected,label) { assert.equal(res.status,expected,label+': '+String(res.body).slice(0,800)); }
async function main(){
  const server=await request('/.well-known/oauth-authorization-server');
  status(server,200,'OAuth metadata');
  assert.equal(server.data.client_id_metadata_document_supported,true,'CIMD must be advertised');
  assert.equal(server.data.registration_endpoint,base+'/oauth/register','DCR retained');
  assert.equal(server.data.token_endpoint,base+'/oauth/token');
  const resource=await request('/.well-known/oauth-protected-resource/mcp');
  status(resource,200,'MCP resource discovery');
  assert.equal(resource.data.resource,base+'/mcp');
  const unauth=await request('/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'e2e',version:'1.0'}}})});
  assert.equal(unauth.status,401,'unauthenticated MCP must require OAuth');
  assert.match(unauth.headers.get('www-authenticate')??'',/Bearer/i);

  const dcr=await json('/oauth/register',{
    client_name:'Recalloom OAuth isolated E2E',
    redirect_uris:[callback],
    grant_types:['authorization_code','refresh_token'],
    response_types:['code'],
    token_endpoint_auth_method:'none'
  });
  status(dcr,201,'register public PKCE client');
  const clientId=dcr.data.client_id;
  assert.ok(clientId);
  const url=new URL('/authorize',base);
  for(const [k,v] of Object.entries({
    client_id:clientId,redirect_uri:callback,response_type:'code',
    // Discovery-driven clients may request read only. The owner can grant write in the UI.
    scope:'notes:read',resource:base+'/mcp',
    code_challenge:challenge,code_challenge_method:'S256',state:'recalloom-oauth-e2e'
  }))url.searchParams.set(k,v);
  const path=url.pathname+url.search;
  const consent=await request(path);
  status(consent,200,'show consent');
  assert.match(consent.body,/type="checkbox" name="scope" value="notes:write" checked/,'read-only request offers write by default');
  const handle=/<input type="hidden" name="handle" value="([^"]+)"/.exec(consent.body)?.[1];
  assert.ok(handle,'consent transaction handle present');
  const cookie=(consent.headers.get('set-cookie')??'').split(';')[0];
  const headers={'cookie':cookie,'origin':base};
  const consentSignature=signatureOf(consent);assert.ok(consentSignature);
  const missing=await formPost(path,{handle,consentSignature,secret,decision:'approve',scope:'notes:read'},headers);
  status(missing,403,'missing Cap proof rejected');
  const wrong=await capProof('different-handle');
  status(await formPost(path,{handle,consentSignature,secret,decision:'approve',scope:'notes:read',capToken:wrong},headers),403,'wrong consent proof rejected');
  const badToken=await capProof(handle);
  const bad=await formPost(path,{handle,consentSignature,capToken:badToken,secret:'bad e2e password',decision:'approve','scope':'notes:read'},headers);
  status(bad,401,'bad secret rejected');
  assert.match(bad.body,/授权密钥不正确/);
  assert.match(bad.body,/value="notes:write">/,'retry preserves unchecked write');
  assert.doesNotMatch(bad.body,/value="notes:write" checked/);
  status(await formPost(path,{handle,consentSignature,secret,decision:'approve',scope:'notes:read',capToken:badToken},headers),403,'consumed proof rejected');
  const allowed=await formPost(path,new URLSearchParams([['handle',handle],['consentSignature',consentSignature],['capToken',await capProof(handle)],['secret',secret],['decision','approve'],['scope','notes:read'],['scope','notes:write']]),headers);
  status(allowed,302,'complete authorization');
  const redirect=new URL(allowed.headers.get('location')??'');
  assert.equal(redirect.origin,new URL(callback).origin);
  assert.equal(redirect.searchParams.get('state'),'recalloom-oauth-e2e');
  const code=redirect.searchParams.get('code');
  assert.ok(code);
  const token=await formPost('/oauth/token',{
    grant_type:'authorization_code',client_id:clientId,redirect_uri:callback,
    code,code_verifier:verifier,resource:base+'/mcp'
  });
  status(token,200,'exchange PKCE authorization code');
  assert.ok(token.data.access_token);
  assert.ok(token.data.refresh_token);
  assert.deepEqual(new Set(token.data.scope.split(' ')),new Set(['notes:read','notes:write']),'consent grants both despite read-only request');
  const mcp=await request('/mcp',{
    method:'POST',
    headers:{'authorization':'Bearer '+token.data.access_token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-06-18'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'recalloom-oauth-e2e',version:'1.0'}}})
  });
  status(mcp,200,'authorized MCP initialize');
  assert.match(mcp.body,/protocolVersion|serverInfo|result/);
  const searchMcp=async(id,name,args)=>{
    const response=await request('/mcp',{
      method:'POST',
      headers:{authorization:'Bearer '+token.data.access_token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-06-18'},
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}}),
    });
    status(response,200,name);
    const event=response.body.split('\n').find(line=>line.startsWith('data: '));
    const result=(event?JSON.parse(event.slice(6)):JSON.parse(response.body)).result;
    assert.ok(result && !result.isError,JSON.stringify(result));
    return result.structuredContent?.result??JSON.parse(result.content[0].text);
  };
  const fixture='# Lantern research\n\n霜桥编号 A-37。\n\n'+
    'Independent logistics filler for an unrelated record.\n\n'.repeat(58)+'另一处霜桥有编号 B-67。';
  const note=await searchMcp(32,'create_record',{name:'lantern-'+crypto.randomUUID()+'.md',content:fixture});
  assert.ok(note.id);
  const lagging=await searchMcp(33,'search',{query:'霜桥',mode:'lexical',granularity:'passage'});
  assert.equal(lagging.lexicalIndexMayLag,true);
  assert.equal(lagging.appliedLimit,10);
  const bounded=await searchMcp(34,'search',{query:'霜桥',mode:'literal',limit:30});
  assert.equal(bounded.appliedLimit,10);
  assert.equal(bounded.limitClamped,true);
  const bearerHeaders={authorization:'Bearer '+token.data.access_token,'content-type':'application/json',origin:base};
  status(await request('/api/search/settings',{method:'PUT',headers:bearerHeaders,
    body:JSON.stringify({defaultResultLimit:10,maxResultLimit:30})}),401,'OAuth notes:write cannot change search settings');
  const compact=await request('/mcp/provider/v1/knowledge/search',{method:'POST',headers:bearerHeaders,
    body:JSON.stringify({query:'霜桥',mode:'literal'})});
  status(compact,200,'compact Provider search');
  assert.equal(compact.data.appliedLimit,5);
  const proxy=await request('/mcp/provider/v1/knowledge/call',{method:'POST',headers:bearerHeaders,
    body:JSON.stringify({operation:'search',args:{query:'霜桥',mode:'literal',limit:30}})});
  status(proxy,200,'generic Provider search');
  assert.equal(proxy.data.result.appliedLimit,10);
  assert.equal(proxy.data.result.limitClamped,true);
  assert.ok(!lagging.items.some(hit=>hit.id===note.id));
  let matches=[];
  for(let attempt=0;attempt<10 && !matches.length;attempt++){
    await searchMcp(40+attempt*2,'index_pending',{channel:'lexical',limit:10});
    const result=await searchMcp(41+attempt*2,'search',{query:'霜桥',mode:'lexical',granularity:'passage'});
    matches=result.items.filter(hit=>hit.id===note.id);
  }
  assert.equal(matches.length,2,'two passages through the actual MCP Worker');
  for(const [index,hit] of matches.entries()){
    const pinned=await searchMcp(36+index,'read_record',{id:hit.id,revision:hit.revision,lineStart:hit.lineStart,maxLines:hit.lineEnd-hit.lineStart+1});
    assert.match(pinned.content,/霜桥/);
    assert.equal(pinned.revision,hit.revision);
  }
  const refresh=await formPost('/oauth/token',{grant_type:'refresh_token',client_id:clientId,refresh_token:token.data.refresh_token,resource:base+'/mcp'});
  status(refresh,200,'refresh OAuth token');
  assert.ok(refresh.data.access_token);
  assert.deepEqual(new Set(refresh.data.scope.split(' ')),new Set(['notes:read','notes:write']),'refresh retains write');
  // Replay may revoke the related grant as a theft-detection measure; check it last.
  const replay=await formPost('/oauth/token',{grant_type:'authorization_code',client_id:clientId,redirect_uri:callback,code,code_verifier:verifier,resource:base+'/mcp'});
  assert.equal(replay.status,400,'authorization code cannot be reused');
  // A read-only grant must access MCP without being forced to request write scope.
  const readClient=await json('/oauth/register',{
    client_name:'Recalloom read-only E2E',
    redirect_uris:[callback],
    grant_types:['authorization_code','refresh_token'],
    response_types:['code'],
    token_endpoint_auth_method:'none'
  });
  status(readClient,201,'register read-only client');
  const readUrl=new URL('/authorize',base);
  for(const [key,value] of Object.entries({
    client_id:readClient.data.client_id,redirect_uri:callback,response_type:'code',
    scope:'notes:read notes:write',resource:base+'/mcp',
    code_challenge:challenge,code_challenge_method:'S256',state:'read-only-e2e'
  }))readUrl.searchParams.set(key,value);
  const readPath=readUrl.pathname+readUrl.search;
  const readConsent=await request(readPath);
  status(readConsent,200,'read-only consent');
  assert.match(readConsent.body,/value="notes:write" checked/);
  const readHandle=/<input type="hidden" name="handle" value="([^"]+)"/.exec(readConsent.body)?.[1];
  assert.ok(readHandle);
  const readApproval=await formPost(readPath,{
    handle:readHandle,consentSignature:signatureOf(readConsent),capToken:await capProof(readHandle),secret,decision:'approve',scope:'notes:read'
  },{cookie:(readConsent.headers.get('set-cookie')??'').split(';')[0],origin:base});
  status(readApproval,302,'approve read-only client');
  const readCode=new URL(readApproval.headers.get('location')??'').searchParams.get('code');
  assert.ok(readCode);
  const readToken=await formPost('/oauth/token',{
    grant_type:'authorization_code',client_id:readClient.data.client_id,
    redirect_uri:callback,code:readCode,code_verifier:verifier,resource:base+'/mcp'
  });
  status(readToken,200,'exchange read-only token');
  assert.equal(readToken.data.scope,'notes:read','owner can narrow a read/write request');
  const readRefresh=await formPost('/oauth/token',{grant_type:'refresh_token',client_id:readClient.data.client_id,refresh_token:readToken.data.refresh_token,resource:base+'/mcp'});
  status(readRefresh,200,'refresh read-only token');
  assert.equal(readRefresh.data.scope,'notes:read','refresh must not upgrade permission');
  const readMcpHeaders={
    authorization:'Bearer '+readToken.data.access_token,
    'content-type':'application/json',
    accept:'application/json, text/event-stream',
    'mcp-protocol-version':'2025-06-18'
  };
  const readInit=await request('/mcp',{
    method:'POST',headers:readMcpHeaders,
    body:JSON.stringify({jsonrpc:'2.0',id:2,method:'initialize',params:{
      protocolVersion:'2025-06-18',capabilities:{},
      clientInfo:{name:'read-only-e2e',version:'1.0'}
    }})
  });
  status(readInit,200,'read-only MCP initializes');
  const blockedWrite=await request('/mcp',{
    method:'POST',headers:readMcpHeaders,
    body:JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{
      name:'create_folder',arguments:{name:'read-only-cannot-write'}
    }})
  });
  status(blockedWrite,200,'write tool returns structured MCP error');
  assert.match(blockedWrite.body,/INSUFFICIENT_SCOPE/,'read-only OAuth scope must block writes');
  // Memory scopes: Provider-style request, invalid selections, Memory-only grant and tool isolation.
  const memoryClient=await json('/oauth/register',{client_name:'Recalloom Memory E2E',redirect_uris:[callback],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'});
  status(memoryClient,201,'register Memory client');
  const memoryUrl=new URL('/authorize',base);
  for(const [key,value] of Object.entries({client_id:memoryClient.data.client_id,redirect_uri:callback,response_type:'code',
    scope:'notes:read memory:read memory:write',resource:base+'/mcp',code_challenge:challenge,code_challenge_method:'S256',state:'memory-e2e'}))memoryUrl.searchParams.set(key,value);
  const memoryPath=memoryUrl.pathname+memoryUrl.search;
  const memoryConsent=await request(memoryPath);status(memoryConsent,200,'Memory consent');
  assert.match(memoryConsent.body,/value="memory:read" checked/,'requested Memory read is preselected');
  assert.match(memoryConsent.body,/value="memory:write" checked/,'requested Memory write is preselected');
  assert.doesNotMatch(memoryConsent.body,/value="notes:write" checked/,'a Memory-aware notes:read request is not widened to notes:write');
  const memoryHandle=/<input type="hidden" name="handle" value="([^"]+)"/.exec(memoryConsent.body)?.[1];assert.ok(memoryHandle);
  const memoryHeaders={cookie:(memoryConsent.headers.get('set-cookie')??'').split(';')[0],origin:base};
  // A pre-upgrade page was signed without a privilege-contract version. It must
  // never grant Memory V2 management even when its handle and callback are valid.
  const proofKey=createHmac('sha256',secret).update('recalloom:web:v1:proof').digest();
  const legacySignature=createHmac('sha256',proofKey).update(JSON.stringify(['oauth-consent-page',memoryHandle,memoryPath])).digest('hex');
  assert.notEqual(legacySignature,signatureOf(memoryConsent));
  const staleApproval=await formPost(memoryPath,new URLSearchParams([['handle',memoryHandle],['consentSignature',legacySignature],['decision','approve'],['scope','memory:read'],['scope','memory:write']]),memoryHeaders);
  status(staleApproval,403,'stale pre-V2 consent contract rejected before proof or grant creation');
  assert.match(staleApproval.body,/授权请求已改变/);
  const approveMemory=async scopes=>formPost(memoryPath,new URLSearchParams([['handle',memoryHandle],['consentSignature',signatureOf(memoryConsent)],
    ['capToken',await capProof(memoryHandle)],['secret',secret],['decision','approve'],...scopes.map(s=>['scope',s])]),memoryHeaders);
  status(await approveMemory(['memory:write']),400,'Memory write without Memory read is rejected');
  status(await approveMemory(['notes:write']),400,'a grant without any read scope is rejected');
  status(await approveMemory(['memory:read','admin:all']),400,'unknown scopes are rejected');
  const memoryApproval=await approveMemory(['memory:read']);status(memoryApproval,302,'owner narrows to Memory read only');
  const memoryCode=new URL(memoryApproval.headers.get('location')??'').searchParams.get('code');assert.ok(memoryCode);
  const memoryToken=await formPost('/oauth/token',{grant_type:'authorization_code',client_id:memoryClient.data.client_id,redirect_uri:callback,code:memoryCode,code_verifier:verifier,resource:base+'/mcp'});
  status(memoryToken,200,'exchange Memory-only token');
  assert.equal(memoryToken.data.scope,'memory:read','Memory-only grant');
  const memoryRefresh=await formPost('/oauth/token',{grant_type:'refresh_token',client_id:memoryClient.data.client_id,refresh_token:memoryToken.data.refresh_token,resource:base+'/mcp'});
  status(memoryRefresh,200,'refresh Memory-only token');assert.equal(memoryRefresh.data.scope,'memory:read','refresh does not widen Memory grant');
  const memoryMcp=(id,method,params)=>request('/mcp',{method:'POST',headers:{authorization:'Bearer '+memoryRefresh.data.access_token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-06-18'},
    body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
  status(await memoryMcp(10,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'memory-e2e',version:'1.0'}}),200,'Memory-only MCP initializes');
  const memoryTools=await memoryMcp(11,'tools/list',{});status(memoryTools,200,'Memory-only tools/list');
  assert.match(memoryTools.body,/"memory_query"/);assert.doesNotMatch(memoryTools.body,/"memory_list"|"memory_manage"|"browse"|"create_folder"/,'knowledge tools hidden without notes:read');
  const grouped=await memoryMcp(120,'tools/call',{name:'memory_query',arguments:{operation:'memory_list',args:{}}});status(grouped,200,'grouped list call');assert.match(grouped.body,/\\"items\\":\[/);assert.doesNotMatch(grouped.body,/"isError":true/);
  const help=await memoryMcp(121,'tools/call',{name:'get_help',arguments:{tool:'memory_query',operation:'memory_list'}});status(help,200,'hidden operation schema');assert.match(help.body,/inputSchema/);
  const memoryList=await memoryMcp(12,'tools/call',{name:'memory_list',arguments:{}});status(memoryList,200,'memory_list call');
  assert.match(memoryList.body,/\\"items\\":\[/,'Memory list works through the real OAuth grant');
  assert.doesNotMatch(memoryList.body,/"isError":true/,'Memory list is not an error');
  const hiddenKnowledge=await memoryMcp(13,'tools/call',{name:'browse',arguments:{}});
  assert.doesNotMatch(hiddenKnowledge.body,/"items"/,'knowledge tools cannot be called without notes:read');
  // Provider REST shares the /mcp OAuth resource: no token -> 401 (never Web cookie auth).
  status(await request('/mcp/provider/v1/capabilities'),401,'Provider REST requires a Bearer token');
  status(await request('/mcp/provider/v1/context/search',{method:'POST',headers:{'content-type':'application/json',cookie:'recalloom_session=forged'},body:'{}'}),401,'Provider never falls back to cookies');
  const providerHeaders={authorization:'Bearer '+memoryRefresh.data.access_token,'content-type':'application/json'};
  const capabilities=await request('/mcp/provider/v1/capabilities',{headers:providerHeaders});
  status(capabilities,200,'Provider capabilities');assert.equal(capabilities.data.protocol,'recalloom-provider-v1');
  const context=await request('/mcp/provider/v1/context/search',{method:'POST',headers:providerHeaders,body:JSON.stringify({query:'Atlas 内存'})});
  status(context,200,'Provider context search with memory:read');
  assert.ok(Array.isArray(context.data.items)&&Array.isArray(context.data.degraded),'structured recall result');
  assert.equal(context.data.knowledge.length,0,'no knowledge entries without notes:read');
  status(await request('/mcp/provider/v1/context/search',{method:'POST',headers:providerHeaders,body:JSON.stringify({query:''})}),422,'invalid recall input');
  status(await request('/mcp/provider/v1/context/search',{method:'POST',headers:{...readMcpHeaders,'content-type':'application/json'},body:JSON.stringify({query:'x'})}),403,'knowledge-only grant cannot recall Memory');
  const readOnlyMemory=await request('/mcp',{method:'POST',headers:readMcpHeaders,body:JSON.stringify({jsonrpc:'2.0',id:14,method:'tools/call',params:{name:'memory_list',arguments:{}}})});
  assert.doesNotMatch(readOnlyMemory.body,/\\"items\\"/,'a knowledge-only grant cannot read Memory');
  // Rate-limit invalid secrets without affecting a successful distinct source.
  // Local tests can choose an isolated synthetic CF source address.
  const limitedConsent=await request(readPath);status(limitedConsent,200,'fresh consent for rate limit');
  const limitedHandle=/<input type="hidden" name="handle" value="([^"]+)"/.exec(limitedConsent.body)?.[1];
  const limitedSignature=signatureOf(limitedConsent);assert.ok(limitedHandle&&limitedSignature);
  const limitedHeaders={
    cookie:(limitedConsent.headers.get('set-cookie')??'').split(';')[0],
    origin:base,'cf-connecting-ip':'2001:db8::'+randomBytes(2).toString('hex')
  };
  for(let i=0;i<8;i++){
    const rejected=await formPost(readPath,{
      handle:limitedHandle,consentSignature:limitedSignature,capToken:await capProof(limitedHandle),secret:'invalid-password-'+i,decision:'approve',scope:'notes:read'
    },limitedHeaders);
    status(rejected,401,'invalid secret attempt '+(i+1));
  }
  const locked=await formPost(readPath,{
    handle:limitedHandle,consentSignature:limitedSignature,capToken:await capProof(limitedHandle),secret:'invalid-password-9',decision:'approve',scope:'notes:read'
  },limitedHeaders);
  status(locked,429,'OAuth secret rate limit');
  console.log('PASS isolated OAuth E2E: discovery, DCR, consent, bad secret, PKCE, token, MCP, replay, refresh, read-only scope, write guard, Memory scopes and rate limiting');
}
main().catch(err=>{console.error(err);process.exitCode=1;});
