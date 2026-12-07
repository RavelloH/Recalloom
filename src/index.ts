import {mainSecret,hasMainSecret} from './auth-secret.js';
import OAuthProvider, { AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createRecalloomServer } from './mcp.js';
import {handleMcpRequest,MCP_MAX_REQUEST_BODY_SIZE} from './mcp-http.js';
import { processIndexJobs } from './search.js';
import {cleanupIndexVectors} from './indexing.js';
import {scheduleIndexWork,consumeIndexWake,drainMemoryIndex} from './index-scheduler.js';
import {pruneIndexRuns} from './index-observability.js';
import {processVectorDeleteJobs} from './lifecycle.js';
import { webApi } from './web-api.js';
import { cleanupWebAuth,checkOrigin,oauthProofContext,consumeCapProof,allowOAuthApproval } from './web-auth.js';
import { rememberOAuthActor } from './web-activity.js';
import {TOOL_GUIDANCE,type RecalloomToolName} from './mcp-guidance.js';
import type { Env } from './types.js';
import {webHmacHex} from './web-keys.js';
import { page, escapeHtml, consentPage, consentRedirect } from './auth-page.js';
import {OAUTH_SCOPES,validateScopeSelection,initialScopeSelection} from './oauth-scopes.js';
import {oauthMemoryAccess} from './memory/auth.js';
import {handleProviderRequest,PROVIDER_PREFIX} from './memory/provider-api.js';
import {pruneProcessedInteractions} from './memory/curation.js';

const MAX_AUTH_FAILURES=8;
const AUTH_FAILURE_TTL=3600;

async function rateLimitKey(request:Request):Promise<string>{
  // Hash the client IP rather than storing it in OAuth KV.
  const ip=request.headers.get('cf-connecting-ip')??'unknown';
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(ip)));
  const value=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
  return 'recalloom:auth-fail:'+value;
}

function oauthErrorResponse(error:unknown):Response{
  if(error instanceof AuthorizationError){
    if(error.redirectTo)return Response.redirect(error.redirectTo,302);
    return page('授权失败','<h1>授权错误</h1><p>'+escapeHtml(error.description)+'</p>',400);
  }
  if(error instanceof CimdFetchError){
    // Metadata can be unreachable from Cloudflare even when it opens in a browser.
    // Never bypass CIMD validation or silently trust an unverified client.
    const response=page('客户端暂时不可验证',
      '<h1>客户端元数据暂时不可用</h1><p>请稍后重试，或让客户端使用动态客户端注册（DCR）重新连接。</p>',503);
    response.headers.set('retry-after','30');
    return response;
  }
  throw error;
}

