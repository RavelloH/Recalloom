import {z} from 'zod';
import type {Env} from './types.js';
import {StorageError} from './types.js';
import {runTool,toolInfo,TOOL_NAMES,type ToolOutcome} from './mcp.js';
import type {RecalloomToolName} from './mcp-guidance.js';
import {MemoryError} from './memory/access.js';
import {search} from './search.js';
import {recordPaths} from './record-paths.js';
import {expandShortIds,shortIdMap,displayId} from './short-id.js';

/* Provider knowledge surface. The host agent gets MCP-equivalent knowledge capabilities
 * through one generic proxy instead of 40+ registered tools: every call runs the exact MCP
 * tool definition (scope check, short-ID expansion, validation, action, error mapping).
 * Memory-area tools are excluded: the Provider writes formal Memory only via the curator. */

/** Operations the proxy exposes: every non-Memory MCP tool. */
export const PROVIDER_OPERATIONS=TOOL_NAMES.filter(name=>toolInfo(name).area!=='memory');
const operationSet=new Set<string>(PROVIDER_OPERATIONS);
/** Provider responses go straight into a model context: refuse rather than flood it. */
export const MAX_RESULT_CHARS=60_000;
export const DEFAULT_READ_LINES=400;

const callInput=z.object({operation:z.string().min(1).max(64),args:z.record(z.string(),z.unknown()).default({})}).strict();
const helpInput=z.object({operation:z.string().min(1).max(64).optional()}).strict();
const searchInput=z.object({
 query:z.string().trim().min(1).max(4000),
 limit:z.number().int().min(1).max(10).default(5),
 folderId:z.string().regex(/^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{0,4}){0,3}(?:-[0-9a-fA-F]{0,12})?$/,'Folder UUID or 8+ character prefix').optional(),
 mode:z.enum(['metadata','literal','semantic','hybrid','auto']).default('auto')
}).strict();

const noMemory=()=>Promise.reject(new MemoryError('INSUFFICIENT_SCOPE'));
const unknown=(operation:string):ToolOutcome=>({ok:false,error:{code:'UNKNOWN_OPERATION',message:`Unknown knowledge operation ${operation}; call recalloom_knowledge_help for the list`,retryable:false}});
const readable=(scopes:readonly string[],name:RecalloomToolName)=>{
 const area=toolInfo(name).area;
 return area==='any'?scopes.includes('notes:read')||scopes.includes('memory:read'):scopes.includes('notes:read');
};

export async function knowledgeCall(env:Env,scopes:readonly string[],actor:string,raw:unknown,onWrite?:()=>void):Promise<ToolOutcome>{
 const input=callInput.parse(raw);
 if(!operationSet.has(input.operation))return unknown(input.operation);
 const name=input.operation as RecalloomToolName;
 let args=input.args;
 // Bounded default for whole-document reads; lineStart/maxLines continue explicitly.
 if(name==='read_record'&&args.maxLines===undefined&&!args.metadataOnly)args={...args,maxLines:DEFAULT_READ_LINES};
 const outcome=await runTool(env,scopes,actor,name,args,{memory:noMemory,onWrite});
 return boundResult(name,outcome);
}

/** Bound a tool result for model context. A write has already been applied, so an oversized
 * receipt is still a success (identifying scalar fields only) and never invites a retry. */
export function boundResult(name:RecalloomToolName,outcome:ToolOutcome):ToolOutcome{
 if(outcome.ok&&JSON.stringify(outcome.value).length>MAX_RESULT_CHARS){
  // A write has already been applied: report success with identifying fields only, so the
  // agent never retries a committed change because its receipt was large.
  if(toolInfo(name).write){
   const value=outcome.value&&typeof outcome.value==='object'?outcome.value as Record<string,unknown>:{};
   const keep=Object.fromEntries(Object.entries(value).filter(([,v])=>v===null||['string','number','boolean'].includes(typeof v)).filter(([,v])=>String(v).length<=500));
   return {ok:true,value:{...keep,resultTruncated:true,note:'Applied. The full result was too large to return; read the target to inspect it.'}};
  }
  return {ok:false,error:{code:'RESULT_TOO_LARGE',retryable:false,
   message:`The result exceeds ${MAX_RESULT_CHARS} characters. Narrow it: lineStart/maxLines for read_record, maxChars for read_many, limit for lists.`}};
 }
 return outcome;
}

export function knowledgeHelp(scopes:readonly string[],raw:unknown){
 const input=helpInput.parse(raw??{});
 const visible=PROVIDER_OPERATIONS.filter(name=>readable(scopes,name));
 if(!input.operation){
  const canWrite=scopes.includes('notes:write');
  return {operations:visible.map(name=>{const info=toolInfo(name);return {name,write:info.write,available:!info.write||info.area==='any'||canWrite,title:info.title};}),
   note:'Call recalloom_knowledge_help with an operation for its arguments. IDs accept a full UUID or a unique prefix of 8+ hex characters.'};
 }
 if(!visible.includes(input.operation as RecalloomToolName))throw new StorageError('UNKNOWN_OPERATION',`Unknown knowledge operation ${input.operation}`);
 const info=toolInfo(input.operation as RecalloomToolName);
 return {operation:info.name,write:info.write,destructive:info.destructive,description:info.description,arguments:info.inputSchema};
}

const trim=(text:string,max:number)=>{
 const flat=text.replace(/\s+/g,' ').trim();
 return flat.length<=max?flat:flat.slice(0,max-1)+'…';
};

/** Compact search for model context: short ID, full path, revision, line range and a short
 * excerpt per hit. Explicitly requested, so excerpts are allowed (never automatic). */
export async function knowledgeSearch(env:Env,scopes:readonly string[],raw:unknown){
 if(!scopes.includes('notes:read'))throw new StorageError('INSUFFICIENT_SCOPE','This operation requires notes:read');
 const parsed=searchInput.parse(raw);
 const input=parsed.folderId?await expandShortIds(env,'knowledge',{type:'object',properties:{folderId:{type:'string',format:'uuid'}}},parsed) as typeof parsed:parsed;
 const result=await search(env,{query:input.query,mode:input.mode,limit:input.limit,folderId:input.folderId});
 const ids=result.results.map(r=>r.id);
 const paths=await recordPaths(env,ids),shorts=shortIdMap(ids);
 const items=result.results.map(r=>{
  const hit=r as typeof r&{lineStart?:number;lineEnd?:number;snippet?:string};
  return {id:displayId(shorts,r.id),path:paths.get(r.id)??r.name,revision:r.revision,kind:r.kind,
   ...(hit.lineStart?{lineStart:hit.lineStart,lineEnd:hit.lineEnd}:{}),
   ...(hit.snippet?{excerpt:trim(hit.snippet,240)}:{})};
 });
 return {items,appliedLimit:result.appliedLimit,...(result.limitClamped?{limitClamped:true}:{}),
  ...(result.searchSettingsUnavailable?{searchSettingsUnavailable:true}:{}),
  ...(result.indexMayLag?{indexMayLag:true}:{}),...(result.degraded?{degraded:true}:{})};
}
