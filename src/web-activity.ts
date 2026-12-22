import type {Env} from './types.js';
import {StorageError} from './types.js';
import {activityQuery,type ActivityFilter} from './activity-query.js';
import {recordExtras} from './storage/internal.js';
import type {TaskActivity} from './activity-types.js';

export type ActivityItem={seq:number;revision:number|null;actor:string;actorName:string;actorKind:'user'|'agent'|'system'|'unknown';clientName:string|null;createdAt:string;entityType:string;entityId:string;recordId:string|null;operation:string;resourceName:string;details:Record<string,unknown>|null;category:string;resourceExists:boolean;recordKind:string|null};
type ActivityRow=Omit<ActivityItem,'details'|'resourceExists'>&{detailsJson:string;resourceExists:number};
const activityColumns='seq,revision,actor,actorName,actorKind,clientName,createdAt,recordId,operation,entityType,entityId,detailsJson,recordKind,resourceExists,resourceName,category';
function activityItem(row:ActivityRow):ActivityItem{
 const {detailsJson,...rest}=row;let details:Record<string,unknown>|null=null;
 try{const value:unknown=JSON.parse(detailsJson);if(value&&typeof value==='object'&&!Array.isArray(value))details=value as Record<string,unknown>;}catch{/* malformed historical event */}
 return {...rest,details,resourceExists:Boolean(row.resourceExists)};
}
/** UI-facing newest-first activity; the existing MCP incremental changes endpoint stays ascending. */
export async function recentActivity(env:Env,cursor?:string,limit=50,filter:ActivityFilter={}){
 const size=Math.max(1,Math.min(limit,200));
 const query=activityQuery(filter);
 const after=cursor===undefined?null:/^([0-9T:.Z-]{10,40})~(-?\d{1,16})$/.exec(cursor);
 if(cursor!==undefined&&!after)throw new StorageError('INVALID_ARGUMENT','Invalid activity cursor');
 const at=after?.[1]??null,seq=after?Number(after[2]):null;
 // Time first: Memory rows have no change_events sequence.
 const rows=await env.DB.prepare(query.prefix+` SELECT ${activityColumns} FROM filtered WHERE (? IS NULL OR createdAt<? OR (createdAt=? AND seq<?)) ORDER BY createdAt DESC,seq DESC LIMIT ?`)
  .bind(...query.values,at,at,at,seq,size+1).all<ActivityRow>();
 const items=rows.results.slice(0,size).map(activityItem);
 const hasMore=rows.results.length>size;
 return {items,page:{hasMore,nextCursor:hasMore?items.at(-1)!.createdAt+'~'+items.at(-1)!.seq:null}};
}

/** Compact projection for agents: what happened, without event payloads. */
export async function agentActivity(env:Env,cursor:string|undefined,limit:number,filter:ActivityFilter){
 const {items,page}=await recentActivity(env,cursor,limit,filter);
 return {items:items.map(item=>{
  const task=item.details?.taskActivity as TaskActivity|undefined,action=item.details?.action;
  return {at:item.createdAt,actor:item.actorName,actorKind:item.actorKind,
   actorKey:item.actorKind==='agent'&&item.clientName?.trim()?'client:'+item.clientName.trim():item.actorKind,
   category:item.category,operation:item.operation,entityType:item.entityType,id:item.entityId,name:item.resourceName,exists:item.resourceExists,
   ...(item.revision===null?{}:{revision:item.revision}),...(typeof action==='string'?{action}:{}),
   ...(task?{tasks:{created:task.created,completed:task.completed,reopened:task.reopened,removed:task.removed,updated:task.updated,titles:task.changes.slice(0,5).map(change=>change.title)}}:{})};
 }),page};
}

export async function activityDetail(env:Env,seq:number){
 const query=activityQuery(seq<0?{categories:['memory']}:{});
 const row=await env.DB.prepare(query.prefix+` SELECT ${activityColumns} FROM filtered WHERE seq=?`).bind(...query.values,seq).first<ActivityRow>();
 if(!row)throw new StorageError('ACTIVITY_NOT_FOUND');
 const item=activityItem(row);
 const record=item.entityType==='record'?await env.DB.prepare('SELECT folder_id AS folderId,name FROM records WHERE id=?').bind(item.entityId).first<{folderId:string|null;name:string}>():null;
 const path=record?await recordExtras(env,record.folderId,item.entityId):null;
 return {item,path:record&&path?path.path+(record.folderId?'/':'')+record.name:null};
}

/** Populate older OAuth actors after their next authenticated MCP call. */
const actorLookups=new WeakMap<Env['DB'],Map<string,Promise<boolean>>>();
export async function rememberOAuthActor(env:Env,actorId:string,clientId?:string,knownName?:string){
 if(!/^[a-f0-9-]{36}$/.test(actorId))return;
 let lookups=actorLookups.get(env.DB);
 if(!lookups){lookups=new Map();actorLookups.set(env.DB,lookups);}
 let pending=lookups.get(actorId);
 if(!pending){
  pending=populateOAuthActor(env,actorId,clientId,knownName);
  lookups.set(actorId,pending);
  if(lookups.size>512)lookups.delete(lookups.keys().next().value!);
 }
 try{
  if(!await pending&&lookups.get(actorId)===pending)lookups.delete(actorId);
 }catch(error){
  if(lookups.get(actorId)===pending)lookups.delete(actorId);
  throw error;
 }
}

async function populateOAuthActor(env:Env,actorId:string,clientId?:string,knownName?:string){
 const prior=await env.DB.prepare('SELECT 1 AS found FROM oauth_actor_names WHERE actor_id=?').bind(actorId).first();
 if(prior)return true;
 let name=knownName?.trim();
 if(!name&&clientId){
  let cursor:string|undefined;
  for(let page=0;page<5;page++){
   const result=await env.OAUTH_PROVIDER.listClients({limit:200,cursor});
   const client=result.items.find(entry=>entry.clientId===clientId);
   if(client){name=client.clientName?.trim()||undefined;break;}
   cursor=result.cursor;if(!cursor)break;
  }
 }
 if(!name)return false;
 await env.DB.prepare('INSERT OR IGNORE INTO oauth_actor_names(actor_id,client_name,created_at) VALUES(?,?,?)')
  .bind(actorId,name.slice(0,200),new Date().toISOString()).run();
 return true;
}
