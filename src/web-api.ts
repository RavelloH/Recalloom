import {readRequestBody} from '@modelcontextprotocol/server';
import { smartTagStatus, restoreIgnoredTag, acceptAutoTags } from './tags/smart.js';
import { Hono } from 'hono';
import { z, ZodError } from 'zod';
import {getTag,queryTags} from './tags/catalog.js';
import {autoTaggingEnabled,setAutoTagging,indexQueuePaused,setIndexQueuePaused} from './background-controls.js';
import {assignTag,createTag,updateTag,tagImpact,mergeTag,deleteTag} from './tags/mutations.js';
import {queryTaggedRecords} from './tags/records.js';
import {tagColors,tagIdPattern} from './tag-model.js';
import type { Env } from './types.js';
import { StorageError } from './types.js';
import {isShortIdRef,resolveShortIds} from './short-id.js';
import {scheduleIndexWork} from './index-scheduler.js';
import * as store from './storage.js';
import {getTaskLists,getTaskView,getTaskItem} from './storage/tasks.js';
import * as lifecycle from './lifecycle.js';
import * as agent from './agent-tools.js';
import { search, searchGranularities, searchModes } from './search.js';
import {readSearchSettings,saveSearchSettings} from './search-settings.js';
import {processIndexJobs} from './indexing.js';
import {indexOverview,indexTasks,retryIndex,storageOverview,previewIndexRebuild,rebuildAllIndexes} from './index-observability.js';
import {recordRelations,graphView} from './graph.js';
import {resolveWikiReference,listWikiReferences,backfillWikiReferences} from './wiki-references.js';
import {recentActivity,activityDetail} from './web-activity.js';
import {activitySummary,activityFolders} from './activity-analytics.js';
import {recentUpdates} from './web-recent-updates.js';
import {collectionDescription,collectionDraftSchema,collectionInputSchema} from './collection-model.js';
import {parseCollectionDescription} from './collection-parser.js';
import {collectionResults,deleteCollection,getCollection,listCollections,resolveCollectionDraft,saveCollection} from './collections.js';
import {feedListInput,feedStateInput} from './feed-model.js';
import {listFeed,getFeedItem,updateFeedState} from './feed.js';
import {parsePublicImageUrl,proxyRemoteImage,privateImageResponse} from './link-image-proxy.js';
import {revokeMemoryGrant} from './memory/auth.js';
import {memoryWebApi,memoryErrorStatus} from './memory/web-routes.js';
import {MemoryError} from './memory/access.js';
import { capChallenge,capRedeem,oauthProofContext,webLogin,session,logout,listWebSessions,revokeWebSession,checkOrigin,cookie,WEB_COOKIE,type WebSession } from './web-auth.js';

