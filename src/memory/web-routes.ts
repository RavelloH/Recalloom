import {Hono} from 'hono';
import {z} from 'zod';
import type {Env} from '../types.js';
import type {WebSession} from '../web-auth.js';
import {ownerWebAccess} from './auth.js';
import {editMemoryEntry,memoryEditInput,memoryIdentityInput,reclassifyMemoryIdentity,memoryRepairArchiveInput,repairLegacyArchive,memoryConfirmEvidenceInput,confirmMemoryEvidence,memoryEvidenceCandidates,commitMemoryMutation,readMemoryEntry,registerMemorySource,changeMemoryTrust} from './store.js';
import {listMemoryEntries,memoryEntryHistory,memoryEntryEvidence,withdrawMemoryEntry,restoreMemoryEntry,forgetMemoryEntry,registerKeyAlias,memoryLineage} from './manage.js';
import {memoryTypes,normativeForces,memoryKeySchema,memoryIdSchema} from './model.js';
import {intervalSchema} from './time.js';
import {MemoryError} from './access.js';
import {memoryRestructureInput,restructureMemory} from './restructure.js';
import {exportMemorySnapshot,importMemorySnapshot} from './snapshot.js';
import {listScenes,readScene,updateScene,forgetScene,createScene,editScene,manageSceneMembers,editSceneCheckpoint,sceneHistory} from './scenes.js';
import {memoryDiagnostics} from './diagnostics.js';

/* Owner Web API for Memory, mounted under /api/memory. The parent Web API middleware has
 * already verified the session cookie and same-origin for mutations. Owner input is the
 * user's own statement, so it is admitted as a manual user-stated/user-corrected source. */

type Vars={webSession:WebSession};
export const memoryWebApi=new Hono<{Bindings:Env;Variables:Vars}>();
const noStore={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
const json=(value:unknown,status:200|201=200)=>Response.json(value,{status,headers:noStore});
const MAX_BODY=40000,MAX_SNAPSHOT=50_000_000;
async function body<T extends z.ZodTypeAny>(req:Request,schema:T):Promise<z.infer<T>>{
 if(!(req.headers.get('content-type')??'').toLowerCase().startsWith('application/json'))throw new MemoryError('INVALID_CONTENT_TYPE');
 if(Number(req.headers.get('content-length')??0)>MAX_BODY)throw new MemoryError('PAYLOAD_TOO_LARGE');
 const text=await req.text();
 if(new TextEncoder().encode(text).length>MAX_BODY)throw new MemoryError('PAYLOAD_TOO_LARGE');
 try{return schema.parse(JSON.parse(text));}catch(e){if(e instanceof SyntaxError)throw new MemoryError('INVALID_JSON');throw e;}
}
const access=(c:{env:Env;get:(k:'webSession')=>WebSession})=>ownerWebAccess(c.env,c.get('webSession').id);
const entryId=(raw:string)=>z.string().uuid().parse(raw);
const requestId=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).describe('Client idempotency key; retries with the same key return the original receipt.');
const memoryContent=z.string().min(1).max(16384);

memoryWebApi.post('/entries/restructure',async c=>json(await restructureMemory(c.env,await access(c),await body(c.req.raw,memoryRestructureInput))));
memoryWebApi.get('/entries',async c=>{
 const p=new URL(c.req.url).searchParams;
 return json(await listMemoryEntries(c.env,await access(c),{
  status:p.get('status')??undefined,type:p.get('type')??undefined,normativeForce:p.get('normativeForce')??undefined,
  query:p.get('query')??undefined,cursor:p.get('cursor')??undefined,limit:p.has('limit')?Number(p.get('limit')):undefined}));
});
memoryWebApi.get('/entries/:id',async c=>json(await readMemoryEntry(c.env,await access(c),entryId(c.req.param('id')),c.req.query('includeArchived')==='true')));
memoryWebApi.get('/entries/:id/lineage',async c=>json(await memoryLineage(c.env,await access(c),entryId(c.req.param('id')),{direction:c.req.query('direction')??'origins',...(c.req.query('afterId')?{afterId:c.req.query('afterId')}:{}),...(c.req.query('limit')?{limit:Number(c.req.query('limit'))}:{})})));
memoryWebApi.get('/entries/:id/evidence-candidates',async c=>json(await memoryEvidenceCandidates(c.env,await access(c),entryId(c.req.param('id')),{})));
memoryWebApi.post('/entries/:id/confirm-evidence',async c=>json(await confirmMemoryEvidence(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,memoryConfirmEvidenceInput))));
memoryWebApi.get('/entries/:id/history',async c=>json(await memoryEntryHistory(c.env,await access(c),entryId(c.req.param('id')))));

