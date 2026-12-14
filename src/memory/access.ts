import type {Env} from '../types.js';
import {sha256} from '../version.js';

/** Trusted service principal, constructed only by a server-side authorization adapter
 * (src/memory/auth.ts). No HTTP/MCP route may build this from client-supplied fields.
 * `grantId` is set for OAuth clients: revoking that grant fences its in-flight writes
 * without disturbing other clients. Owner Web sessions have no grant. */
export type MemoryAccess={scopeId:string;scopeEpoch:number;actorId:string;grantId?:string|null;managementVersion?:number};
/** Capability comes exclusively from the authenticated grant's server-created properties. */
export function requireMemoryManagement(a:MemoryAccess){
 if(a.grantId&&a.managementVersion!==2)throw new MemoryError('MEMORY_RECONSENT_REQUIRED','Reconnect Recalloom and approve Memory management access.');
}
export const canManageMemory=(a:MemoryAccess)=>!a.grantId||a.managementVersion===2;
export class MemoryError extends Error{
 constructor(readonly code:string,message=code){super(message);this.name='MemoryError';}
}
export const now=()=>new Date().toISOString();
/** Opaque storage key for a host session, namespaced by the authorized actor so two
 * clients reusing a session ID never share captured messages or the current scene. */
export const sessionKey=async(a:{actorId:string},sessionId:string)=>'s'+(await sha256(a.actorId+'\u0000'+sessionId)).slice(0,32);
export const q=(env:Env,sql:string,...args:unknown[])=>env.DB.prepare(sql).bind(...args);
/** Inserting 0 into a CHECK(id=1) table aborts the whole D1 batch when `condition` is false. */
export const guard=(env:Env,condition:string,...args:unknown[])=>q(env,'INSERT INTO memory_write_guard(id) SELECT 0 WHERE NOT ('+condition+')',...args);
const SCOPE_OK="EXISTS(SELECT 1 FROM memory_scopes WHERE id=? AND epoch=? AND status='active')";
const GRANT_OK="EXISTS(SELECT 1 FROM memory_grants WHERE scope_id=? AND grant_id=? AND revoked_at IS NULL)";
export const scopeRead=(env:Env,a:MemoryAccess)=>q(env,`SELECT s.epoch,(SELECT revoked_at IS NULL FROM memory_grants g WHERE g.scope_id=s.id AND g.grant_id=?) AS grant_ok
  FROM memory_scopes s WHERE s.id=? AND s.status='active'`,a.grantId??null,a.scopeId);
export function assertScopeRow(a:MemoryAccess,row:{epoch:number;grant_ok:number|null}|null|undefined){
 if(row?.epoch!==a.scopeEpoch||(a.grantId&&row.grant_ok!==1))throw new MemoryError('MEMORY_ACCESS_REVOKED');
}
export async function requireScope(env:Env,a:MemoryAccess){
 assertScopeRow(a,await scopeRead(env,a).first<{epoch:number;grant_ok:number|null}>());
}
/** Read data and authorization in one D1 snapshot. No private rows escape if the
 * grant was revoked or scope replaced before the batch starts. */
export async function readScopeBatch(env:Env,a:MemoryAccess,statements:D1PreparedStatement[]){
 const results=await env.DB.batch([...statements,scopeRead(env,a)]);
 assertScopeRow(a,results.at(-1)?.results[0] as {epoch:number;grant_ok:number|null}|undefined);
 return results.slice(0,-1);
}
/** Transactional re-check of scope epoch and, for OAuth clients, the grant. */
export const scopeGuard=(env:Env,a:MemoryAccess)=>a.grantId
 ?guard(env,SCOPE_OK+' AND '+GRANT_OK,a.scopeId,a.scopeEpoch,a.scopeId,a.grantId)
 :guard(env,SCOPE_OK,a.scopeId,a.scopeEpoch);
/** Map D1 guard/constraint failures to domain errors after re-checking access. */
export async function batchOrExplain(env:Env,a:MemoryAccess,statements:D1PreparedStatement[]){
 try{return await env.DB.batch(statements);}
 catch(error){
  await requireScope(env,a);
  const message=String(error instanceof Error?error.message:error);
  if(/memory_history_conflict|memory_history_guard/i.test(message))throw new MemoryError('HISTORY_CONFLICT');
  if(/memory_write_conflict|memory_write_guard/i.test(message))throw new MemoryError('STALE_REVISION');
  if(/UNIQUE constraint failed: memory_entries.scope_id, memory_entries.identity_key/i.test(message))throw new MemoryError('IDENTITY_CONFLICT');
  throw error;
 }
}
