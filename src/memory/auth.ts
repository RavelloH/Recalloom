import type {Env} from '../types.js';
import {MemoryError,now,q,type MemoryAccess} from './access.js';

/* The only constructors of MemoryAccess. Scope, actor and grant come from the
 * authenticated session or token record, never from request bodies or headers. */

export const OWNER_SCOPE='owner';
const GRANT_TOUCH_MS=3600_000;

async function ownerEpoch(env:Env){
 const row=await q(env,"SELECT epoch FROM memory_scopes WHERE id=? AND status='active'",OWNER_SCOPE).first<{epoch:number}>();
 if(!row)throw new MemoryError('MEMORY_ACCESS_REVOKED');
 return row.epoch;
}

/** Owner Web session (cookie + CSRF already verified by the Web API middleware). */
export async function ownerWebAccess(env:Env,sessionId:string):Promise<MemoryAccess>{
 return {scopeId:OWNER_SCOPE,scopeEpoch:await ownerEpoch(env),actorId:'web:owner:'+sessionId,grantId:null};
}

/** workers-oauth-provider access tokens are `{userId}:{grantId}:{secret}`. The provider has
 * already validated the token before our handler runs, so the grant ID is trustworthy. */
export function grantIdFromToken(token:string|undefined){
 const parts=(token??'').split(':');
 return parts.length===3&&/^[A-Za-z0-9_-]{1,256}$/.test(parts[1]!)?parts[1]!:null;
}
export type OAuthCaller={token?:string;scope?:string[];userId?:string};
export function hasMemoryScope(scopes:readonly string[],write:boolean){
 return scopes.includes('memory:read')&&(!write||scopes.includes('memory:write'));
}

/** OAuth client. Registers or refreshes the per-grant fence row; a grant that the owner
 * revoked stays revoked even if a stale token were somehow presented. */
export async function oauthMemoryAccess(env:Env,auth:OAuthCaller,actorId:string,write:boolean,managementVersion?:number):Promise<MemoryAccess>{
 const scopes=auth.scope??[];
 if(auth.userId!=='owner'||!hasMemoryScope(scopes,write))throw new MemoryError('INSUFFICIENT_SCOPE');
 const grantId=grantIdFromToken(auth.token);
 if(!grantId)throw new MemoryError('MEMORY_ACCESS_REVOKED');
 const capabilities=JSON.stringify(scopes.filter(s=>s.startsWith('memory:')).sort()),ts=now();
 const scoped=await q(env,`SELECT s.epoch,g.grant_id,g.actor_id,g.capabilities,g.last_seen_at,g.revoked_at
  FROM memory_scopes s LEFT JOIN memory_grants g ON g.scope_id=s.id AND g.grant_id=?
  WHERE s.id=? AND s.status='active'`,grantId,OWNER_SCOPE)
  .first<{epoch:number;grant_id:string|null;actor_id:string;capabilities:string;last_seen_at:string;revoked_at:string|null}>();
 if(!scoped)throw new MemoryError('MEMORY_ACCESS_REVOKED');
 const epoch=scoped.epoch,row=scoped.grant_id?scoped:null;
 if(row?.revoked_at)throw new MemoryError('MEMORY_ACCESS_REVOKED');
 if(!row){
  await q(env,`INSERT INTO memory_grants(scope_id,grant_id,actor_id,capabilities,created_at,last_seen_at) VALUES(?,?,?,?,?,?)
   ON CONFLICT(scope_id,grant_id) DO NOTHING`,OWNER_SCOPE,grantId,actorId,capabilities,ts,ts).run();
 }else if(row.capabilities!==capabilities||Date.parse(row.last_seen_at)<Date.now()-GRANT_TOUCH_MS){
  // Avoid a D1 write per request on the free plan: touch at most hourly.
  await q(env,'UPDATE memory_grants SET capabilities=?,last_seen_at=? WHERE scope_id=? AND grant_id=? AND revoked_at IS NULL',capabilities,ts,OWNER_SCOPE,grantId).run();
 }
 return {scopeId:OWNER_SCOPE,scopeEpoch:epoch,actorId,grantId,...(hasMemoryScope(scopes,true)&&managementVersion===2?{managementVersion:2}:{})};
}

/** Called when the owner revokes an OAuth grant, so in-flight Memory writes fail closed. */
export async function revokeMemoryGrant(env:Env,grantId:string){
 // Upsert: a request already past the token check must not create a fresh, unrevoked row.
 const ts=now();
 await q(env,`INSERT INTO memory_grants(scope_id,grant_id,actor_id,capabilities,created_at,last_seen_at,revoked_at) VALUES(?,?,'revoked','[]',?,?,?)
  ON CONFLICT(scope_id,grant_id) DO UPDATE SET revoked_at=COALESCE(memory_grants.revoked_at,excluded.revoked_at)`,OWNER_SCOPE,grantId,ts,ts,ts).run();
}