memoryWebApi.get('/entries/:id/history/:revision/evidence/:sourceId',async c=>json(await memoryEntryEvidence(
 c.env,await access(c),entryId(c.req.param('id')),z.coerce.number().int().positive().safe().parse(c.req.param('revision')),memoryIdSchema.parse(c.req.param('sourceId')))));

const createInput=z.object({
 requestId,type:z.enum(memoryTypes),title:z.string().trim().min(1).max(200),content:memoryContent,
 subjectId:memoryKeySchema.optional(),attributeKey:memoryKeySchema.optional(),qualifierKey:memoryKeySchema.optional(),
 cardinality:z.enum(['single','multi','none']).default('none'),normativeForce:z.enum(normativeForces).default('none'),time:intervalSchema.optional()
}).strict();
/** Owner adds a memory directly. The typed text is the evidence. */
memoryWebApi.post('/entries',async c=>{
 const input=await body(c.req.raw,createInput),a=await access(c),sourceId='web:'+input.requestId;
 await registerMemorySource(c.env,a,{id:sourceId,sourceKind:'manual',basis:'user-stated',content:input.title+'\n\n'+input.content});
 const {requestId:_,...op}=input;
 return json(await commitMemoryMutation(c.env,a,{mutationId:sourceId,operations:[{op:'create',...op,sourceIds:[sourceId]}]}),201);
});
const changeInput=z.object({
 requestId,kind:z.enum(['correct','supersede','refine']).describe('correct: the old statement was wrong; supersede: reality changed; refine: more precise, nothing changed in reality.'),
 expectedStateRevision:z.number().int().min(1),content:memoryContent,title:z.string().trim().min(1).max(200).optional(),
 reason:z.string().trim().min(1).max(500),normativeForce:z.enum(normativeForces).optional(),time:intervalSchema.optional()
}).strict().refine(x=>x.kind!=='refine'||!x.time,'refine cannot change validity');
memoryWebApi.post('/entries/:id/identity',async c=>json(await reclassifyMemoryIdentity(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,memoryIdentityInput))));
memoryWebApi.post('/entries/:id/archive-repair',async c=>json(await repairLegacyArchive(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,memoryRepairArchiveInput))));
memoryWebApi.post('/entries/:id/edit',async c=>json(await editMemoryEntry(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,memoryEditInput))));
memoryWebApi.post('/entries/:id/change',async c=>{
 const id=entryId(c.req.param('id')),input=await body(c.req.raw,changeInput),a=await access(c),sourceId='web:'+input.requestId;
 await registerMemorySource(c.env,a,{id:sourceId,sourceKind:'manual',basis:input.kind==='correct'?'user-corrected':'user-stated',content:input.content});
 const {requestId:_,kind,...rest}=input;
 return json(await commitMemoryMutation(c.env,a,{mutationId:sourceId,operations:[{op:kind,targetId:id,...rest,sourceIds:[sourceId]}]}));
});
const stateInput=z.object({expectedStateRevision:z.number().int().min(1),reason:z.string().trim().min(1).max(500)}).strict();
memoryWebApi.post('/entries/:id/archive',async c=>json(await withdrawMemoryEntry(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,stateInput))));
memoryWebApi.post('/entries/:id/withdraw',async c=>json(await withdrawMemoryEntry(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,stateInput))));
memoryWebApi.post('/entries/:id/restore',async c=>json(await restoreMemoryEntry(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,stateInput))));
memoryWebApi.post('/entries/:id/forget',async c=>json(await forgetMemoryEntry(c.env,await access(c),entryId(c.req.param('id')),
 await body(c.req.raw,z.object({expectedStateRevision:z.number().int().min(1),confirm:z.string(),dryRun:z.boolean().optional(),previewToken:z.string().optional()}).strict()))));
/** Owner confirms an entry as written, or flags it for review. Never reachable from agents. */
memoryWebApi.post('/entries/:id/trust',async c=>json(await changeMemoryTrust(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,z.unknown()))));
memoryWebApi.post('/aliases',async c=>json(await registerKeyAlias(c.env,await access(c),await body(c.req.raw,z.unknown()))));

