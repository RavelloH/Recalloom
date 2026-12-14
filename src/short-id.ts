import type {Env} from './types.js';
import {StorageError} from './types.js';
import {MemoryError,scopeRead,assertScopeRow,canManageMemory,type MemoryAccess} from './memory/access.js';

/* Short IDs. Every stable ID is a random v4 UUID, so its first 8 hex digits are 32 random
 * bits. Inputs accept a full UUID or a unique prefix of at least 8 hex digits; model-facing
 * text renders 8-character prefixes (longer only to separate IDs in the same response). Durable references
 * written into documents keep full UUIDs.
 *
 * Lookups are primary-key range scans (id >= p AND id < p||'g'): every UUID character
 * sorts below 'g', so the range is exactly "starts with p". LIKE is never used because
 * it cannot use the BINARY primary-key index. Full UUIDs never trigger a lookup. */

export const SHORT_ID_MIN=8;
const FULL_UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A proper prefix of the canonical 8-4-4-4-12 layout with at least 8 hex digits. */
const PREFIX=/^[0-9a-f]{8}(?:-(?:[0-9a-f]{1,4}(?:-(?:[0-9a-f]{1,4}(?:-(?:[0-9a-f]{1,4}(?:-[0-9a-f]{0,11})?)?)?)?)?)?)?$/i;
/** Advertised JSON Schema pattern: full UUID or a prefix of one. */
export const ID_REF_PATTERN='^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{0,4}){0,3}(?:-[0-9a-fA-F]{0,12})?$';
export const ID_REF_HINT='IDs accept a full UUID or a unique prefix of 8+ hex characters.';

export const isFullUuid=(value:string)=>FULL_UUID.test(value);
export function isShortIdRef(value:string){
 return value.length>=SHORT_ID_MIN&&value.length<36&&PREFIX.test(value)&&!value.endsWith('-');
}

/** Which ID families a lookup may see. Knowledge tools never learn Memory IDs and vice versa. */
export type IdFamily='knowledge'|'memory';
const KNOWLEDGE_TABLES=['records','folders','tasks','feed_items','smart_collections'];
const MEMORY_TABLES=['memory_entries','memory_scenes'];

function rangeSql(family:IdFamily,limit:number,includeArchived=false){
 const tables=family==='memory'?MEMORY_TABLES:KNOWLEDGE_TABLES;
 // Lower- and upper-case ranges: IDs are generated lower-case, but imported data could
 // differ and the BINARY range comparison is case-sensitive.
 return tables.map(t=>{
  const scope=family==='memory'?`scope_id=? AND ${t==='memory_entries'&&!includeArchived?"status<>'withdrawn' AND ":''}`:'';
  return `SELECT id FROM (SELECT id FROM ${t} WHERE ${scope}((id>=? AND id<?) OR (id>=? AND id<?)) LIMIT ${limit})`;
 }).join(' UNION ');
}
function rangeArgs(family:IdFamily,prefix:string,access?:MemoryAccess){
 const lo=prefix.toLowerCase(),up=prefix.toUpperCase();
 const one=[lo,lo+'g',up,up+'g'];
 return (family==='memory'?MEMORY_TABLES:KNOWLEDGE_TABLES).flatMap(()=>family==='memory'?[access!.scopeId,...one]:one);
}

/** Resolve prefixes in one D1 round trip. Unique → full ID; otherwise a StorageError. */
export async function resolveShortIds(env:Env,family:IdFamily,prefixes:string[],access?:MemoryAccess,includeArchived=false){
 const unique=[...new Set(prefixes)];
 const resolved=new Map<string,string>();
 if(!unique.length)return resolved;
 if(family==='memory'&&!access)throw new MemoryError('INSUFFICIENT_SCOPE');
 const statements=unique.map(p=>env.DB.prepare(rangeSql(family,2,Boolean(includeArchived&&access&&canManageMemory(access)))).bind(...rangeArgs(family,p,access)));
 // Validate the trusted scope and grant in the same snapshot as the lookup, before
 // returning either resolved IDs or ambiguity details. Archived scenes remain readable.
 if(family==='memory')statements.push(scopeRead(env,access!));
 const results=await env.DB.batch(statements);
 if(family==='memory')assertScopeRow(access!,results[unique.length]?.results[0] as {epoch:number;grant_ok:number|null}|undefined);
 unique.forEach((prefix,i)=>{
  const ids=[...new Set(((results[i]?.results??[]) as {id:string}[]).map(r=>r.id))]
   .filter(id=>id.toLowerCase().startsWith(prefix.toLowerCase()));
  if(!ids.length)throw new StorageError('ID_NOT_FOUND',`No ${family==='memory'?'memory':'knowledge'} object has the ID prefix ${prefix}`,{prefix});
  if(ids.length>1)throw new StorageError('AMBIGUOUS_ID',`ID prefix ${prefix} matches several objects; use more characters or the full UUID`,{prefix,candidates:ids});
  resolved.set(prefix,ids[0]!);
 });
 return resolved;
}

/** Display IDs: an 8-character prefix, lengthened only to separate IDs that collide within
 * the same response. Computed locally, with no D1 round trip on the recall path. A prefix
 * that is ambiguous library-wide (about N/2^32 per ID) is caught on input: resolution
 * returns AMBIGUOUS_ID with the full candidates, and full UUIDs always work. */
