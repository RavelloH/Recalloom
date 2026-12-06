import {z} from 'zod';
import type {Env} from '../types.js';
import {sha256} from '../version.js';
import {MemoryError,type MemoryAccess} from './access.js';
import {memoryTypes,normativeForces,memoryKeySchema,memoryOperationSchema} from './model.js';
import {intervalSchema,instantSchema} from './time.js';
import {registerMemorySource,commitMemoryMutation} from './store.js';

const requestId=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).describe('Stable client-generated idempotency key; reuse for exact retries.');
const evidenceText=z.string().trim().min(1).refine(s=>!s.includes('\u0000')&&new TextEncoder().encode(s).length<=16384,'Invalid evidence text')
 .describe('Quote the actual explicit user statement or correction from the current conversation, never your own inference. Client-attested, not independently verified.');
const evidence={requestId,evidenceText};
const content=z.string().trim().min(1).refine(s=>!s.includes('\u0000')&&new TextEncoder().encode(s).length<=16384,'Invalid memory body');
const reason=z.string().trim().min(1).max(500);
const target={id:z.string().uuid(),expectedStateRevision:z.number().int().positive(),...evidence};
export const memoryCreateInput=z.object({...evidence,type:z.enum(memoryTypes),title:z.string().trim().min(1).max(200),content,
 subjectId:memoryKeySchema.optional(),attributeKey:memoryKeySchema.optional(),qualifierKey:memoryKeySchema.optional(),
 cardinality:z.enum(['single','multi','none']).default('none'),normativeForce:z.enum(normativeForces).default('none'),reason,time:intervalSchema.optional(),historical:z.boolean().default(false)}).strict();
export const memoryUpdateInput=z.object({...target,kind:z.enum(['correct','supersede','refine']),content,title:z.string().trim().min(1).max(200).optional(),
 reason,normativeForce:z.enum(normativeForces).optional(),time:intervalSchema.optional()}).strict().refine(x=>x.kind!=='refine'||!x.time,'refine cannot change validity');
export const memoryReinforceInput=z.object(target).strict();
export const memoryInvalidateInput=z.object({...target,reason,validUntil:instantSchema.optional()}).strict();
export const memorySceneListInput=z.object({status:z.enum(['active','dormant','archived','all']).default('active'),limit:z.number().int().min(1).max(100).default(50)}).strict();

/** Trusted OAuth clients attest the quote as a user message, just as Provider clients attest
 * captured roles. No client can choose scope, actor, evidence IDs, or observation basis. */
export async function commitMcpMemory(env:Env,a:MemoryAccess,kind:'create'|'update'|'reinforce'|'invalidate',raw:unknown){
 if(!a.grantId)throw new MemoryError('INSUFFICIENT_SCOPE');
 const input=(kind==='create'?memoryCreateInput:kind==='update'?memoryUpdateInput:kind==='reinforce'?memoryReinforceInput:memoryInvalidateInput).parse(raw);
 const {requestId,evidenceText,...rest}=input;
 const sourceId='mcp:'+await sha256(JSON.stringify([a.grantId,requestId]));
 const op=kind==='create'?{op:'create',...rest,sourceIds:[sourceId]}:
  (()=>{const {id,kind:changeKind,...fields}=rest as typeof rest&{id:string;kind?:string};return {op:kind==='update'?changeKind:kind,targetId:id,...fields,sourceIds:[sourceId]};})();
 const operation=memoryOperationSchema.parse(op);
 await registerMemorySource(env,a,{id:sourceId,sourceKind:'interaction',basis:operation.op==='correct'?'user-corrected':'user-stated',content:evidenceText});
 return commitMemoryMutation(env,a,{mutationId:sourceId,operations:[operation]});
}