/** HTTP status for domain errors. Cross-scope and forgotten IDs are indistinguishable (404). */
export function memoryErrorStatus(code:string):400|401|403|404|409|413|422{
 if(code==='MEMORY_NOT_FOUND'||code==='RESOURCE_NOT_FOUND')return 404;
 if(code==='MEMORY_ACCESS_REVOKED')return 401;
 if(code==='OWNER_REQUIRED'||code==='INSUFFICIENT_SCOPE'||code==='MEMORY_RECONSENT_REQUIRED')return 403;
 if(code==='PAYLOAD_TOO_LARGE')return 413;
 if(['STALE_REVISION','IDEMPOTENCY_CONFLICT','IDENTITY_CONFLICT','HISTORY_CONFLICT','SOURCE_ID_CONFLICT','SOURCE_FORGOTTEN',
  'IDENTITY_REQUIRES_REVIEW','IDENTITY_HISTORY_REQUIRES_REVIEW','SCENE_NAME_CONFLICT','SCENE_ARCHIVED','PREVIEW_CHANGED','ARCHIVE_REQUIRED','PREVIEW_REQUIRED','ARCHIVE_STATUS_UNKNOWN','MEMORY_ALREADY_WITHDRAWN','MEMORY_NOT_WITHDRAWN','MEMORY_NOT_ACTIVE','MEMORY_NOT_DISPUTED','MEMORY_TRUST_UNCHANGED','ALIAS_CYCLE','SNAPSHOT_CONFLICT','SNAPSHOT_CHANGED','STALE_CANDIDATES'].includes(code))return 409;
 if(code==='CANDIDATES_NOT_FOUND'||code==='MUTATION_NOT_FOUND'||code==='SCENE_NOT_FOUND')return 404;
 if(code==='CURATOR_OUTPUT_INVALID')return 422;
 if(code==='SNAPSHOT_TOO_LARGE')return 413;
 return 400;
}

memoryWebApi.get('/diagnostics',async c=>json(await memoryDiagnostics(c.env,await access(c))));
memoryWebApi.get('/scenes',async c=>{
 const p=new URL(c.req.url).searchParams;
 return json(await listScenes(c.env,await access(c),{status:p.get('status')??undefined,limit:p.has('limit')?Number(p.get('limit')):undefined}));
});
memoryWebApi.get('/scenes/:id/history',async c=>json(await sceneHistory(c.env,await access(c),entryId(c.req.param('id')),{...(c.req.query('stream')?{stream:c.req.query('stream')}:{}),...(c.req.query('beforeRevision')?{beforeRevision:Number(c.req.query('beforeRevision'))}:{}),...(c.req.query('limit')?{limit:Number(c.req.query('limit'))}:{})})));
memoryWebApi.get('/scenes/:id',async c=>json(await readScene(c.env,await access(c),entryId(c.req.param('id')))));
memoryWebApi.post('/scenes',async c=>json(await createScene(c.env,await access(c),await body(c.req.raw,z.unknown()))));
memoryWebApi.post('/scenes/:id/edit',async c=>json(await editScene(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,z.unknown()))));
memoryWebApi.post('/scenes/:id/members',async c=>json(await manageSceneMembers(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,z.unknown()))));
memoryWebApi.post('/scenes/:id/checkpoint',async c=>json(await editSceneCheckpoint(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,z.unknown()))));
memoryWebApi.post('/scenes/:id',async c=>json(await updateScene(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,z.unknown()))));
memoryWebApi.post('/scenes/:id/forget',async c=>json(await forgetScene(c.env,await access(c),entryId(c.req.param('id')),await body(c.req.raw,z.unknown()))));
/** Owner backup. The response may contain sensitive personal memory; never cache it. */
memoryWebApi.get('/snapshot',async c=>{
 const snapshot=await exportMemorySnapshot(c.env,await access(c));
 return new Response(JSON.stringify(snapshot),{headers:{...noStore,'content-type':'application/json; charset=utf-8',
  'content-disposition':'attachment; filename="recalloom-memory-'+snapshot.exportedAt.slice(0,10)+'.json"'}});
});
memoryWebApi.post('/snapshot/import',async c=>{
 if(Number(c.req.header('content-length')??0)>MAX_SNAPSHOT)throw new MemoryError('PAYLOAD_TOO_LARGE');
 const text=await c.req.text();
 if(new TextEncoder().encode(text).length>MAX_SNAPSHOT)throw new MemoryError('PAYLOAD_TOO_LARGE');
 let parsed:unknown;try{parsed=JSON.parse(text);}catch{throw new MemoryError('INVALID_JSON');}
 const input=z.object({bundle:z.unknown(),dryRun:z.boolean().default(true)}).strict().parse(parsed);
 return json(await importMemorySnapshot(c.env,await access(c),input.bundle,input.dryRun));
});
