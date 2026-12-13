import {z} from 'zod';
import type {Env} from '../types.js';
import {MemoryError} from './access.js';
import {oauthMemoryAccess,type OAuthCaller} from './auth.js';
import {contextSearch} from './recall.js';
import {appendInteractions,requestCandidates,commitCandidates,readReceipt} from './curation.js';
import {readScene} from './scenes.js';
import {memoryErrorStatus} from './web-routes.js';
import {StorageError} from '../types.js';
import {MCP_MAX_REQUEST_BODY_SIZE} from '../mcp-http.js';
import {knowledgeCall,knowledgeHelp,knowledgeSearch,boundResult} from '../provider-knowledge.js';
import {runTool,toolInfo,TOOL_NAMES} from '../mcp.js';
import type {RecalloomToolName} from '../mcp-guidance.js';

/* Provider REST v1, served under the existing OAuth resource (/mcp/...), so Provider
 * tokens use the same audience and grants as MCP and never fall through to Web cookie
 * auth: the OAuth SDK rejects unauthenticated requests on /mcp/* before this runs. */

export const PROVIDER_PREFIX='/mcp/provider/v1/';
export const PROVIDER_PROTOCOL='recalloom-provider-v1';
const MAX_BODY=64_000;
const activeMemoryCall=z.object({operation:z.string().min(1).max(64),args:z.record(z.string(),z.unknown()).default({})}).strict();
const activeMemoryHelp=z.object({operation:z.string().min(1).max(64).optional()}).strict();
const activeMemoryOperations=TOOL_NAMES.filter(n=>toolInfo(n).area==='memory');
const headers={'cache-control':'no-store','x-content-type-options':'nosniff','content-type':'application/json; charset=utf-8'};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers});
const error=(code:string,status:number)=>json({code},status);

async function readJson(request:Request,max=MAX_BODY){
 if(!(request.headers.get('content-type')??'').toLowerCase().startsWith('application/json'))throw new MemoryError('INVALID_CONTENT_TYPE');
 if(Number(request.headers.get('content-length')??0)>max)throw new MemoryError('PAYLOAD_TOO_LARGE');
 const text=await request.text();
 if(new TextEncoder().encode(text).length>max)throw new MemoryError('PAYLOAD_TOO_LARGE');
 try{return JSON.parse(text) as unknown;}catch{throw new MemoryError('INVALID_JSON');}
}

export async function handleProviderRequest(request:Request,env:Env,auth:OAuthCaller,actorId:string,onWrite?:()=>void,managementVersion?:number):Promise<Response>{
 const path=new URL(request.url).pathname.slice(PROVIDER_PREFIX.length);
 const scopes=auth.scope??[];
 try{
  if(path==='capabilities'&&request.method==='GET'){
   // Capability probe: configuration only, never private data.
   return json({protocol:PROVIDER_PROTOCOL,scopes:scopes.filter(s=>s.startsWith('memory:')||s.startsWith('notes:')),
    memoryIndex:Boolean(env.MEMORY_VECTORIZE),knowledgeIndex:Boolean(env.VECTORIZE),
    limits:{maxBodyBytes:MAX_BODY,maxKnowledgeBodyBytes:MCP_MAX_REQUEST_BODY_SIZE,defaultBudgetTokens:2500,defaultDeadlineMs:1500},
    endpoints:['GET capabilities','POST context/search','POST interactions/append','POST mutations/candidates','POST mutations/commit','GET mutations/:id','GET scenes/:id',
     'POST knowledge/search','POST knowledge/call','POST knowledge/help','POST memory/call','POST memory/help'],
    memoryManagement:scopes.includes('memory:read')&&scopes.includes('memory:write')&&managementVersion===2,
    knowledge:{read:scopes.includes('notes:read'),write:scopes.includes('notes:read')&&scopes.includes('notes:write')}});
  }
  // Knowledge: the same tool definitions, scope checks and errors as MCP. Tool-level
  // failures are results (HTTP 200) so the agent sees the code and message.
  if(path==='knowledge/call'&&request.method==='POST'){
   const outcome=await knowledgeCall(env,scopes,actorId,await readJson(request,MCP_MAX_REQUEST_BODY_SIZE),onWrite);
   return json(outcome.ok?{result:outcome.value}:{error:outcome.error});
  }
  if(path==='knowledge/help'&&request.method==='POST')return json(knowledgeHelp(scopes,await readJson(request)));
  if(path==='knowledge/search'&&request.method==='POST')return json(await knowledgeSearch(env,scopes,await readJson(request)));
  // Deliberate host-agent operations use the same registry, not the Curator plan protocol.
  if((path==='memory/call'||path==='memory/help')&&request.method==='POST'){
   if(!scopes.includes('memory:read'))return error('INSUFFICIENT_SCOPE',403);
   const allowed=(name:RecalloomToolName)=>name==='memory_evidence_candidates'?managementVersion===2:!toolInfo(name).write||scopes.includes('memory:write')&&(!['memory_record','memory_archive','memory_restore','memory_edit','memory_restructure','memory_identity','memory_archive_repair','memory_confirm_evidence','memory_forget','memory_scene_create','memory_scene_edit','memory_scene_members','memory_scene_checkpoint','memory_scene_forget'].includes(name)||managementVersion===2);
   if(path==='memory/help'){
    const input=activeMemoryHelp.parse(await readJson(request));
    const visible=activeMemoryOperations.filter(allowed);
    if(!input.operation)return json({operations:visible.map(name=>{const t=toolInfo(name);return {name,title:t.title,write:t.write,destructive:t.destructive};})});
    const name=visible.find(n=>n===input.operation);
    if(!name)return error('UNKNOWN_OPERATION',404);
    const info=toolInfo(name);return json({operation:name,description:info.description,write:info.write,destructive:info.destructive,arguments:info.inputSchema});
   }
   const input=activeMemoryCall.parse(await readJson(request));
   const name=activeMemoryOperations.find(n=>n===input.operation);
   if(!name)return json({error:{code:'UNKNOWN_OPERATION',message:'Unknown Memory operation; use memory/help.',retryable:false}});
   const outcome=boundResult(name,await runTool(env,scopes,actorId,name,input.args,{memory:write=>oauthMemoryAccess(env,auth,actorId,write,managementVersion),onWrite}));
   return json(outcome.ok?{result:outcome.value}:{error:outcome.error});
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
  if(e instanceof StorageError)return json({code:e.code,message:e.message,...(e.details?{details:e.details}:{})},e.code==='INSUFFICIENT_SCOPE'?403:/NOT_FOUND$/.test(e.code)?404:422);
  if(e instanceof z.ZodError)return json({code:'INVALID_ARGUMENT',issues:e.issues.slice(0,5).map(i=>i.path.join('.')+': '+i.message)},422);
  console.error('Provider request failed',e instanceof Error?e.name:'Unknown');
  return error('TRANSIENT',503);
 }
}
