import {z} from 'zod';
import {intervalSchema,instantSchema} from './time.js';
export const memoryTypes=['fact','episode','decision','preference','constraint','experience','intention'] as const;
export const memoryIdSchema=z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);
const content=z.string().min(1).refine(s=>s.trim().length>0&&!s.includes('\u0000')&&new TextEncoder().encode(s).length<=16384,'Invalid memory body');
const sources=z.array(memoryIdSchema).min(1).max(20).refine(ids=>new Set(ids).size===ids.length,'Duplicate source');
const target={targetId:memoryIdSchema,expectedStateRevision:z.number().int().min(1),sourceIds:sources};
const change={...target,content,title:z.string().trim().min(1).max(200).optional(),reason:z.string().trim().min(1).max(500)};
export const memoryOperationSchema=z.discriminatedUnion('op',[
 z.object({op:z.literal('create'),type:z.enum(memoryTypes),title:z.string().trim().min(1).max(200),content,
   subjectId:memoryIdSchema.optional(),attributeKey:memoryIdSchema.optional(),qualifierKey:memoryIdSchema.optional(),cardinality:z.enum(['single','multi','none']),
   sourceIds:sources,time:intervalSchema.optional(),historical:z.boolean().default(false)}).strict(),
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