function safeEqual(a:string,b:string):boolean{
  const x=new TextEncoder().encode(a),y=new TextEncoder().encode(b);
  let mismatch=x.length^y.length;
  for(let i=0;i<Math.max(x.length,y.length);i++)mismatch|=(x[i]??0)^(y[i]??0);
  return mismatch===0;
}
const consentSignature=(request:Request,env:Env,handle:string)=>webHmacHex(mainSecret(env),'proof',JSON.stringify(['oauth-consent-page',handle,new URL(request.url).pathname+new URL(request.url).search]));
async function authorize(request:Request,env:Env):Promise<Response>{
  if(request.method!=='GET'&&request.method!=='POST')return new Response('Method not allowed',{status:405});
  if(!hasMainSecret(env))return new Response('MAIN_SECRET is not configured (MCP_AUTH_SECRET fallback is supported)',{status:503});
  const oauth=env.OAUTH_PROVIDER;
  try{
    if(request.method==='GET'){
      const parsed=await oauth.parseAuthRequest(request);
      const details=await oauth.describeConsent(parsed);
      const consent=await oauth.beginConsent(parsed);
      // Knowledge read/write stays offered by default for clients unaware of Memory; Memory
      // is preselected only when requested. The owner's final selection is the grant.
      const callbackOrigin = new URL(parsed.redirectUri).origin;
      const res=await consentPage(request,env.ASSETS,{
        clientName:details.clientName,redirectHost:details.redirectHost,handle:consent.handle,
        scopes:initialScopeSelection(parsed.scope??[]),requestedScopes:(parsed.scope??[]).filter(s=>(OAUTH_SCOPES as readonly string[]).includes(s)),signature:await consentSignature(request,env,consent.handle),clientDomain:details.clientDomain,redirectIsLoopback:details.redirectIsLoopback
      },200,callbackOrigin);
      consent.headers.forEach((value,key)=>res.headers.append(key,value));
      return res;
    }
    if(!checkOrigin(request))return page('授权失败','<h1>授权来源无效</h1>',403);
    const declaredLength=Number(request.headers.get('content-length')??0);
    if(declaredLength>8192)return page('授权失败','<h1>授权表单过大</h1>',413);
    const rawBody=await request.text();
    if(new TextEncoder().encode(rawBody).length>8192)return page('授权失败','<h1>授权表单过大</h1>',413);
    if(!(request.headers.get('content-type')??'').startsWith('application/x-www-form-urlencoded'))
      return page('授权失败','<h1>授权表单格式不正确</h1>',400);
    const form=new URLSearchParams(rawBody);
    const handle=String(form.get('handle')??'');
    if(!/^[A-Za-z0-9_-]{1,2048}$/.test(handle))return page('授权已失效','<h1>授权已失效</h1><p>请从客户端重新开始连接。</p>',400);
    if(!safeEqual(String(form.get('consentSignature')??''),await consentSignature(request,env,handle)))return page('授权已失效','<h1>授权请求已改变</h1><p>请从客户端重新连接。</p>',403);
    if(form.get('decision')==='deny'){
      const denied=await oauth.denyConsent(request,handle);
      return consentRedirect(denied.headers,form.get('navigation')==='browser');
    }
    if(form.get('decision')!=='approve')return page('授权失败','<h1>无效授权操作</h1>',400);
    if(!await allowOAuthApproval(request,env))return page('授权已暂停','<h1>尝试次数过多</h1>',429);
    const selectedScopes=validateScopeSelection([...new Set(form.getAll('scope'))]);
    if(!selectedScopes)
      return page('授权失败','<h1>授权权限无效</h1><p>请从客户端重新开始连接。</p>',400);
    const renderRetry=async(error:string,status:number)=>{
      const parsed=await oauth.parseAuthRequest(request);
      const details=await oauth.describeConsent(parsed);
      return consentPage(request,env.ASSETS,{clientName:details.clientName,redirectHost:details.redirectHost,
        handle,scopes:selectedScopes,requestedScopes:(parsed.scope??[]).filter(s=>(OAUTH_SCOPES as readonly string[]).includes(s)),signature:await consentSignature(request,env,handle),error,clientDomain:details.clientDomain,redirectIsLoopback:details.redirectIsLoopback},status,new URL(parsed.redirectUri).origin);
    };
    if(!await consumeCapProof(env,form.get('capToken'),await oauthProofContext(handle)))
      return renderRetry('人机验证无效或已过期，请重新验证。',403);
    const attemptsKey=await rateLimitKey(request);
    const attempts=Number(await env.OAUTH_KV.get(attemptsKey)??'0');
    if(attempts>=MAX_AUTH_FAILURES)return page('授权已暂停','<h1>尝试次数过多</h1><p>请稍后重新发起授权。</p>',429);
    const supplied=String(form.get('secret')??'');
    if(!safeEqual(supplied,mainSecret(env))){
      await env.OAUTH_KV.put(attemptsKey,String(attempts+1),{expirationTtl:AUTH_FAILURE_TTL});
      return renderRetry('授权密钥不正确，请重试或取消。',401);
    }
    const approved=await oauth.approveConsent(request,handle,{scope:selectedScopes});
    const details=await oauth.describeConsent(approved.request);
    const actorId=crypto.randomUUID();
    await env.DB.prepare('INSERT INTO oauth_actor_names(actor_id,client_name,created_at) VALUES(?,?,?)')
      .bind(actorId,details.clientName.trim().slice(0,200)||'Unnamed Agent',new Date().toISOString()).run();
    const {redirectTo}=await oauth.completeAuthorization({
      request:approved.request,userId:'owner',metadata:{},scope:approved.request.scope,
      props:{actorId,clientName:details.clientName.trim().slice(0,200)}
    });
    await env.OAUTH_KV.delete(attemptsKey);
    approved.headers.set('location',redirectTo);
    return consentRedirect(approved.headers,form.get('navigation')==='browser');
  }catch(e){return oauthErrorResponse(e);}
}
let cachedProvider:{origin:string;value:OAuthProvider<Env>}|undefined;
function provider(env:Env,request:Request){
  const origin=env.MCP_BASE_URL?new URL(env.MCP_BASE_URL).origin:new URL(request.url).origin;
  if(cachedProvider?.origin===origin)return cachedProvider.value;
  const value=new OAuthProvider<Env>({
    apiRoute:'/mcp',
    apiHandler:{
      async fetch(mcpRequest:Request,requestEnv:Env,ctx:ExecutionContext & {props?:unknown;auth?:{scope?:string[];clientId?:string;token?:string;userId?:string}}){
        const pathname=new URL(mcpRequest.url).pathname;
        const scopes=ctx.auth?.scope??[];
        if(pathname.startsWith(PROVIDER_PREFIX)){
          const props=ctx.props&&typeof ctx.props==='object'?ctx.props as {actorId?:string}:{};
          // Knowledge writes through the Provider proxy wake the index scheduler like MCP writes.
          const response=await handleProviderRequest(mcpRequest,requestEnv,ctx.auth??{},'grant:'+String(props.actorId??'unknown'),
            ()=>ctx.waitUntil(scheduleIndexWork(requestEnv).catch(e=>console.error('Provider knowledge indexing failed',e))));
          // Provider commits register index jobs; wake the shared scheduler like Web writes do.
          if(mcpRequest.method==='POST'&&pathname.endsWith('/mutations/commit')&&response.status<400)
            ctx.waitUntil(scheduleIndexWork(requestEnv).catch(e=>console.error('Memory indexing failed',e)));
          return response;
        }
        if(pathname!=='/mcp')return new Response('Not Found',{status:404});
        // Knowledge-only, Memory-only and combined grants are all valid; tools check their own area.
        if(!scopes.includes('notes:read')&&!scopes.includes('memory:read'))return Response.json({error:'insufficient_scope'},{status:403});
        const props=ctx.props&&typeof ctx.props==='object'?ctx.props as {actorId?:string;clientName?:string}:{};
        if(props.actorId)ctx.waitUntil(rememberOAuthActor(requestEnv,props.actorId,ctx.auth?.clientId,props.clientName).catch(e=>console.error('Agent name sync failed',e)));
        // The modern SDK validates Mcp-Method/Mcp-Name against the body before
        // invoking this factory. Discovery and legacy clients keep the full catalog.
        const name=mcpRequest.headers.get('Mcp-Name');
        const requestedTool=mcpRequest.headers.get('MCP-Protocol-Version')==='2026-07-28'&&mcpRequest.headers.get('Mcp-Method')==='tools/call'&&name&&Object.hasOwn(TOOL_GUIDANCE,name)?name as RecalloomToolName:undefined;
        const actor='grant:'+String(props.actorId??'unknown');
        const memory=(write:boolean)=>oauthMemoryAccess(requestEnv,ctx.auth??{},actor,write);
        const handler=createMcpHandler(()=>createRecalloomServer(requestEnv,scopes,actor,()=>ctx.waitUntil(scheduleIndexWork(requestEnv).catch(e=>console.error('MCP indexing failed',e))),requestedTool,memory),{legacy:'stateless',maxRequestBodySize:MCP_MAX_REQUEST_BODY_SIZE});
        return handleMcpRequest(handler,mcpRequest);
      }
    },
    defaultHandler:{
      fetch(req:Request,e:Env){
        const path=new URL(req.url).pathname;
        if(path.startsWith('/api/'))return webApi.fetch(req,e);
        if(path==='/authorize')return authorize(req,e);
        if(path==='/health'||path==='/')return Response.json({name:'Recalloom',version:'0.1.0',mcp:origin+'/mcp',status:'production'},{headers:{'cache-control':'no-store'}});
        return new Response('Not Found',{status:404});
      }
    },
    authorizeEndpoint:'/authorize',
    tokenEndpoint:'/oauth/token',
    clientRegistrationEndpoint:'/oauth/register',
    scopesSupported:[...OAUTH_SCOPES],
    // All MCP sessions need read access; write permission is checked per tool.
    // Requiring both scopes here incorrectly rejects read-only OAuth grants.
    requiredScopes:['notes:read'],
    resourceMetadata:{resource:origin+'/mcp',authorization_servers:[origin],resource_name:'Recalloom'},
    // Match cf-browser-mcp: support both Client ID Metadata Documents and DCR.
    // Some CIMD origins (including ChatGPT) can block Cloudflare egress (HTTP 403).
    // Fail closed with a recoverable 503 on metadata errors; DCR remains available.
    clientIdMetadataDocumentEnabled:true,
    refreshTokenTTL:90*24*3600,
    refreshTokenIdleTTL:30*24*3600
  });
  cachedProvider={origin,value};
  return value;
}
export default {
  async fetch(request:Request,env:Env,ctx:ExecutionContext){
    const response=await provider(env,request).fetch(request,env,ctx);
    const path=new URL(request.url).pathname;
    // Knowledge and Memory writes wake the shared index scheduler; auth routes never do.
    if(path.startsWith('/api/')&&!path.startsWith('/api/auth/')&&!['GET','HEAD','OPTIONS'].includes(request.method)&&response.status<400)
      ctx.waitUntil(scheduleIndexWork(env).catch(e=>console.error('Background indexing failed',e)));
    return response;
  },
  async queue(batch:MessageBatch<unknown>,env:Env){
    for(const message of batch.messages){
      try{await consumeIndexWake(env,message.body);message.ack();}
      catch(error){console.error('Recalloom queue indexing failed',error);message.retry();}
    }
  },
  scheduled(event:ScheduledController,env:Env,ctx:ExecutionContext){
    ctx.waitUntil(processVectorDeleteJobs(env,5).then(x=>console.log('Recalloom vector cleanup',JSON.stringify(x))).catch(e=>console.error('Recalloom vector cleanup failed',e)));
    ctx.waitUntil((env.INDEX_QUEUE?scheduleIndexWork(env):processIndexJobs(env,5)).catch(e=>console.error('Recalloom indexing failed',e)));
    // Cron is the recovery path for Memory index jobs and vector garbage.
    ctx.waitUntil(drainMemoryIndex(env));
    ctx.waitUntil(cleanupIndexVectors(env).catch(e=>console.error('Index maintenance failed',e)));
    const time=new Date(event.scheduledTime);
    if(time.getUTCHours()===0&&time.getUTCMinutes()===0)ctx.waitUntil(pruneProcessedInteractions(env).catch(e=>console.error('Memory retention cleanup failed',e)));
    if(time.getUTCHours()===0&&time.getUTCMinutes()===0)ctx.waitUntil(pruneIndexRuns(env).catch(e=>console.error('Index history cleanup failed',e)));
    ctx.waitUntil(cleanupWebAuth(env).catch(e=>console.error('Recalloom Web auth cleanup failed',e)));
  }
} satisfies ExportedHandler<Env>;
