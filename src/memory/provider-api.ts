import {z} from 'zod';
import type {Env} from '../types.js';
import {MemoryError} from './access.js';
import {oauthMemoryAccess,type OAuthCaller} from './auth.js';
import {contextSearch} from './recall.js';
import {appendInteractions,requestCandidates,commitCandidates,readReceipt} from './curation.js';
import {readScene} from './scenes.js';
import {memoryErrorStatus} from './web-routes.js';

/* Provider REST v1, served under the existing OAuth resource (/mcp/...), so Provider
 * tokens use the same audience and grants as MCP and never fall through to Web cookie
 * auth: the OAuth SDK rejects unauthenticated requests on /mcp/* before this runs. */

export const PROVIDER_PREFIX='/mcp/provider/v1/';
export const PROVIDER_PROTOCOL='recalloom-provider-v1';
const MAX_BODY=64_000;
const headers={'cache-control':'no-store','x-content-type-options':'nosniff','content-type':'application/json; charset=utf-8'};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers});
const error=(code:string,status:number)=>json({code},status);

async function readJson(request:Request){
 if(!(request.headers.get('content-type')??'').toLowerCase().startsWith('application/json'))throw new MemoryError('INVALID_CONTENT_TYPE');
 if(Number(request.headers.get('content-length')??0)>MAX_BODY)throw new MemoryError('PAYLOAD_TOO_LARGE');
 const text=await request.text();
 if(new TextEncoder().encode(text).length>MAX_BODY)throw new MemoryError('PAYLOAD_TOO_LARGE');
 try{return JSON.parse(text) as unknown;}catch{throw new MemoryError('INVALID_JSON');}
}

export async function handleProviderRequest(request:Request,env:Env,auth:OAuthCaller,actorId:string):Promise<Response>{
 const path=new URL(request.url).pathname.slice(PROVIDER_PREFIX.length);
 const scopes=auth.scope??[];
 try{
  if(path==='capabilities'&&request.method==='GET'){
   // Capability probe: configuration only, never private data.
   return json({protocol:PROVIDER_PROTOCOL,scopes:scopes.filter(s=>s.startsWith('memory:')||s.startsWith('notes:')),
    memoryIndex:Boolean(env.MEMORY_VECTORIZE),knowledgeIndex:Boolean(env.VECTORIZE),
    limits:{maxBodyBytes:MAX_BODY,defaultBudgetTokens:2500,defaultDeadlineMs:1500},
    endpoints:['GET capabilities','POST context/search','POST interactions/append','POST mutations/candidates','POST mutations/commit','GET mutations/:id','GET scenes/:id']});
  }
  if(path==='context/search'&&request.method==='POST'){
   const access=await oauthMemoryAccess(env,auth,actorId,false);
   return json(await contextSearch(env,access,await readJson(request),{knowledge:scopes.includes('notes:read')}));
  }
  // Curation writes need memory:write; the model never receives IDs, scopes or grants.
  const write=async()=>oauthMemoryAccess(env,auth,actorId,true);
  if(path==='interactions/append'&&request.method==='POST')return json(await appendInteractions(env,await write(),await readJson(request)));
  if(path==='mutations/candidates'&&request.method==='POST')return json(await requestCandidates(env,await write(),await readJson(request)));
  if(path==='mutations/commit'&&request.method==='POST')return json(await commitCandidates(env,await write(),await readJson(request)));
  const scene=/^scenes\/([0-9a-f-]{36})$/.exec(path);
  if(scene&&request.method==='GET')return json(await readScene(env,await oauthMemoryAccess(env,auth,actorId,false),scene[1]!));
  const receipt=/^mutations\/(cs:[0-9a-f-]{36})$/.exec(path);
  if(receipt&&request.method==='GET')return json(await readReceipt(env,await oauthMemoryAccess(env,auth,actorId,false),receipt[1]!));
  return error('NOT_FOUND',404);
 }catch(e){
  if(e instanceof MemoryError)return error(e.code,memoryErrorStatus(e.code));
  if(e instanceof z.ZodError)return json({code:'INVALID_ARGUMENT',issues:e.issues.slice(0,5).map(i=>i.path.join('.')+': '+i.message)},422);
  console.error('Provider request failed',e instanceof Error?e.name:'Unknown');
  return error('TRANSIENT',503);
 }
}