export function shortIdMap(ids:Iterable<string>){
 const out=new Map<string,string>();
 const unique=[...new Set([...ids].filter(isFullUuid))];
 for(const id of unique){
  const own=id.toLowerCase();
  let length=SHORT_ID_MIN;
  for(const other of unique){
   const lower=other.toLowerCase();
   if(lower===own)continue;
   let shared=0;while(shared<36&&lower[shared]===own[shared])shared++;
   length=Math.max(length,shared+1);
  }
  let short=id.slice(0,Math.min(36,length));
  if(short.endsWith('-'))short=id.slice(0,short.length+1);
  out.set(id,short);
 }
 return out;
}
export const displayId=(map:Map<string,string>,id:string)=>map.get(id)??id;

/* ---- Schema-guided expansion ------------------------------------------------------
 * Only fields that the tool's own JSON Schema declares as UUIDs are expanded, so
 * free-form strings (for example a task clientId) are never rewritten. */
type Json={[key:string]:any};
const isUuidNode=(node:unknown):boolean=>Boolean(node&&typeof node==='object'&&(node as Json).type==='string'&&(node as Json).format==='uuid');
type Ref={holder:any;key:string|number;kind:'value'|'key';value:string};

function collect(node:Json|undefined,value:unknown,root:Json,holder:any,key:string|number,refs:Ref[],depth=0){
 if(!node||depth>32)return;
 if(typeof node.$ref==='string'&&node.$ref.startsWith('#/$defs/'))node=root.$defs?.[node.$ref.slice(8)];
 if(!node)return;
 for(const branch of [...(node.anyOf??[]),...(node.oneOf??[]),...(node.allOf??[])])collect(branch,value,root,holder,key,refs,depth+1);
 if(isUuidNode(node)){
  if(typeof value==='string'&&isShortIdRef(value))refs.push({holder,key,kind:'value',value});
  return;
 }
 if(Array.isArray(value)){
  if(node.items&&typeof node.items==='object')value.forEach((item,i)=>collect(node!.items,item,root,value,i,refs,depth+1));
  return;
 }
 if(value&&typeof value==='object'){
  const object=value as Record<string,unknown>;
  for(const [k,v] of Object.entries(object)){
   const child=node.properties?.[k]??(node.additionalProperties&&typeof node.additionalProperties==='object'?node.additionalProperties:undefined);
   if(child)collect(child,v,root,object,k,refs,depth+1);
   if(isUuidNode(node.propertyNames)&&isShortIdRef(k))refs.push({holder:object,key:k,kind:'key',value:k});
  }
 }
}

/** True when the schema declares at least one UUID field (and therefore needs expansion). */
export function schemaHasIds(schema:Json):boolean{
 const seen=new Set<unknown>();
 const visit=(node:unknown):boolean=>{
  if(!node||typeof node!=='object'||seen.has(node))return false;
  seen.add(node);
  if(isUuidNode(node))return true;
  return Object.values(node as Json).some(visit);
 };
 return visit(schema);
}

/** Replace UUID-typed fields with a pattern that also admits short prefixes. */
export function widenIdSchema<T>(schema:T):T{
 const visit=(node:unknown):unknown=>{
  if(Array.isArray(node))return node.map(visit);
  if(!node||typeof node!=='object')return node;
  if(isUuidNode(node)){
   const {format,pattern,...rest}=node as Json;
   return {...rest,pattern:ID_REF_PATTERN};
  }
  return Object.fromEntries(Object.entries(node as Json).map(([k,v])=>[k,visit(v)]));
 };
 return visit(schema) as T;
}

/** Returns a copy of `raw` with every short ID in a UUID-typed field expanded. Full UUIDs
 * and inputs without short IDs return without touching D1. */
export async function expandShortIds(env:Env,family:IdFamily,schema:Json,raw:unknown,memoryAccess?:()=>Promise<MemoryAccess>,includeArchived=false):Promise<unknown>{
 if(!raw||typeof raw!=='object')return raw;
 const probe:Ref[]=[];
 collect(schema,raw,schema,null,'',probe);
 if(!probe.length)return raw;
 const copy=structuredClone(raw);
 const refs:Ref[]=[];
 collect(schema,copy,schema,null,'',refs);
 const resolved=await resolveShortIds(env,family,refs.map(r=>r.value),family==='memory'?await memoryAccess?.():undefined,includeArchived);
 // anyOf/oneOf may report the same field twice; apply each (holder,key,kind) once.
 const done=new Map<any,Set<string>>();
 for(const ref of refs){
  const mark=ref.kind+':'+String(ref.key),set=done.get(ref.holder)??new Set<string>();
  if(set.has(mark))continue;
  set.add(mark);done.set(ref.holder,set);
  const full=resolved.get(ref.value)!;
  if(ref.kind==='value')ref.holder[ref.key]=full;
  else if(ref.key!==full){
   if(Object.hasOwn(ref.holder,full))throw new StorageError('DUPLICATE_ID',`Both ${String(ref.key)} and ${full} refer to the same object`,{prefix:ref.key});
   ref.holder[full]=ref.holder[ref.key];delete ref.holder[ref.key];
  }
 }
 return copy;
}
