import {z} from 'zod';
import {intervalSchema,instantSchema} from './time.js';
export const memoryTypes=['fact','episode','decision','preference','constraint','experience','intention'] as const;
export const normativeForces=['must_not','must','should','prefer','none'] as const;
export type NormativeForce=typeof normativeForces[number];
export const memoryIdSchema=z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);

/** Deterministic identity-key normalization. Models drift between `package_manager`,
 * `Package Manager` and `package-manager`; all of them resolve to one key before the
 * server computes an identity hash. Aliases (synonyms) are resolved separately per scope. */
export function normalizeKey(raw:string){
 return raw.normalize('NFKC').trim().toLowerCase()
  .replace(/[\s\-./]+/g,'_').replace(/_+/g,'_').replace(/^_|_$/g,'');
}
export const memoryKeySchema=z.string().max(200).transform(normalizeKey)
 .pipe(z.string().min(1).max(128).regex(/^[\p{L}\p{N}_:]+$/u,'Invalid memory key'));

// Prohibitions must reach the constraint channel even when the model labels them as a
// preference or forgets normativeForce. Over-recalling a rule is cheaper than missing one.
// Exclusions avoid common false friends: 不要求/不要紧, 不得不, 别人/特别/区别.
const PROHIBITION=/(禁止|严禁|切勿|请勿|不准|不许|不得(?!不)|不能再|暂不|先不要|先不|不开始|不要(?!求|紧|脸)|(?<![特区分级类差告识])别(?=再|去|直接|动|碰|用|把|让|在|给|改|删|提交|部署|推送)|\bnever\b|\bdo not\b|\bdon['’]t\b|\bmust not\b|\bnot allowed\b|\bforbidden\b)/iu;
const forceRank:Record<NormativeForce,number>={none:0,prefer:1,should:2,must:3,must_not:3};
// An assistant-reported experience is never a rule: "never use A again" in a report is a
// lesson, not the user's instruction, and must stay out of the constraint channel.
export function effectiveNormativeForce(type:typeof memoryTypes[number],declared:NormativeForce,title:string,content:string,reported=false):NormativeForce{
 if(reported)return 'none';
 if(type==='episode'||forceRank[declared]>=forceRank.should)return declared;
 return PROHIBITION.test(title+'\n'+content)?'should':declared;
}

const content=z.string().min(1).refine(s=>s.trim().length>0&&!s.includes('\u0000')&&new TextEncoder().encode(s).length<=16384,'Invalid memory body');
const sources=z.array(memoryIdSchema).min(1).max(20).refine(ids=>new Set(ids).size===ids.length,'Duplicate source');
const force=z.enum(normativeForces);
const target={targetId:memoryIdSchema,expectedStateRevision:z.number().int().min(1),sourceIds:sources};
const change={...target,content,title:z.string().trim().min(1).max(200).optional(),reason:z.string().trim().min(1).max(500),normativeForce:force.optional()};
export const memoryOperationSchema=z.discriminatedUnion('op',[
 z.object({op:z.literal('create'),type:z.enum(memoryTypes),title:z.string().trim().min(1).max(200),content,
   subjectId:memoryKeySchema.optional(),attributeKey:memoryKeySchema.optional(),qualifierKey:memoryKeySchema.optional(),cardinality:z.enum(['single','multi','none']),
   normativeForce:force.default('none'),reason:z.string().trim().min(1).max(500).optional(),sourceIds:sources,time:intervalSchema.optional(),historical:z.boolean().default(false)}).strict(),
 z.object({op:z.literal('correct'),...change,time:intervalSchema.optional()}).strict(),
 z.object({op:z.literal('supersede'),...change,time:intervalSchema.optional()}).strict(),
 z.object({op:z.literal('refine'),...change}).strict(),
 z.object({op:z.literal('reinforce'),...target}).strict(),
 z.object({op:z.literal('invalidate'),...target,reason:z.string().trim().min(1).max(500),validUntil:instantSchema.optional()}).strict()
]);
export const memoryPlanSchema=z.object({mutationId:memoryIdSchema,operations:z.array(memoryOperationSchema).min(1).max(20)}).strict().refine(p=>{
 const ids=p.operations.flatMap(o=>'targetId'in o?[o.targetId]:[]);
 return new Set(ids).size===ids.length;
},'Only one operation per existing entry per batch');
export type MemoryOperation=z.infer<typeof memoryOperationSchema>;
export type MemoryPlan=z.infer<typeof memoryPlanSchema>;