type Vars={webSession:WebSession};
export const webApi=new Hono<{Bindings:Env;Variables:Vars}>().basePath('/api');
const uuid=z.string().uuid();
const limit=z.coerce.number().int().min(1).max(200).optional();
const status=z.enum(['draft','active','completed','superseded','archived']);
const taskStatus=z.enum(['todo','in_progress','blocked','done','cancelled']);
const recordKind=z.enum(['document','task_list']);
const tagId=z.string().regex(tagIdPattern);
const tagParams=z.object({id:tagId});
const tagFields={kind:z.enum(['smart','fixed']).optional(),name:z.string().min(1).max(64),description:z.string().max(2000).optional(),color:z.enum(tagColors).optional(),aliases:z.array(z.string().min(1).max(64)).optional()};
const idSchema=z.object({id:uuid});
const noStore={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
const err=(code:string,status:400|401|403|404|405|409|413|422|429|500|503=400,message?:string,details?:unknown)=>Response.json({code,...(message?{message}:{}),...(details===undefined?{}:{details})},{status,headers:noStore});
const parseQuery=<T extends z.ZodTypeAny>(url:string,schema:T):z.infer<T>=>{
  const entries=new URL(url).searchParams;
  return schema.parse(Object.fromEntries(entries.entries()));
};
async function jsonBody<T extends z.ZodTypeAny>(req:Request,schema:T,max=520000):Promise<z.infer<T>>{
  if(!(req.headers.get('content-type')??'').toLowerCase().startsWith('application/json'))throw new StorageError('INVALID_CONTENT_TYPE');
  const read=await readRequestBody(req,max);
  if(read.tooLarge)throw new StorageError('PAYLOAD_TOO_LARGE');
  try{return schema.parse(JSON.parse(read.text));}
  catch(e){if(e instanceof SyntaxError)throw new StorageError('INVALID_JSON');throw e;}
}
const body=<T extends z.ZodTypeAny>(schema:T,max?:number)=>(req:Request)=>jsonBody(req,schema,max);
// 500000 content characters take up to 3 UTF-8 bytes each, plus the other fields.
const CONTENT_BODY_MAX=1_600_000;
const inputTask=z.object({title:z.string().trim().min(1).max(500).optional(),details:z.string().max(50000).optional(),status:taskStatus.optional(),priority:z.number().int().min(-10).max(10).optional()}).strict();
const activityFilter=z.object({from:z.string().max(10).optional(),to:z.string().max(10).optional(),timeZone:z.string().max(100).optional(),actor:z.string().max(300).optional(),categories:z.string().transform(value=>value?value.split(','):[]).pipe(z.array(z.enum(['document','task','organization','memory'])).max(4)).optional(),query:z.string().trim().max(200).optional(),folderId:uuid.optional()});
const taskViewQuery=z.object({recordId:uuid.optional(),folderId:uuid.optional(),query:z.string().trim().max(200).optional(),limit,cursor:z.string().max(4096).optional(),
  statuses:z.string().transform(v=>v.split(',')).pipe(z.array(taskStatus).min(1).max(5)).optional(),order:z.enum(['canonical','board']).optional()
}).strict().refine(v=>!(v.recordId&&v.folderId),{message:'Choose recordId or folderId, not both'});
const asJson=(result:unknown,status:200|201=200)=>Response.json(result,{status,headers:noStore});
const actor=(s:WebSession)=>'web:owner:'+s.id;
webApi.onError((e)=>{
  if(e instanceof ZodError)return err('INVALID_ARGUMENT',400,e.issues.map(i=>i.path.join('.')+': '+i.message).join('; ').slice(0,600));
  if(e instanceof StorageError){
    const code=e.code;
    const status=code==='ID_NOT_FOUND'||code==='RECORD_NOT_FOUND'||code==='TASK_NOT_FOUND'||code==='FOLDER_NOT_FOUND'||code==='REVISION_NOT_FOUND'||code==='PATH_NOT_FOUND'||code==='ACTIVITY_NOT_FOUND'||code==='TAG_NOT_FOUND'||code==='COLLECTION_NOT_FOUND'||code==='FEED_ITEM_NOT_FOUND'||code==='FEED_TARGET_NOT_FOUND' ?404
      :code==='AMBIGUOUS_ID'||code==='VERSION_CONFLICT'||code==='ORDER_VERSION_CONFLICT'||code==='TASK_ORDER_CONFLICT'||code==='TASK_ID_CONFLICT'||code==='IDEMPOTENCY_CONFLICT'||code==='METADATA_CONFLICT'||code==='PATH_CONFLICT'||code==='RECORD_NOT_ARCHIVED'||code==='RESTORE_DESTINATION_REQUIRED'||code==='STALE_DELETE_PREVIEW'||code==='TAG_NAME_CONFLICT'||code==='SNAPSHOT_TAG_CONFLICT'||code==='FEED_IDEMPOTENCY_CONFLICT'?409
      :code==='CONTENT_TOO_LARGE'||code==='PAYLOAD_TOO_LARGE'?413:code==='FEED_RATE_LIMIT'?429:code==='COLLECTION_PARSE_UNAVAILABLE'?503:400;
    return err(code,status,e.message,e.details);
  }
  if(e instanceof MemoryError)return err(e.code,memoryErrorStatus(e.code));
  if(e instanceof Error&&/UNIQUE constraint failed/.test(e.message))return err('PATH_CONFLICT',409);
  console.error('Recalloom Web API request failed',e instanceof Error?e.name:'Unknown');
  return err('INTERNAL_ERROR',500);
});
webApi.use('*',async(c,next)=>{
  const path=c.req.path,method=c.req.method;
  // Always restrict browser credential-bearing mutations to the same origin.
  if(!['GET','HEAD','OPTIONS'].includes(method)&&!checkOrigin(c.req.raw))return err('INVALID_ORIGIN',403);
  if(method==='OPTIONS')return err('METHOD_NOT_ALLOWED',405);
  if((path==='/api/auth/cap/challenge'||path==='/api/auth/cap/redeem'||path==='/api/auth/login'||/^\/api\/auth\/oauth-cap\/[A-Za-z0-9_-]{1,2048}\/(challenge|redeem)$/.test(path))&&method==='POST')return next();
  let renewal:{token:string;expiresAt:number}|undefined;
  const who=await session(c.req.raw,c.env,(token,expiresAt)=>{renewal={token,expiresAt};});
  if(!who)return err('UNAUTHORIZED',401);
  c.set('webSession',who);
  await next();
  if(renewal&&!c.res.headers.has('set-cookie'))c.header('set-cookie',cookie(renewal.token,renewal.expiresAt));
});
webApi.post('/auth/cap/challenge',(c)=>capChallenge(c.req.raw,c.env));
webApi.post('/auth/cap/redeem',async(c)=>capRedeem(c.req.raw,c.env,await jsonBody(c.req.raw,z.unknown(),16000)));
webApi.post('/auth/oauth-cap/:handle/challenge',async(c)=>{
 const handle=c.req.param('handle');
 if(!/^[A-Za-z0-9_-]{1,2048}$/.test(handle))return err('INVALID_CONSENT',400);
 return capChallenge(c.req.raw,c.env,await oauthProofContext(handle));
});
webApi.post('/auth/oauth-cap/:handle/redeem',async(c)=>{
 const handle=c.req.param('handle');
 if(!/^[A-Za-z0-9_-]{1,2048}$/.test(handle))return err('INVALID_CONSENT',400);
 return capRedeem(c.req.raw,c.env,await jsonBody(c.req.raw,z.unknown(),16000),await oauthProofContext(handle));
});
webApi.post('/auth/login',async(c)=>webLogin(c.req.raw,c.env,await jsonBody(c.req.raw,
  z.object({secret:z.string().min(1).max(4096),capToken:z.string().min(1).max(2048)}).strict(),8192)));
webApi.get('/auth/session',(c)=>asJson({authenticated:true,session:c.get('webSession')}));
/** Private image proxy: global session middleware authenticates before this route.
 * It never redirects clients to third-party images or serves SVG/HTML under the same origin.
 */
webApi.get('/link-image',async(c)=>{
 const params=parseQuery(c.req.url,z.object({url:z.string().min(10).max(4096),site:z.string().max(2048).optional()}));
 if(!parsePublicImageUrl(params.url))return err('INVALID_PUBLIC_IMAGE_URL',400);
 const site=params.site?parsePublicImageUrl(params.site):null;
 if(params.site&&!site)return err('INVALID_PUBLIC_SITE_URL',400);
 let image=await proxyRemoteImage(params.url);
 // Link icons sometimes point to stale CDN paths. Only an explicitly
 // supplied public site origin can be used for a controlled favicon fallback.
 if(!image&&site){
  const fallback=new URL('/favicon.ico',site).href;
  if(fallback!==params.url)image=await proxyRemoteImage(fallback);
 }
 if(!image)return err('IMAGE_UNAVAILABLE',404);
 return privateImageResponse(image);
});
webApi.post('/auth/logout',async(c)=>{
  await logout(c.env,c.get('webSession').id);
  const response=asJson({loggedOut:true});response.headers.append('set-cookie',cookie('',undefined));return response;
});
webApi.get('/auth/sessions',async(c)=>{
  const result=await listWebSessions(c.env);
  return asJson({...result,currentSessionId:c.get('webSession').id});
});
webApi.delete('/auth/sessions/:id',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const result=await revokeWebSession(c.env,id);
  const response=asJson(result);
  if(id===c.get('webSession').id)response.headers.append('set-cookie',cookie('',undefined));
  return response;
});
/** The Web owner can manage only their own OAuth grants; never expose token material. */
webApi.get('/auth/oauth-grants',async(c)=>{
  const query=parseQuery(c.req.url,z.object({cursor:z.string().max(2048).optional()}));
  const grants=await c.env.OAUTH_PROVIDER.listUserGrants('owner',{limit:50,cursor:query.cursor});
  const clients=await c.env.OAUTH_PROVIDER.listClients({limit:200});
  const names=new Map(clients.items.map(x=>[x.clientId,x.clientName]));
  return asJson({items:grants.items.map(g=>({
    id:g.id,clientId:g.clientId,clientName:names.get(g.clientId)||'未命名 Agent',
    scope:g.scope,createdAt:g.createdAt,expiresAt:g.expiresAt??null,
    redirectHost:(()=>{try{return new URL(g.redirectUri??'').hostname;}catch{return null;}})()
  })),cursor:grants.cursor??null});
});
webApi.delete('/auth/oauth-grants/:id',async(c)=>{
  const id=z.string().min(1).max(256).regex(/^[a-zA-Z0-9_-]+$/).parse(c.req.param('id'));
  // A grant must be verified as owned by the current instance owner before revocation.
  let cursor:string|undefined,found=false;
  for(let page=0;page<20;page++){
    const result=await c.env.OAUTH_PROVIDER.listUserGrants('owner',{limit:100,cursor});
    if(result.items.some(g=>g.id===id)){found=true;break;}
    cursor=result.cursor;
    if(!cursor)break;
  }
  if(!found)return err('GRANT_NOT_FOUND',404);
  // Fence the grant's in-flight Memory writes before its tokens disappear.
  await revokeMemoryGrant(c.env,id);
  await c.env.OAUTH_PROVIDER.revokeGrant(id,'owner');
  return asJson({revoked:true,id});
});
webApi.route('/memory',memoryWebApi);
/** Homepage-only read model: latest content revisions, one row per active record. */
webApi.get('/recent-updates',async(c)=>{
 const q=parseQuery(c.req.url,z.object({limit:z.coerce.number().int().min(1).max(30).optional()}));
 return asJson(await recentUpdates(c.env,q.limit??8));
});
webApi.get('/folders',async(c)=>{
  const q=parseQuery(c.req.url,z.object({parentId:uuid.nullable().optional(),limit,cursor:z.string().max(4096).optional(),query:z.string().max(200).optional(),sort:z.enum(['name','updated']).optional()}));
  return asJson(await store.browse(c.env,q.parentId??null,q.limit,q.cursor,{query:q.query,sort:q.sort}));
});
webApi.get('/archives',async(c)=>{
  const q=parseQuery(c.req.url,z.object({limit,cursor:z.string().max(4096).optional(),query:z.string().max(200).optional(),kind:recordKind.optional(),sort:z.enum(['archived','oldest','name','path']).optional()}));
  return asJson(await store.archivedRecords(c.env,q.limit,q.cursor,q.query,q.kind,q.sort));
});
webApi.get('/folders/:id',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const item=await c.env.DB.prepare('SELECT id,parent_id AS parentId,name,description,metadata_revision AS metadataRevision,updated_at AS updatedAt FROM folders WHERE id=?').bind(id).first();
  return item?asJson(item):err('FOLDER_NOT_FOUND',404);
});
webApi.post('/folders',async(c)=>{
  const v=await body(z.object({name:z.string().trim().min(1).max(180),parentId:uuid.nullable().optional(),description:z.string().max(5000).optional()}).strict())(c.req.raw);
  return asJson(await store.createFolder(c.env,v.name,v.parentId??null,v.description,actor(c.get('webSession'))),201);
});
webApi.patch('/folders/:id',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const v=await body(z.object({name:z.string().trim().min(1).max(180).optional(),parentId:uuid.nullable().optional(),description:z.string().max(5000).optional(),expectedMetadataRevision:z.number().int().positive()}).strict())(c.req.raw);
  return asJson(await store.manageFolder(c.env,id,v,actor(c.get('webSession'))));
});
webApi.get('/folders/:id/delete-preview',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const q=parseQuery(c.req.url,z.object({expectedMetadataRevision:z.coerce.number().int().positive()}));
  return asJson(await lifecycle.previewDeleteFolder(c.env,id,q.expectedMetadataRevision));
});
webApi.delete('/folders/:id',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const payload=await body(z.object({expectedMetadataRevision:z.number().int().positive(),previewToken:z.string().regex(/^[a-f0-9]{64}$/)}).strict())(c.req.raw);
  return asJson(await lifecycle.deleteFolder(c.env,id,payload.expectedMetadataRevision,payload.previewToken,actor(c.get('webSession'))));
});
webApi.get('/paths',async(c)=>{
  const q=parseQuery(c.req.url,z.object({path:z.string().startsWith('/').max(2048)}));
  return asJson(await store.resolvePath(c.env,q.path));
});
webApi.post('/records',async(c)=>{
  const v=await body(z.object({folderId:uuid.nullable().optional(),name:z.string().trim().min(1).max(180),kind:recordKind.optional(),description:z.string().max(5000).optional(),content:z.string().max(500000).optional(),tags:z.array(z.string().min(1).max(64)).max(32).optional()}).strict(),CONTENT_BODY_MAX)(c.req.raw);
  return asJson(await store.createRecord(c.env,v,actor(c.get('webSession'))),201);
});
webApi.get('/records/:id',async(c)=>{
  const ref=c.req.param('id');
  const id=isShortIdRef(ref)?(await resolveShortIds(c.env,'knowledge',[ref])).get(ref)!:idSchema.parse(c.req.param()).id;
  const q=parseQuery(c.req.url,z.object({revision:z.coerce.number().int().positive().optional(),metadataOnly:z.enum(['true','false']).optional(),lineStart:z.coerce.number().int().positive().optional(),maxLines:z.coerce.number().int().min(1).max(2000).optional()}));
  return asJson(await store.readRecord(c.env,id,{revision:q.revision,metadataOnly:q.metadataOnly==='true',lineStart:q.lineStart,maxLines:q.maxLines}));
});
webApi.patch('/records/:id/content',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const v=await body(z.object({expectedRevision:z.number().int().positive(),content:z.string().max(500000),message:z.string().max(500).optional(),dryRun:z.boolean().optional()}).strict(),CONTENT_BODY_MAX)(c.req.raw);
  return asJson(await store.editRecord(c.env,id,v.expectedRevision,v.content,v.message??'Edited in Web UI',actor(c.get('webSession')),v.dryRun??false));
});
webApi.patch('/records/:id/meta',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const v=await body(z.object({name:z.string().trim().min(1).max(180).optional(),folderId:uuid.nullable().optional(),status:status.optional(),description:z.string().max(5000).optional(),expectedMetadataRevision:z.number().int().positive()}).strict())(c.req.raw);
  return asJson(await store.updateMeta(c.env,id,v,actor(c.get('webSession'))));
});
webApi.get('/records/:id/deletion-preview',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const q=parseQuery(c.req.url,z.object({expectedMetadataRevision:z.coerce.number().int().positive(),expectedRevision:z.coerce.number().int().positive()}));
  return asJson(await lifecycle.deleteArchivedRecord(c.env,id,q.expectedMetadataRevision,q.expectedRevision,true,actor(c.get('webSession'))));
});
webApi.delete('/records/:id',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const v=await body(z.object({expectedMetadataRevision:z.number().int().positive(),expectedRevision:z.number().int().positive()}).strict())(c.req.raw);
  return asJson(await lifecycle.deleteArchivedRecord(c.env,id,v.expectedMetadataRevision,v.expectedRevision,false,actor(c.get('webSession'))));
});
webApi.post('/records/:id/tags',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const v=await body(z.object({tag:z.string().trim().min(1).max(64).optional(),tagId:tagId.optional(),action:z.enum(['add','remove']),expectedMetadataRevision:z.number().int().positive()}).strict().refine(value=>Boolean(value.tag)!==Boolean(value.tagId),'Choose tag or tagId'))(c.req.raw);
  return asJson(await assignTag(c.env,id,v,actor(c.get('webSession'))));
});
webApi.get('/records/:id/outline',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const q=parseQuery(c.req.url,z.object({revision:z.coerce.number().int().positive().optional(),limit:z.coerce.number().int().min(1).max(200).optional(),cursor:z.coerce.number().int().nonnegative().optional()}));
  return asJson(await agent.getOutline(c.env,id,q.revision,q.limit,q.cursor));
});
webApi.get('/records/:id/editors',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  return asJson(await store.listRecordEditors(c.env,id));
});
webApi.get('/records/:id/versions',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const q=parseQuery(c.req.url,z.object({cursor:z.coerce.number().int().positive().optional(),limit}));
  return asJson(await store.listVersions(c.env,id,q.limit,q.cursor));
});
webApi.get('/records/:id/diff',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const q=parseQuery(c.req.url,z.object({from:z.coerce.number().int().positive(),to:z.coerce.number().int().positive()}));
  return asJson(await agent.diffRevisions(c.env,id,q.from,q.to));
});
webApi.post('/records/:id/restore',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const v=await body(z.object({targetRevision:z.number().int().positive(),expectedRevision:z.number().int().positive()}).strict())(c.req.raw);
  return asJson(await store.restoreRecord(c.env,id,v.targetRevision,v.expectedRevision,actor(c.get('webSession'))));
});
webApi.post('/wiki/reindex',async(c)=>{
 const v=await body(z.object({cursor:uuid.optional(),limit:z.number().int().min(1).max(10).optional()}).strict())(c.req.raw);
 return asJson(await backfillWikiReferences(c.env,store.resolvePath,v));
});
webApi.get('/wiki/resolve',async(c)=>{
 const q=parseQuery(c.req.url,z.object({target:z.string().min(1).max(2048),sourceId:uuid.optional()}));
 return asJson(await resolveWikiReference(c.env,q.target,store.resolvePath,q.sourceId));
});
webApi.get('/records/:id/wiki-references',async(c)=>{
 const id=idSchema.parse(c.req.param()).id;
 return asJson(await listWikiReferences(c.env,id));
});
webApi.get('/records/:id/relations',async(c)=>{
 const id=idSchema.parse(c.req.param()).id;
 const q=parseQuery(c.req.url,z.object({semantic:z.enum(['true','false']).optional(),limit:z.coerce.number().int().min(1).max(25).optional()}));
 return asJson(await recordRelations(c.env,id,{semantic:q.semantic!=='false',limit:q.limit}));
});
webApi.get('/records/:id/links',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const q=parseQuery(c.req.url,z.object({cursor:z.string().max(4096).optional()}));
  return asJson(await agent.links(c.env,id,'list',undefined,undefined,actor(c.get('webSession')),q.cursor));
});
webApi.post('/records/:id/links',async(c)=>{
  const id=idSchema.parse(c.req.param()).id;
  const v=await body(z.object({action:z.enum(['add','remove']),targetId:uuid,relation:z.string().min(1).max(64).optional()}).strict())(c.req.raw);
  return asJson(await agent.links(c.env,id,v.action,v.targetId,v.relation,actor(c.get('webSession'))));
});
webApi.get('/tasks',async(c)=>{
  const q=parseQuery(c.req.url,z.object({recordId:uuid.optional(),status:taskStatus.optional(),limit,cursor:z.string().max(4096).optional()}));
  return asJson(await store.getTasks(c.env,q.recordId,q.status,q.limit,q.cursor));
});
webApi.get('/task-lists',async(c)=>{
  const q=parseQuery(c.req.url,taskViewQuery);
  return asJson(await getTaskLists(c.env,q));
});
webApi.get('/tasks/view',async(c)=>{
  const q=parseQuery(c.req.url,taskViewQuery);
  return asJson(await getTaskView(c.env,q));
});
webApi.get('/tasks/:taskId',async(c)=>{
  const {taskId}=z.object({taskId:uuid}).parse(c.req.param());
  return asJson(await getTaskItem(c.env,taskId));
});
webApi.post('/tasks/mutate',async(c)=>{
  const v=await body(z.object({recordId:uuid,action:z.enum(['add','update','remove','reorder','board_reorder']),taskId:uuid.optional(),expectedRevision:z.number().int().positive(),changes:inputTask.optional(),beforeTaskId:uuid.nullable().optional()}).strict().superRefine((v,ctx)=>{
    if(v.action==='add'&&!v.changes?.title)ctx.addIssue({code:'custom',path:['changes','title'],message:'Required for add'});
    if(v.action!=='add'&&!v.taskId)ctx.addIssue({code:'custom',path:['taskId'],message:'Required for update/remove'});
    const ordered=v.action==='reorder'||v.action==='board_reorder';
    if(ordered&&v.beforeTaskId===undefined)ctx.addIssue({code:'custom',path:['beforeTaskId'],message:'Required for reorder; null means end of list'});
    if(!ordered&&v.beforeTaskId!==undefined)ctx.addIssue({code:'custom',path:['beforeTaskId'],message:'Only allowed for reorder'});
    if(v.action==='board_reorder'&&(!v.changes?.status||Object.keys(v.changes).some(key=>key!=='status')))
      ctx.addIssue({code:'custom',path:['changes'],message:'board_reorder only accepts status'});
  }))(c.req.raw);
  const ordered=v.action==='reorder'||v.action==='board_reorder';
  return asJson(await store.taskOperation(c.env,v.recordId,v.expectedRevision,v.action,v.taskId,v.changes??{},actor(c.get('webSession')),ordered?{beforeTaskId:v.beforeTaskId!}:undefined));
});
webApi.get('/graph',async(c)=>{
 const q=parseQuery(c.req.url,z.object({focusId:uuid.optional(),limit:z.coerce.number().int().min(10).max(2000).optional(),semantic:z.enum(['true','false']).optional()}));
 return asJson(await graphView(c.env,{focusId:q.focusId,limit:q.limit,semantic:q.semantic!=='false'}));
});
webApi.get('/search',async(c)=>{
  const q=parseQuery(c.req.url,z.object({query:z.string().trim().min(1).max(4000),mode:z.enum(searchModes).optional(),granularity:z.enum(searchGranularities).optional(),passagesPerDocument:z.coerce.number().int().min(1).max(8).optional(),rerank:z.enum(['true','false']).transform(value=>value==='true').optional(),folderId:uuid.optional(),status:status.optional(),tag:z.string().max(64).optional(),limit:z.coerce.number().int().min(1).max(30).optional(),minScore:z.coerce.number().min(0).max(1).optional()}));
  const {results,...rest}=await search(c.env,{...q,includeFolderName:true});
  return asJson({...rest,items:results,page:{hasMore:false,nextCursor:null}});
});
const searchSettingsInput=z.object({defaultResultLimit:z.number().int().min(5).max(30),maxResultLimit:z.number().int().min(5).max(30)}).strict();
webApi.get('/search/settings',async c=>asJson(await readSearchSettings(c.env)));
webApi.put('/search/settings',async c=>asJson(await saveSearchSettings(c.env,await jsonBody(c.req.raw,searchSettingsInput,1024))));
const collectionCursor=z.string().max(4096).optional();
const collectionRevision=z.number().int().positive();
webApi.get('/collections',async c=>{
  const q=parseQuery(c.req.url,z.object({cursor:collectionCursor}));
  return asJson(await listCollections(c.env,q.cursor));
});
webApi.post('/collections/parse',async c=>{
  const {description}=await jsonBody(c.req.raw,z.object({description:collectionDescription.min(1)}).strict(),8192);
  return asJson(await parseCollectionDescription(c.env,description));
});
webApi.post('/collections/preview',async c=>{
  const {draft,collectionId}=await jsonBody(c.req.raw,z.object({draft:collectionDraftSchema,collectionId:uuid.optional()}).strict(),8192);
  const previous=collectionId?await getCollection(c.env,collectionId):undefined;
  const resolved=await resolveCollectionDraft(c.env,draft,previous?.rule);
  return asJson({...resolved,results:resolved.rule?await collectionResults(c.env,resolved.rule,undefined,12):null});
});
webApi.post('/collections',async c=>asJson({item:await saveCollection(c.env,await jsonBody(c.req.raw,collectionInputSchema,8192))},201));
webApi.get('/collections/:id',async c=>asJson({item:await getCollection(c.env,idSchema.parse(c.req.param()).id)}));
webApi.get('/collections/:id/results',async c=>{
  const {id}=idSchema.parse(c.req.param());
  const q=parseQuery(c.req.url,z.object({cursor:collectionCursor,revision:z.coerce.number().int().positive().optional()}));
  const item=await getCollection(c.env,id);
  if(q.revision!==undefined&&q.revision!==item.revision)throw new StorageError('METADATA_CONFLICT');
  return asJson(await collectionResults(c.env,item.rule,q.cursor));
});
webApi.patch('/collections/:id',async c=>{
  const {id}=idSchema.parse(c.req.param());
  const {expectedRevision,...input}=await jsonBody(c.req.raw,collectionInputSchema.extend({expectedRevision:collectionRevision}),8192);
  return asJson({item:await saveCollection(c.env,input,{id,revision:expectedRevision})});
});
webApi.delete('/collections/:id',async c=>{
  const {id}=idSchema.parse(c.req.param());
  const {expectedRevision}=await jsonBody(c.req.raw,z.object({expectedRevision:collectionRevision}).strict(),200);
  await deleteCollection(c.env,id,expectedRevision);
  return asJson({deleted:true});
});
// Feed is independent of Knowledge and Activity: reading it never creates document revisions.
webApi.get('/feed',async c=>{
 const q=parseQuery(c.req.url,z.object({view:z.enum(['inbox','all','unread','saved','later','dismissed']).optional(),kind:z.enum(['news','release','insight','alert','digest']).optional(),query:z.string().max(200).optional(),cursor:z.string().max(4096).optional(),limit:z.coerce.number().int().min(1).max(50).optional()}));
 return asJson(await listFeed(c.env,feedListInput.parse(q)));
});
webApi.get('/feed/:id',async c=>asJson({item:await getFeedItem(c.env,idSchema.parse(c.req.param()).id)}));
webApi.post('/feed/:id/state',async c=>{
 const {id}=idSchema.parse(c.req.param());
 return asJson(await updateFeedState(c.env,id,await jsonBody(c.req.raw,feedStateInput,2048)));
});
webApi.get('/activity',async(c)=>{
  const {cursor,limit:size,...filter}=parseQuery(c.req.url,activityFilter.extend({cursor:z.string().max(64).optional(),limit}));
  return asJson(await recentActivity(c.env,cursor,size,filter));
});
webApi.get('/activity/summary',async(c)=>{
  const filter=parseQuery(c.req.url,activityFilter.required({from:true,to:true}));
  return asJson(await activitySummary(c.env,filter));
});
webApi.get('/activity/folders',async(c)=>{
 const q=parseQuery(c.req.url,z.object({cursor:uuid.optional()}));return asJson(await activityFolders(c.env,q.cursor));
});
webApi.get('/activity/:seq',async(c)=>{
  return asJson(await activityDetail(c.env,z.coerce.number().int().refine(n=>n!==0).parse(c.req.param('seq'))));
});
webApi.get('/records/:id/smart-tags',async c=>
  asJson(await smartTagStatus(c.env,idSchema.parse(c.req.param()).id)));
webApi.post('/records/:id/smart-tags',async c=>{
  const id=idSchema.parse(c.req.param()).id;
  const input=await body(z.object({
    action:z.enum(['accept_all','restore']),
    tagId:tagId.optional(),expectedMetadataRevision:z.number().int().positive().optional()
  }).strict())(c.req.raw);
  if(!input.expectedMetadataRevision||input.action==='restore'&&!input.tagId)
    throw new StorageError('INVALID_INPUT');
  const who=actor(c.get('webSession'));
  return asJson(input.action==='accept_all'
    ? await acceptAutoTags(c.env,id,input.expectedMetadataRevision,who)
    : await restoreIgnoredTag(c.env,id,input.tagId!,input.expectedMetadataRevision,who));
});
webApi.get('/tag-automation',async c=>asJson({enabled:await autoTaggingEnabled(c.env)}));
webApi.put('/tag-automation',async c=>{
 const input=await jsonBody(c.req.raw,z.object({enabled:z.boolean()}).strict(),1024);
 return asJson(await setAutoTagging(c.env,input.enabled));
});
webApi.get('/tags',async(c)=>{
  const q=parseQuery(c.req.url,z.object({limit,cursor:z.string().max(4096).optional(),query:z.string().max(200).optional(),usage:z.enum(['all','active','archived','unused']).optional(),sort:z.enum(['name','count','updated']).optional()}));
  return asJson(await queryTags(c.env,q));
});
webApi.post('/tags',async c=>asJson(await createTag(c.env,await body(z.object(tagFields).strict())(c.req.raw),actor(c.get('webSession'))),201));
webApi.get('/tags/:id',async c=>asJson({item:await getTag(c.env,tagParams.parse(c.req.param()).id)}));
webApi.patch('/tags/:id',async c=>asJson(await updateTag(c.env,tagParams.parse(c.req.param()).id,await body(z.object({...tagFields,expectedMetadataRevision:z.number().int().positive()}).strict())(c.req.raw),actor(c.get('webSession')))));
webApi.get('/tags/:id/impact',async c=>asJson(await tagImpact(c.env,tagParams.parse(c.req.param()).id,parseQuery(c.req.url,z.object({targetId:tagId.optional()})).targetId)));
webApi.post('/tags/:id/merge',async c=>asJson(await mergeTag(c.env,tagParams.parse(c.req.param()).id,await body(z.object({targetId:tagId,expectedMetadataRevision:z.number().int().positive(),expectedTargetRevision:z.number().int().positive(),expectedCatalogVersion:z.number().int().nonnegative()}).strict())(c.req.raw),actor(c.get('webSession')))));
webApi.delete('/tags/:id',async c=>asJson(await deleteTag(c.env,tagParams.parse(c.req.param()).id,await body(z.object({expectedMetadataRevision:z.number().int().positive(),expectedCatalogVersion:z.number().int().nonnegative()}).strict())(c.req.raw),actor(c.get('webSession')))));
webApi.get('/tag-records',async c=>{
 const q=parseQuery(c.req.url,z.object({tagIds:z.string().transform(value=>value.split(',')).pipe(z.array(tagId).min(1).max(32)),match:z.enum(['all','any']).optional(),status:z.enum(['active','archived','all']).optional(),kind:recordKind.optional(),query:z.string().max(200).optional(),limit,cursor:z.string().max(4096).optional()}));
 return asJson(await queryTaggedRecords(c.env,q));
});
webApi.get('/overview',async(c)=>{
  const q=parseQuery(c.req.url,z.object({folderId:uuid.optional(),depth:z.coerce.number().int().min(0).max(5).optional(),budget:z.coerce.number().int().min(1000).max(30000).optional(),cursor:z.string().max(4096).optional()}));
  return asJson(await agent.getOverview(c.env,q.folderId??null,q.depth,q.budget,q.cursor));
});
webApi.get('/index',async(c)=>asJson(await indexOverview(c.env)));
webApi.put('/index/paused',async c=>{
 const input=await jsonBody(c.req.raw,z.object({paused:z.boolean()}).strict(),1024);
 return asJson(await setIndexQueuePaused(c.env,input.paused));
});
webApi.get('/index/tasks',async(c)=>{
 const q=parseQuery(c.req.url,z.object({state:z.enum(['pending','running','retry','failed','done','waiting']).optional(),query:z.string().max(200).optional(),offset:z.coerce.number().int().min(0).max(1000000).optional()}));
 return asJson(await indexTasks(c.env,q.state,q.query,q.offset));
});
webApi.get('/index/tasks/:id',async(c)=>{
 const id=uuid.parse(c.req.param('id'));
 const task=await c.env.DB.prepare('SELECT j.*,r.name,r.status AS record_status,c.revision AS current_revision FROM index_jobs j JOIN records r ON r.id=j.record_id JOIN record_contents c ON c.record_id=r.id WHERE j.record_id=?').bind(id).first();
 if(!task)throw new StorageError('RECORD_NOT_FOUND');
 return asJson({task,runs:(await c.env.DB.prepare('SELECT * FROM index_runs WHERE record_id=? ORDER BY created_at DESC LIMIT 20').bind(id).all()).results});
});
webApi.post('/index/tasks/:id/retry',async(c)=>{
 const id=uuid.parse(c.req.param('id')),input=await jsonBody(c.req.raw,z.object({rebuild:z.boolean().optional()}).strict());
 const queued=await retryIndex(c.env,id,input.rebuild,true);
 if(await indexQueuePaused(c.env))c.executionCtx.waitUntil(processIndexJobs(c.env,1,id).then(()=>scheduleIndexWork(c.env)).catch(e=>console.error('Manual index retry failed',e)));
 return asJson(queued);
});
webApi.get('/storage',async(c)=>asJson(await storageOverview(c.env)));
webApi.get('/index/rebuild/preview',async(c)=>asJson(await previewIndexRebuild(c.env)));
webApi.post('/index/rebuild',async(c)=>{
 const input=await jsonBody(c.req.raw,z.object({token:z.string().regex(/^[a-f0-9]{64}$/)}).strict());
 return asJson(await rebuildAllIndexes(c.env,input.token));
});
webApi.notFound(()=>err('NOT_FOUND',404));
