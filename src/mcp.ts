import { smartTagStatus, restoreIgnoredTag, acceptAutoTags } from './tags/smart.js';
import { autoTaggingEnabled, indexQueuePaused } from './background-controls.js';
import { McpServer } from '@modelcontextprotocol/server';
import {getTag,queryTags} from './tags/catalog.js';
import {assignTag,createTag,updateTag,tagImpact,mergeTag,deleteTag} from './tags/mutations.js';
import {queryTaggedRecords} from './tags/records.js';
import {tagColors,tagIdPattern} from './tag-model.js';
import { z } from 'zod';
import type { Env, EditInput } from './types.js';
import { StorageError } from './types.js';
import * as store from './storage.js';
import * as lifecycle from './lifecycle.js';
import * as agent from './agent-tools.js';
import {queryTasks,readTasks} from './storage/tasks.js';
import {mutateTasks} from './storage/task-mutations.js';
import { processIndexJobs, search, searchGranularities, searchModes } from './search.js';
import {enqueueLexicalBackfill,lexicalIndexDiagnostics,processLexicalIndex,retryLexicalIndex} from './search-lexical-index.js';
import {processVectorDeleteJobs} from './lifecycle.js';
import {indexOverview,indexHealth,retryIndex} from './index-observability.js';
import {recordRelations,graphView} from './graph.js';
import { SERVER_INSTRUCTIONS, TOOL_GUIDANCE, type RecalloomToolName } from './mcp-guidance.js';
import {publishFeedSchema,feedListInput,feedFeedbackInput} from './feed-model.js';
import {publishFeed,listFeed,getFeedItem,listFeedFeedback} from './feed.js';
import {getHelp,listHelpResources,HELP_TOPICS,RMD_COMPONENT_NAMES,RMD_NODE_NAMES,type HelpTopic} from './help/index.js';
import {MemoryError,requireMemoryManagement,canManageMemory,type MemoryAccess} from './memory/access.js';
import {agentActivity} from './web-activity.js';
import {memoryEditInput,editMemoryEntry,readMemoryEntry,memoryIdentityInput,reclassifyMemoryIdentity,memoryRepairArchiveInput,repairLegacyArchive,memoryConfirmEvidenceInput,confirmMemoryEvidence,memoryEvidenceCandidatesInput,memoryEvidenceCandidates} from './memory/store.js';
import {memoryRestructureInput,restructureMemory} from './memory/restructure.js';
import {contextSearch,contextSearchInput} from './memory/recall.js';
import {listScenes,readScene,createScene,editScene,manageSceneMembers,editSceneCheckpoint,sceneCreateInput,sceneEditInput,sceneMembersInput,sceneCheckpointInput,sceneForgetInput,forgetScene,sceneHistoryInput,sceneHistory} from './memory/scenes.js';
import {commitMcpMemory,recordAgentMemory,memoryRecordInput,memoryCreateInput,memoryUpdateInput,memoryReinforceInput,memoryInvalidateInput,memorySceneListInput} from './memory/mcp-operations.js';
import {collectionDescription,collectionDraftSchema,collectionInputSchema} from './collection-model.js';
import {parseCollectionDescription} from './collection-parser.js';
import {collectionResults,deleteCollection,getCollection,listCollections,resolveCollectionDraft,saveCollection} from './collections.js';
import {feedStateInput} from './feed-model.js';
import {updateFeedState} from './feed.js';
import {listMemoryInput,listMemoryEntries,memoryEntryHistory,memoryArchiveStateInput,archiveMemoryEntry,restoreMemoryEntry,memoryForgetInput,forgetMemoryEntry,memoryLineageInput,memoryLineage} from './memory/manage.js';
import {expandShortIds,schemaHasIds,widenIdSchema} from './short-id.js';

const uuid=z.string().uuid().describe('Stable record/folder UUID returned by browse, search, or resolve_path.');
const limit=z.number().int().min(1).max(200).describe('Maximum items per page (1–200).').optional();
const pageCursor=z.string().max(4096).describe('Opaque page.nextCursor from the previous response. Omit on the first page; never construct it.').optional();
const expectedRevision=z.number().int().positive().describe('Current revision from read_record; prevents overwriting concurrent edits.');
const expectedMetadataRevision=z.number().int().positive().describe('Current metadataRevision from browse or read_record; prevents concurrent metadata overwrites.');
const statuses=z.enum(['draft','active','completed','superseded','archived']);
const taskStatuses=z.enum(['todo','in_progress','blocked','done','cancelled']);
const taskFields=z.object({
  title:z.string().trim().min(1).max(500).optional(),details:z.string().max(50000).describe('Task details, acceptance criteria and progress evidence.').optional(),
  status:taskStatuses.describe('Current task workflow state.').optional()
}).strict();
const taskScope=z.object({recordId:uuid.optional(),status:taskStatuses.optional()}).strict();
const tagId=z.string().regex(tagIdPattern);
const tagFields={kind:z.enum(['smart','fixed']).optional(),name:z.string().min(1).max(64),description:z.string().max(2000).optional(),color:z.enum(tagColors).optional(),aliases:z.array(z.string().min(1).max(64)).optional()};
const manageTagSchema=z.discriminatedUnion('action',[
 z.object({action:z.literal('create'),...tagFields}).strict(),
 z.object({action:z.literal('update'),id:tagId,...tagFields,expectedMetadataRevision}).strict(),
 z.object({action:z.literal('merge'),id:tagId,targetId:tagId,dryRun:z.boolean().optional(),expectedMetadataRevision:expectedMetadataRevision.optional(),expectedTargetRevision:z.number().int().positive().optional(),expectedCatalogVersion:z.number().int().nonnegative().optional()}).strict(),
 z.object({action:z.literal('delete'),id:tagId,dryRun:z.boolean().optional(),expectedMetadataRevision:expectedMetadataRevision.optional(),expectedCatalogVersion:z.number().int().nonnegative().optional()}).strict()
]).superRefine((value,ctx)=>{
 if((value.action==='merge'||value.action==='delete')&&value.dryRun===false){
  if(value.expectedMetadataRevision===undefined||value.expectedCatalogVersion===undefined||value.action==='merge'&&value.expectedTargetRevision===undefined)ctx.addIssue({code:'custom',message:'Execution requires metadata revisions and the catalogVersion from a fresh dryRun'});
 }
});
const taskRef=z.string().min(1).max(100).describe('Existing task UUID, or the clientId of a create earlier in this batch.');
const taskMutation=z.discriminatedUnion('op',[
  z.object({op:z.literal('create'),recordId:uuid,title:z.string().trim().min(1).max(500),details:z.string().max(50000).optional(),status:taskStatuses.optional(),clientId:z.string().min(1).max(100).optional()}).strict(),
  z.object({op:z.literal('update'),taskId:taskRef,changes:taskFields.refine(x=>Object.keys(x).length>0,'Provide at least one changed field')}).strict(),
  z.object({op:z.literal('delete'),taskId:taskRef}).strict(),
  z.object({op:z.literal('place'),taskId:taskRef,beforeTaskId:taskRef.nullable().describe('Place before this task in the global order. null means the end of scope; an empty scope appends globally.'),scope:taskScope.optional()}).strict(),
  z.object({op:z.literal('transfer'),taskId:taskRef,targetRecordId:uuid.describe('New owning task-list UUID. Preserves the task UUID and global order.')}).strict()
]);
// Legacy priority and JSON array positions are internal historical fields.
const taskResult=(value:unknown):unknown=>{
  if(Array.isArray(value))return value.map(taskResult);
  if(!value||typeof value!=='object')return value;
  const row=value as Record<string,unknown>;
  return Object.fromEntries(Object.entries(row)
    .filter(([key])=>key!=='priority'&&!(key==='position'&&'boardPosition'in row))
    .map(([key,item])=>[key==='boardPosition'?'position':key,taskResult(item)]));
};
const editSchema=z.object({
  id:uuid,expectedRevision,
  mode:z.enum(['rewrite','append','replace','replace_many','patch','lines']).describe('Choose full rewrite, append, exact replacement, unified patch, or positional line edits.'),
  content:z.string().max(500000).describe('Entire replacement body for rewrite, or appended text for append.').optional(),
  oldText:z.string().min(1).max(256000).describe('Exact old substring for replace.').optional(),
  newText:z.string().max(256000).describe('New substring for replace; may be empty.').optional(),
  expectedReplacements:z.number().int().min(1).max(1000).describe('Required occurrence count for an exact replacement.').optional(),
  replacements:z.array(z.object({oldText:z.string().min(1),newText:z.string(),expectedReplacements:z.number().int().positive().optional()})).min(1).max(64).optional(),
  patch:z.string().min(1).max(512000).describe('Unified diff to apply against existing content.').optional(),
  operations:z.array(z.object({action:z.enum(['insert','replace','delete']),start:z.number().int().positive(),end:z.number().int().positive().optional(),content:z.string().optional()})).min(1).max(64).optional(),
  message:z.string().max(500).describe('Audit message for this revision.').optional(),dryRun:z.boolean().describe('Validate without modifying the stored record.').optional()
}).strict().superRefine((v,ctx)=>{
  const keys=v.mode==='rewrite'||v.mode==='append'?['content']:v.mode==='replace'?['oldText','newText']:v.mode==='replace_many'?['replacements']:v.mode==='patch'?['patch']:['operations'];
  for(const key of keys)if(v[key as keyof typeof v]===undefined)ctx.addIssue({code:'custom',path:[key],message:'Required for '+v.mode});
  for(const key of ['content','oldText','newText','replacements','patch','operations'] as const)
    if(!keys.includes(key)&&v[key]!==undefined)ctx.addIssue({code:'custom',path:[key],message:'Not allowed for '+v.mode});
});
function mappedEdit(input:z.infer<typeof editSchema>, original:string):EditInput|string {
  if(input.mode==='rewrite')return input.content!;
  if(input.mode==='append')return original+input.content!;
  if(input.mode==='replace')return {mode:'replace',oldText:input.oldText!,newText:input.newText!,expectedReplacements:input.expectedReplacements};
  if(input.mode==='replace_many')return {mode:'replace_many',replacements:input.replacements!};
  if(input.mode==='patch')return {mode:'patch',patch:input.patch!};
  return {mode:'lines',operations:input.operations!};
}
// Schemas are immutable and shared. Auth, actors and handlers remain request-scoped.
const toolSchemas={
  get_help:z.object({
    tool:z.string().min(1).max(64).optional().describe('Tool or operation group; lists its available operations.'),
    operation:z.string().min(1).max(64).optional().describe('Operation within the selected group; returns its exact argument schema.'),
    topic:z.enum(HELP_TOPICS as [HelpTopic,...HelpTopic[]]).optional()
      .describe('Help topic; omit for topic index.'),
    component:z.enum(RMD_COMPONENT_NAMES as [string,...string[]]).optional()
      .describe('A valid RMD component, e.g. badge, tabs, mark or link-card. Returns its schema-generated syntax and parameters.'),
    kind:z.enum(['inline','block','leaf']).optional()
      .describe('Select a component form, e.g. inline or block Mark.'),
    node:z.enum(RMD_NODE_NAMES as [string,...string[]]).optional()
      .describe('Markdown node for @ attrs: heading, paragraph, image, math, table, code.')
  }).strict().superRefine((input,ctx)=>{
    if(input.operation&&!input.tool)ctx.addIssue({code:'custom',message:'operation requires tool',path:['operation']});
    if(input.tool&&(input.topic||input.component||input.node||input.kind))ctx.addIssue({code:'custom',message:'Choose tool/operation or a help topic',path:['tool']});
    if((input.component||input.node)&&input.topic&&input.topic!=='markdown')
      ctx.addIssue({code:'custom',message:'component/node requires topic markdown',path:['topic']});
    if(input.component&&input.node)
      ctx.addIssue({code:'custom',message:'Choose either component or node',path:['node']});
    if(input.kind&&!input.component)
      ctx.addIssue({code:'custom',message:'kind requires component',path:['kind']});
  }),
  browse:z.object({folderId:uuid.nullable().describe('Folder UUID; omit or null to browse root.').optional(),limit,cursor:pageCursor}),
  resolve_path:z.object({path:z.string().startsWith('/').max(2048).describe('Absolute Recalloom virtual path such as /Notes/Example/note.md, not a local disk path.')}),
  create_folder:z.object({name:z.string().min(1).max(180),parentId:uuid.nullable().optional(),description:z.string().max(5000).optional()}),
  manage_folder:z.object({
    id:uuid,name:z.string().min(1).max(180).optional(),
    parentId:uuid.nullable().optional(),description:z.string().max(5000).optional(),expectedMetadataRevision
  }),
  delete_folder:z.object({
    id:uuid,expectedMetadataRevision,
    dryRun:z.boolean().describe('Default true; inspect an entire subtree before deleting folders and archiving records.').optional(),
    previewToken:z.string().regex(/^[a-f0-9]{64}$/).describe('Exact previewToken from the preceding dryRun. Required to execute.').optional()
  }),
  create_record:z.object({name:z.string().min(1).max(180),folderId:uuid.nullable().optional(),kind:z.enum(['document','task_list']).optional(),content:z.string().max(500000).optional(),description:z.string().max(5000).optional(),tags:z.array(z.string().min(1).max(64)).max(32).optional()}),
  read_record:z.object({id:uuid,revision:z.number().int().positive().optional(),metadataOnly:z.boolean().optional(),lineStart:z.number().int().positive().optional(),maxLines:z.number().int().min(1).max(2000).optional()}),
  manage_record:z.object({id:uuid,name:z.string().max(180).optional(),folderId:uuid.nullable().optional(),status:statuses.optional(),description:z.string().max(5000).optional(),expectedMetadataRevision}),
  list_archived:z.object({
    limit,cursor:pageCursor,query:z.string().max(200).describe('Optional archived name or original-path substring.').optional()
  }),
  delete_archived_record:z.object({
    id:uuid,expectedMetadataRevision,expectedRevision,
    dryRun:z.boolean().describe('Defaults to true: preview permanent deletion impact. false deletes all content and history irreversibly.').optional()
  }),
  get_tag_suggestions:z.object({id:uuid}).strict(),
  manage_tag_suggestions:z.discriminatedUnion('action',[
    z.object({action:z.literal('accept_all'),id:uuid,expectedMetadataRevision}).strict(),
    z.object({action:z.literal('restore'),id:uuid,tagId,expectedMetadataRevision}).strict()
  ]),
  tag_record:z.object({id:uuid,tag:z.string().min(1).max(64).optional(),tagId:tagId.optional(),action:z.enum(['add','remove']),expectedMetadataRevision}).strict().refine(value=>Boolean(value.tag)!==Boolean(value.tagId),'Choose tag or tagId'),
  get_tag:z.object({id:tagId}).strict(),
  manage_tag:manageTagSchema,
  query_tag_records:z.object({tagIds:z.array(tagId).min(1).max(32),match:z.enum(['all','any']).optional(),status:z.enum(['active','archived','all']).optional(),kind:z.enum(['document','task_list']).optional(),query:z.string().max(200).optional(),limit,cursor:pageCursor}).strict(),
  query_tasks:z.object({
    recordId:uuid.optional(),folderId:uuid.describe('Folder subtree; cannot be combined with recordId.').optional(),query:z.string().max(200).optional(),
    statuses:z.array(taskStatuses).max(5).describe('Selected workflow states; omitted means all five, [] means none.').optional(),
    order:z.enum(['manual','updated']).describe('Default manual: the same global order used by every task view. updated sorts by most recently edited.').optional(),limit,cursor:pageCursor
  }).strict().refine(x=>!(x.recordId&&x.folderId),'Choose recordId or folderId'),
  read_tasks:z.object({ids:z.array(uuid).min(1).max(100).describe('Exact task UUIDs; returns full details, owner metadata, revisions and the current order version. Missing IDs are reported separately.')}).strict(),
  mutate_tasks:z.object({
    requestId:z.string().min(1).max(100).describe('Unique idempotency key. Retrying identical input returns its original result; never reuse it for different input.'),
    expectedRevisions:z.record(z.string().uuid(),z.number().int().positive()).describe('Current content revisions for all involved task lists, including source, placement anchors/scopes, and both owners of a transfer. Pure place operations do not create content revisions.'),
    expectedOrderVersion:z.number().int().nonnegative().describe('Current orderVersion from query_tasks/read_tasks. Required for placement; conflicts apply nothing.').optional(),
    operations:z.array(taskMutation).min(1).max(50).describe('Sequential operations applied in one atomic transaction. A content-changing list receives one revision for the entire batch.')
  }).strict(),
  version_history:z.object({id:uuid,limit,cursor:z.number().int().positive().describe('Older revision from page.nextCursor; omit for latest revisions.').optional()}),
  restore_record:z.object({id:uuid,targetRevision:z.number().int().positive().describe('Historical revision to restore as a new current revision.'),expectedRevision}),
  changes:z.object({cursor:z.number().int().nonnegative().describe('Last processed change seq (start at 0, then page.nextCursor).').optional(),limit}),
  search:z.object({
    query:z.string().min(1).max(4000).describe('Query text, title terms, or a natural-language question.'),mode:z.enum(searchModes).describe('metadata: names/descriptions; literal: exact substring; lexical: BM25 passages; semantic: vectors; hybrid/auto: combined.').optional(),
    granularity:z.enum(searchGranularities).describe('Use passage for original evidence in semantic or hybrid search. Use read_record with id, revision, lineStart and maxLines to verify the source. Omitted granularity returns one result per document.').optional(),
    passagesPerDocument:z.number().int().min(1).max(8).describe('Passage cap for each grouped result (default 3).').optional(),
    rerank:z.boolean().describe('Opt in to bounded Workers AI reranking. Default false. On failure the initial ranking is returned with a degradation notice.').optional(),
    folderId:uuid.optional(),tag:z.string().max(64).optional(),status:statuses.optional(),limit:z.number().int().min(1).max(30).describe('Defaults to the instance search setting (initially 10). Explicit values are capped by the instance maximum. Counts passages in passage mode and documents in document/grouped mode.').optional(),
    minScore:z.number().min(0).max(1).describe('Raw semantic similarity threshold, default 0.68 for Gemma 512; candidate relevance only, not answer confidence.').optional()
  }),
  index_diagnostics:z.object({}),
  index_pending:z.object({
    limit:z.number().int().min(1).max(10).optional(),recordId:uuid.describe('Record to retry.').optional(),
    rebuild:z.boolean().describe('Rebuild the selected vector record or start a new lexical backfill after enrollment completes.').optional(),
    channel:z.enum(['semantic','lexical']).describe('Lexical enrolls one backfill page and processes bounded work independently of the vector pause.').optional()
  }).refine(x=>!x.rebuild||Boolean(x.recordId)||x.channel==='lexical',{message:'Vector rebuild requires recordId'}),
  read_many:z.object({items:z.array(z.object({id:uuid,revision:z.number().int().positive().optional(),offsetChars:z.number().int().nonnegative().describe('Zero-based UTF-16 character offset from previous item.nextOffsetChars.').optional()})).min(1).max(12),maxChars:z.number().int().min(1000).max(60000).describe('Shared JSON output character budget across records.').optional()}),
  diff_revisions:z.object({id:uuid,fromRevision:z.number().int().positive(),toRevision:z.number().int().positive()}),
  list_tags:z.object({limit:z.number().int().min(1).max(200).optional(),cursor:pageCursor,query:z.string().max(200).optional(),usage:z.enum(['all','active','archived','unused']).optional(),sort:z.enum(['name','count','updated']).optional()}),
  list_links:z.object({id:uuid,cursor:pageCursor}),
  related_records:z.object({id:uuid,semantic:z.boolean().describe('Include Vectorize semantic candidates (default true); false returns only confirmed links.').optional(),limit:z.number().int().min(1).max(25).describe('Maximum semantic candidates (1–25).').optional()}),
  get_knowledge_graph:z.object({focusId:uuid.describe('Center the graph around one record; omit to show a recent-knowledge subgraph.').optional(),limit:z.number().int().min(10).max(100).optional(),semantic:z.boolean().describe('Include stored semantic neighbours (default true). The overview limits semantic degree to four per node.').optional()}),
  manage_link:z.object({id:uuid,action:z.enum(['add','remove']),targetId:uuid,relation:z.string().min(1).max(64).optional()}),
  get_overview:z.object({folderId:uuid.nullable().optional(),depth:z.number().int().min(0).max(5).describe('Descendant folder depth, 0 = selected folder only.').optional(),budget:z.number().int().min(1000).max(30000).describe('Shared character budget for record excerpts and open tasks.').optional(),cursor:pageCursor}),
  get_outline:z.object({id:uuid,revision:z.number().int().positive().optional(),limit:z.number().int().min(1).max(200).optional(),cursor:z.number().int().nonnegative().describe('Zero-based heading index from page.nextCursor; omit to start.').optional()}),
  publish_feed:publishFeedSchema,
  query_feed:feedListInput,
  query_feed_feedback:feedFeedbackInput,
  get_feed_item:z.object({id:uuid}).strict(),
  export_snapshot:z.object({cursor:z.string().nullable().describe('Export page.nextCursor from the previous page; omit to start.').optional(),limit:z.number().int().min(1).max(5).describe('Maximum record entries in a backup page.').optional()}),
  list_collections:z.object({cursor:pageCursor}).strict(),
  get_collection:z.object({id:uuid}).strict(),
  collection_results:z.object({id:uuid,cursor:pageCursor,revision:z.number().int().positive().optional()}).strict(),
  parse_collection:z.object({description:collectionDescription.min(1)}).strict(),
  preview_collection:z.object({draft:collectionDraftSchema,collectionId:uuid.optional()}).strict(),
  manage_collection:z.discriminatedUnion('action',[
   z.object({action:z.literal('create'),...collectionInputSchema.shape}).strict(),
   z.object({action:z.literal('update'),id:uuid,expectedRevision,...collectionInputSchema.shape}).strict(),
   z.object({action:z.literal('delete'),id:uuid,expectedRevision,confirm:z.literal('DELETE')}).strict()
  ]),
  manage_feed_state:z.object({id:uuid,state:feedStateInput}).strict(),
  memory_search:contextSearchInput,
  activity:z.object({
   from:z.string().max(10).describe('First local date, YYYY-MM-DD; requires to.').optional(),
   to:z.string().max(10).describe('Last local date, inclusive.').optional(),
   timeZone:z.string().max(100).describe('IANA zone for from/to; defaults to UTC.').optional(),
   actor:z.string().max(300).describe('user, agent, system, unknown, or an exact actorKey from a previous result.').optional(),
   categories:z.array(z.enum(['document','task','organization','memory'])).max(4).describe('Omit for everything except memory; memory requires memory:read.').optional(),
   query:z.string().trim().max(200).optional(),
   folderId:uuid.optional(),
   cursor:z.string().max(64).describe('page.nextCursor from the previous page; omit to start.').optional(),
   limit:z.number().int().min(1).max(100).optional()
  }).strict(),
  memory_forget:memoryForgetInput.extend({id:uuid}),
  memory_edit:memoryEditInput.extend({id:uuid}),
  memory_restructure:memoryRestructureInput,
  memory_identity:memoryIdentityInput.extend({id:uuid}),
  memory_archive_repair:memoryRepairArchiveInput.extend({id:uuid}),
  memory_confirm_evidence:memoryConfirmEvidenceInput.extend({id:uuid}),
  memory_evidence_candidates:memoryEvidenceCandidatesInput.extend({id:uuid}),
  memory_lineage:memoryLineageInput.extend({id:uuid}),
  memory_record:memoryRecordInput,
  memory_archive:memoryArchiveStateInput.extend({id:uuid}),
  memory_restore:memoryArchiveStateInput.extend({id:uuid}),
  memory_create:memoryCreateInput,
  memory_update:memoryUpdateInput,
  memory_reinforce:memoryReinforceInput,
  memory_invalidate:memoryInvalidateInput,
  memory_scene_forget:sceneForgetInput.extend({id:uuid}),
  memory_scene_create:sceneCreateInput,
  memory_scene_edit:sceneEditInput.extend({id:uuid}),
  memory_scene_members:sceneMembersInput.extend({id:uuid}),
  memory_scene_checkpoint:sceneCheckpointInput.extend({id:uuid}),
  memory_scene_list:memorySceneListInput,
  memory_scene_read:z.object({id:uuid}).strict(),
  memory_scene_history:sceneHistoryInput.extend({id:uuid}),
  memory_list:listMemoryInput,
  memory_read:z.object({id:z.string().uuid(),includeArchived:z.boolean().optional().describe('Explicit management read; requires renewed Memory management access.')}).strict(),
  memory_history:z.object({id:z.string().uuid(),limit:z.number().int().min(1).max(50).optional()}).strict(),
  import_snapshot:z.object({bundle:z.unknown().describe('Complete recalloom-snapshot-v5 object shaped {pages:[...all pages...]}, including smart collections; v2/v3/v4 remain importable. Supply every page.'),dryRun:z.boolean().describe('Defaults to true. Only false performs the atomic restore.').optional()})
};

// The SDK creates a fresh server per HTTP request. Reuse discovery projections
// as well as validators, instead of converting every schema again per server.
// Schemas with UUID fields advertise a widened pattern that also admits short ID prefixes
// and skip SDK-side validation; the handler expands prefixes and then applies the strict
// schema itself, so validation is never weakened.
const compactSchema=z.object({operation:z.string().min(1).max(64).describe('Operation name; call get_help with this tool name to discover operations.'),args:z.record(z.string(),z.unknown()).default({}).describe('Arguments for the selected operation; get_help provides its exact schema.')}).strict();
const strictJson=new Map<z.ZodTypeAny,Record<string,any>>([...Object.values(toolSchemas),editSchema,compactSchema].map(schema=>
  [schema,z.toJSONSchema(schema,{io:'input',target:'draft-2020-12'}) as Record<string,any>]));
const advertisedJson=new Map<z.ZodTypeAny,Record<string,any>>([...strictJson].map(([schema,json])=>[schema,schemaHasIds(json)?widenIdSchema(json):json]));
const inputSchemas=new Map<z.ZodTypeAny,unknown>([...strictJson.keys()].map(schema=>{
  const json=advertisedJson.get(schema)!,std=schema['~standard'];
  const validate=schemaHasIds(strictJson.get(schema)!)?(value:unknown)=>({value}):std.validate;
  return [schema,{'~standard':{...std,validate,jsonSchema:{...std.jsonSchema,input:()=>json}}}];
}));

/** `area` selects the OAuth scope family: notes (knowledge), memory, or any (help). */
type ToolArea='notes'|'memory'|'any';
type ToolContext={memory:(write:boolean)=>Promise<MemoryAccess>;notesRead?:boolean;managementVersion?:number};
type ToolDefinition={schema:z.ZodTypeAny;write:boolean;area?:ToolArea;action:(env:Env,actor:string,input:any,ctx:ToolContext)=>Promise<unknown>};
const toolDefinitions:Record<RecalloomToolName,ToolDefinition>={
  get_help:{schema:toolSchemas.get_help,write:false,area:'any',action:(env,actor,x)=>Promise.resolve(getHelp(x.topic,{component:x.component,node:x.node,kind:x.kind}))},
  browse:{schema:toolSchemas.browse,write:false,action:(env,actor,x)=>store.browse(env,x.folderId??null,x.limit,x.cursor)},
  resolve_path:{schema:toolSchemas.resolve_path,write:false,action:(env,actor,x)=>store.resolvePath(env,x.path)},
  create_folder:{schema:toolSchemas.create_folder,write:true,action:(env,actor,x)=>store.createFolder(env,x.name,x.parentId??null,x.description,actor)},
  manage_folder:{schema:toolSchemas.manage_folder,write:true,action:(env,actor,x)=>store.manageFolder(env,x.id,x,actor)},
  delete_folder:{schema:toolSchemas.delete_folder,write:true,action:async (env,actor,x)=>x.dryRun===false
    ?lifecycle.deleteFolder(env,x.id,x.expectedMetadataRevision,x.previewToken??'',actor)
    :lifecycle.previewDeleteFolder(env,x.id,x.expectedMetadataRevision)},
  create_record:{schema:toolSchemas.create_record,write:true,action:(env,actor,x)=>store.createRecord(env,x,actor)},
  read_record:{schema:toolSchemas.read_record,write:false,action:(env,actor,x)=>store.readRecord(env,x.id,x)},
  edit_record:{schema:editSchema,write:true,action:async (env,actor,x:z.infer<typeof editSchema>)=>{
      const row=await store.getRecord(env,x.id);
      return store.editRecord(env,x.id,x.expectedRevision,mappedEdit(x,row.content),x.message??'Edited',actor,x.dryRun??false);
    }},
  manage_record:{schema:toolSchemas.manage_record,write:true,action:(env,actor,x)=>store.updateMeta(env,x.id,x,actor)},
  list_archived:{schema:toolSchemas.list_archived,write:false,action:(env,actor,x)=>store.archivedRecords(env,x.limit,x.cursor,x.query)},
  delete_archived_record:{schema:toolSchemas.delete_archived_record,write:true,action:(env,actor,x)=>lifecycle.deleteArchivedRecord(env,x.id,x.expectedMetadataRevision,x.expectedRevision,x.dryRun??true,actor)},
  get_tag_suggestions:{schema:toolSchemas.get_tag_suggestions,write:false,action:(env,actor,x)=>smartTagStatus(env,x.id)},
  manage_tag_suggestions:{schema:toolSchemas.manage_tag_suggestions,write:true,action:(env,actor,x)=>{
    if(x.action==='restore')return restoreIgnoredTag(env,x.id,x.tagId,x.expectedMetadataRevision,actor);
    return acceptAutoTags(env,x.id,x.expectedMetadataRevision,actor);
  }},
  tag_record:{schema:toolSchemas.tag_record,write:true,action:(env,actor,x)=>assignTag(env,x.id,x,actor)},
  get_tag:{schema:toolSchemas.get_tag,write:false,action:async(env,actor,x)=>({item:await getTag(env,x.id)})},
  query_tag_records:{schema:toolSchemas.query_tag_records,write:false,action:(env,actor,x)=>queryTaggedRecords(env,x)},
  manage_tag:{schema:toolSchemas.manage_tag,write:true,action:(env,actor,x)=>{
   if(x.action==='create')return createTag(env,x,actor);
   if(x.action==='update')return updateTag(env,x.id,x,actor);
   if(x.dryRun!==false)return tagImpact(env,x.id,x.action==='merge'?x.targetId:undefined);
   return x.action==='merge'?mergeTag(env,x.id,x,actor):deleteTag(env,x.id,x,actor);
  }},
  query_tasks:{schema:toolSchemas.query_tasks,write:false,action:async (env,actor,x)=>taskResult(await queryTasks(env,x))},
  read_tasks:{schema:toolSchemas.read_tasks,write:false,action:async (env,actor,x)=>taskResult(await readTasks(env,x.ids))},
  mutate_tasks:{schema:toolSchemas.mutate_tasks,write:true,action:async (env,actor,x)=>taskResult(await mutateTasks(env,x,actor))},
  version_history:{schema:toolSchemas.version_history,write:false,action:(env,actor,x)=>store.listVersions(env,x.id,x.limit,x.cursor)},
  restore_record:{schema:toolSchemas.restore_record,write:true,action:(env,actor,x)=>store.restoreRecord(env,x.id,x.targetRevision,x.expectedRevision,actor)},
  changes:{schema:toolSchemas.changes,write:false,action:(env,actor,x)=>store.changesSince(env,x.cursor,x.limit)},
  activity:{schema:toolSchemas.activity,write:false,action:async(env,actor,x,ctx)=>{
   const {cursor,limit,...filter}=x;
   const excludeArchivedMemory=filter.categories?.includes('memory')?!canManageMemory(await ctx.memory(false)):false;
   return agentActivity(env,cursor,limit??30,{...filter,excludeArchivedMemory});
  }},
  search:{schema:toolSchemas.search,write:false,action:async (env,actor,x)=>{const {results,...rest}=await search(env,x);return {...rest,items:results,page:{hasMore:false,nextCursor:null}};}},
  index_diagnostics:{schema:toolSchemas.index_diagnostics,write:false,action:async (env,actor)=>{const [counts,health,autoTagging,failures,vectorCleanup,lexical]=await Promise.all([
      indexOverview(env),
      indexHealth(env),
      autoTaggingEnabled(env),
      env.DB.prepare("SELECT id,record_id,revision,indexed_revision,state,stage,attempts,last_error,started_at,next_retry_at,lease_expires_at FROM index_jobs WHERE state IN ('retry','failed') ORDER BY COALESCE(updated_at,created_at) DESC LIMIT 20").all(),
      env.DB.prepare('SELECT record_id AS recordId,state,attempts,last_error AS lastError FROM vector_delete_jobs ORDER BY created_at DESC LIMIT 20').all(),
      lexicalIndexDiagnostics(env).catch(()=>({unavailable:true})),
    ]);return {...counts,health,autoTagging:{enabled:autoTagging},recentFailures:failures.results,vectorCleanup:vectorCleanup.results,lexical};}},
  index_pending:{schema:toolSchemas.index_pending,write:true,action:async (env,actor,x)=>{
    if(x.channel==='lexical'){
      const enrollment=x.recordId?await retryLexicalIndex(env,x.recordId):await enqueueLexicalBackfill(env,x.limit??10,x.rebuild);
      return {enrollment,...await processLexicalIndex(env,x.limit??2)};
    }
    if(await indexQueuePaused(env))return {paused:true,processed:0,results:[],vectorCleanup:await processVectorDeleteJobs(env,x.limit??3)};
    if(x.recordId)await retryIndex(env,x.recordId,x.rebuild);
    return {vectorCleanup:await processVectorDeleteJobs(env,x.limit??3),...await processIndexJobs(env,x.limit??3,x.recordId)};
  }},
  read_many:{schema:toolSchemas.read_many,write:false,action:(env,actor,x)=>agent.readMany(env,x.items,x.maxChars)},
  diff_revisions:{schema:toolSchemas.diff_revisions,write:false,action:(env,actor,x)=>agent.diffRevisions(env,x.id,x.fromRevision,x.toRevision)},
  list_tags:{schema:toolSchemas.list_tags,write:false,action:(env,actor,x)=>queryTags(env,x)},
  list_links:{schema:toolSchemas.list_links,write:false,action:(env,actor,x)=>agent.links(env,x.id,'list',undefined,undefined,actor,x.cursor)},
  related_records:{schema:toolSchemas.related_records,write:false,action:(env,actor,x)=>recordRelations(env,x.id,{semantic:x.semantic!==false,limit:x.limit})},
  get_knowledge_graph:{schema:toolSchemas.get_knowledge_graph,write:false,action:(env,actor,x)=>graphView(env,{focusId:x.focusId,limit:x.limit,semantic:x.semantic!==false})},
  manage_link:{schema:toolSchemas.manage_link,write:true,action:(env,actor,x)=>agent.links(env,x.id,x.action,x.targetId,x.relation,actor)},
  get_overview:{schema:toolSchemas.get_overview,write:false,action:(env,actor,x)=>agent.getOverview(env,x.folderId??null,x.depth,x.budget,x.cursor)},
  get_outline:{schema:toolSchemas.get_outline,write:false,action:(env,actor,x)=>agent.getOutline(env,x.id,x.revision,x.limit,x.cursor)},
  publish_feed:{schema:toolSchemas.publish_feed,write:true,action:(env,actor,x)=>publishFeed(env,x,actor)},
  query_feed:{schema:toolSchemas.query_feed,write:false,action:(env,actor,x)=>listFeed(env,x)},
  query_feed_feedback:{schema:toolSchemas.query_feed_feedback,write:false,action:(env,actor,x)=>listFeedFeedback(env,x)},
  get_feed_item:{schema:toolSchemas.get_feed_item,write:false,action:(env,actor,x)=>getFeedItem(env,x.id)},
  export_snapshot:{schema:toolSchemas.export_snapshot,write:false,action:(env,actor,x)=>agent.exportSnapshot(env,x.cursor??null,x.limit)},
  import_snapshot:{schema:toolSchemas.import_snapshot,write:true,action:(env,actor,x)=>agent.importSnapshot(env,x.bundle,x.dryRun??true,actor)},
  list_collections:{schema:toolSchemas.list_collections,write:false,action:(env,actor,x)=>listCollections(env,x.cursor)},
  get_collection:{schema:toolSchemas.get_collection,write:false,action:async(env,actor,x)=>({item:await getCollection(env,x.id)})},
  collection_results:{schema:toolSchemas.collection_results,write:false,action:async(env,actor,x)=>{
   const item=await getCollection(env,x.id);if(x.revision!==undefined&&x.revision!==item.revision)throw new StorageError('METADATA_CONFLICT');
   return collectionResults(env,item.rule,x.cursor);
  }},
  parse_collection:{schema:toolSchemas.parse_collection,write:false,action:(env,actor,x)=>parseCollectionDescription(env,x.description)},
  preview_collection:{schema:toolSchemas.preview_collection,write:false,action:async(env,actor,x)=>{
   const previous=x.collectionId?await getCollection(env,x.collectionId):undefined;
   const resolved=await resolveCollectionDraft(env,x.draft,previous?.rule);
   return {...resolved,results:resolved.rule?await collectionResults(env,resolved.rule,undefined,12):null};
  }},
  manage_collection:{schema:toolSchemas.manage_collection,write:true,action:async(env,actor,x)=>{
   if(x.action==='delete'){await deleteCollection(env,x.id,x.expectedRevision);return {deleted:true};}
   const {action,id,expectedRevision,...input}=x;
   return {item:await saveCollection(env,input,action==='update'?{id,revision:expectedRevision}:undefined)};
  }},
  manage_feed_state:{schema:toolSchemas.manage_feed_state,write:true,action:(env,actor,x)=>updateFeedState(env,x.id,x.state)},
  memory_search:{schema:toolSchemas.memory_search,write:false,area:'memory',action:async(env,actor,x,ctx)=>contextSearch(env,await ctx.memory(false),x,{knowledge:false})},
  memory_archive:{schema:toolSchemas.memory_archive,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const a=await ctx.memory(true);requireMemoryManagement(a);const {id,...input}=x;return archiveMemoryEntry(env,a,id,input);}},
  memory_restore:{schema:toolSchemas.memory_restore,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const a=await ctx.memory(true);requireMemoryManagement(a);const {id,...input}=x;return restoreMemoryEntry(env,a,id,input);}},
  memory_forget:{schema:toolSchemas.memory_forget,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return forgetMemoryEntry(env,await ctx.memory(true),id,input);}},
  memory_identity:{schema:toolSchemas.memory_identity,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return reclassifyMemoryIdentity(env,await ctx.memory(true),id,input);}},
  memory_archive_repair:{schema:toolSchemas.memory_archive_repair,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return repairLegacyArchive(env,await ctx.memory(true),id,input);}},
  memory_evidence_candidates:{schema:toolSchemas.memory_evidence_candidates,write:false,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return memoryEvidenceCandidates(env,await ctx.memory(false),id,input);}},
  memory_lineage:{schema:toolSchemas.memory_lineage,write:false,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return memoryLineage(env,await ctx.memory(false),id,input);}},
  memory_confirm_evidence:{schema:toolSchemas.memory_confirm_evidence,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return confirmMemoryEvidence(env,await ctx.memory(true),id,input);}},
  memory_restructure:{schema:toolSchemas.memory_restructure,write:true,area:'memory',action:async(env,actor,x,ctx)=>restructureMemory(env,await ctx.memory(true),x)},
  memory_edit:{schema:toolSchemas.memory_edit,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return editMemoryEntry(env,await ctx.memory(true),id,input);}},
  memory_record:{schema:toolSchemas.memory_record,write:true,area:'memory',action:async(env,actor,x,ctx)=>recordAgentMemory(env,await ctx.memory(true),x)},
  memory_create:{schema:toolSchemas.memory_create,write:true,area:'memory',action:async(env,actor,x,ctx)=>commitMcpMemory(env,await ctx.memory(true),'create',x)},
  memory_update:{schema:toolSchemas.memory_update,write:true,area:'memory',action:async(env,actor,x,ctx)=>commitMcpMemory(env,await ctx.memory(true),'update',x)},
  memory_reinforce:{schema:toolSchemas.memory_reinforce,write:true,area:'memory',action:async(env,actor,x,ctx)=>commitMcpMemory(env,await ctx.memory(true),'reinforce',x)},
  memory_invalidate:{schema:toolSchemas.memory_invalidate,write:true,area:'memory',action:async(env,actor,x,ctx)=>commitMcpMemory(env,await ctx.memory(true),'invalidate',x)},
  memory_scene_forget:{schema:toolSchemas.memory_scene_forget,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return forgetScene(env,await ctx.memory(true),id,input);}},
  memory_scene_create:{schema:toolSchemas.memory_scene_create,write:true,area:'memory',action:async(env,actor,x,ctx)=>createScene(env,await ctx.memory(true),x)},
  memory_scene_edit:{schema:toolSchemas.memory_scene_edit,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return editScene(env,await ctx.memory(true),id,input);}},
  memory_scene_members:{schema:toolSchemas.memory_scene_members,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return manageSceneMembers(env,await ctx.memory(true),id,input);}},
  memory_scene_checkpoint:{schema:toolSchemas.memory_scene_checkpoint,write:true,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return editSceneCheckpoint(env,await ctx.memory(true),id,input,ctx.notesRead===true);}},
  memory_scene_list:{schema:toolSchemas.memory_scene_list,write:false,area:'memory',action:async(env,actor,x,ctx)=>listScenes(env,await ctx.memory(false),x)},
  memory_scene_read:{schema:toolSchemas.memory_scene_read,write:false,area:'memory',action:async(env,actor,x,ctx)=>readScene(env,await ctx.memory(false),x.id)},
  memory_scene_history:{schema:toolSchemas.memory_scene_history,write:false,area:'memory',action:async(env,actor,x,ctx)=>{const {id,...input}=x;return sceneHistory(env,await ctx.memory(false),id,input);}},
  memory_list:{schema:toolSchemas.memory_list,write:false,area:'memory',action:async(env,actor,x,ctx)=>listMemoryEntries(env,await ctx.memory(false),x)},
  memory_read:{schema:toolSchemas.memory_read,write:false,area:'memory',action:async(env,actor,x,ctx)=>readMemoryEntry(env,await ctx.memory(false),x.id,x.includeArchived)},
  memory_history:{schema:toolSchemas.memory_history,write:false,area:'memory',action:async(env,actor,x,ctx)=>memoryEntryHistory(env,await ctx.memory(false),x.id,x.limit)}
};
const canRead=(scopes:readonly string[],area:ToolArea)=>area==='any'?scopes.includes('notes:read')||scopes.includes('memory:read'):scopes.includes(area+':read');
const canUse=(scopes:readonly string[],area:ToolArea,write:boolean)=>canRead(scopes,area)&&(!write||area==='any'||scopes.includes(area+':write'));
const noMemory=()=>Promise.reject(new MemoryError('INSUFFICIENT_SCOPE'));

export type ToolErrorBody={code:string;message:string;retryable:boolean;details?:unknown};
export type ToolOutcome={ok:true;value:unknown}|{ok:false;error:ToolErrorBody};
const toolArea=(name:RecalloomToolName):ToolArea=>toolDefinitions[name].area??'notes';

/** Tool catalogue facts shared with the Provider proxy, so both surfaces stay identical. */
export function toolInfo(name:RecalloomToolName){
  const definition=toolDefinitions[name];
  return {name,area:toolArea(name),write:definition.write,title:TOOL_GUIDANCE[name].title,description:TOOL_GUIDANCE[name].description,
    destructive:definition.write&&TOOL_GUIDANCE[name].destructive,inputSchema:advertisedJson.get(definition.schema)!};
}
export const TOOL_NAMES=Object.keys(toolDefinitions) as RecalloomToolName[];

// Public discovery is deliberately independent of the complete operation registry.
const HIGH_FREQUENCY=['get_help','search','browse','read_record','edit_record','memory_search','memory_read'] as const satisfies readonly RecalloomToolName[];
const maintenanceOperations=['index_diagnostics','index_pending','export_snapshot','import_snapshot'] as const satisfies readonly RecalloomToolName[];
const highFrequency=new Set<string>(HIGH_FREQUENCY),maintenanceSet=new Set<string>(maintenanceOperations);
const remaining=TOOL_NAMES.filter(n=>!highFrequency.has(n)&&!maintenanceSet.has(n));
const groups={
 knowledge_query:remaining.filter(n=>toolArea(n)==='notes'&&!toolDefinitions[n].write),
 knowledge_manage:remaining.filter(n=>toolArea(n)==='notes'&&toolDefinitions[n].write),
 memory_query:remaining.filter(n=>toolArea(n)==='memory'&&!toolDefinitions[n].write),
 memory_manage:remaining.filter(n=>toolArea(n)==='memory'&&toolDefinitions[n].write&&!n.startsWith('memory_scene_')),
 scene_manage:remaining.filter(n=>toolArea(n)==='memory'&&toolDefinitions[n].write&&n.startsWith('memory_scene_')),
 maintenance:[...maintenanceOperations]
} as const;
type GroupName=keyof typeof groups;
const groupGuidance:Record<GroupName,{title:string;description:string;readOnly:boolean;destructive:boolean}>={
 knowledge_query:{title:'Query knowledge',description:'Query paths, versions, tasks, tags, links, feeds, collections and archives. Use get_help({tool:"knowledge_query"}) for operations.',readOnly:true,destructive:false},
 knowledge_manage:{title:'Manage knowledge',description:'Create, organize and manage records, folders, tasks, tags, links, feeds and collections. Use get_help({tool:"knowledge_manage",operation:"create_record"}) for arguments.',readOnly:false,destructive:true},
 memory_query:{title:'Query Memory',description:'List memories, inspect history, and read scenes. Use get_help({tool:"memory_query"}) for operations.',readOnly:true,destructive:false},
 memory_manage:{title:'Manage Memory',description:'Record agent observations; create, update, reinforce, invalidate, archive and restore memories. Use get_help({tool:"memory_manage"}) for operations and exact arguments.',readOnly:false,destructive:true},
 scene_manage:{title:'Manage scenes',description:'Create projects and goals, edit scene properties/lifecycle, manage member memories and edit checkpoints. Use get_help({tool:"scene_manage"}) for operations.',readOnly:false,destructive:true},
 maintenance:{title:'Maintenance',description:'Index diagnostics and maintenance, knowledge snapshot export/import. Use get_help({tool:"maintenance"}) for operations.',readOnly:false,destructive:true}
};
const isGroup=(name:string):name is GroupName=>Object.hasOwn(groups,name);
export const isMcpTool=(name:string):boolean=>Object.hasOwn(toolDefinitions,name)||isGroup(name);
const managementOperations=new Set<RecalloomToolName>(['memory_record','memory_archive','memory_restore','memory_edit','memory_restructure','memory_identity','memory_archive_repair','memory_confirm_evidence','memory_evidence_candidates','memory_forget','memory_scene_create','memory_scene_edit','memory_scene_members','memory_scene_checkpoint','memory_scene_forget']);
/** Discovery only; domain services independently enforce renewed consent on execution. */
export function operationAvailable(scopes:readonly string[],name:RecalloomToolName,managementVersion?:number){
 return canUse(scopes,toolArea(name),toolDefinitions[name].write)&&(!managementOperations.has(name)||managementVersion===2&&scopes.includes('memory:write'));
}
export function publicToolNames(scopes:readonly string[],managementVersion?:number):string[]{
 return [...HIGH_FREQUENCY.filter(n=>operationAvailable(scopes,n,managementVersion)),...Object.keys(groups).filter(n=>groups[n as GroupName].some(op=>operationAvailable(scopes,op,managementVersion)))];
}
function operationHelp(scopes:readonly string[],tool:string,operation?:string,managementVersion?:number){
 const available=isGroup(tool)?groups[tool].filter(n=>operationAvailable(scopes,n,managementVersion)):Object.hasOwn(toolDefinitions,tool)&&operationAvailable(scopes,tool as RecalloomToolName,managementVersion)?[tool as RecalloomToolName]:[];
 if(!available.length)throw new StorageError('UNKNOWN_OPERATION','Unknown or unauthorized tool; call get_help for help.');
 const selected=operation??(!isGroup(tool)?tool:undefined);
 if(selected){
  const name=available.find(n=>n===selected);
  if(!name)throw new StorageError('UNKNOWN_OPERATION','Unknown or unauthorized operation; call get_help with the tool name.');
  return {tool,operation:name,...toolInfo(name)};
 }
 return {tool,operations:available.map(n=>{const info=toolInfo(n);return {name:n,title:info.title,write:info.write,destructive:info.destructive};}),
  note:'Call get_help with tool and operation for the exact argument schema.'};
}
export async function runGroupedOperation(env:Env,scopes:readonly string[],actor:string,group:GroupName,raw:unknown,ctx:ToolContext&{onWrite?:()=>void}):Promise<ToolOutcome>{
 const parsed=compactSchema.safeParse(raw);
 if(!parsed.success)return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Expected operation and args',retryable:false,details:parsed.error.issues.map(i=>({path:i.path.join('.'),message:i.message}))}};
 const name=groups[group].find(n=>n===parsed.data.operation);
 if(!name)return {ok:false,error:{code:'UNKNOWN_OPERATION',message:'Unknown operation for '+group+'; call get_help with this tool name.',retryable:false}};
 return runTool(env,scopes,actor,name,parsed.data.args,ctx);
}


/** One authorized tool call: scope check, short-ID expansion, strict validation, action and
 * error mapping. Used by every MCP tool and by the Provider knowledge proxy. */
export async function runTool(env:Env,scopes:readonly string[],actor:string,name:RecalloomToolName,raw:unknown,ctx:ToolContext&{onWrite?:()=>void}):Promise<ToolOutcome>{
  const definition=toolDefinitions[name],area=toolArea(name),write=definition.write;
  try {
    if(!canUse(scopes,area,write))
      throw new StorageError('INSUFFICIENT_SCOPE',write
        ? `This operation requires ${area}:read and ${area}:write. Reconnect Recalloom and approve write access on the OAuth consent page.`
        : `This operation requires ${area}:read`);
    const strict=strictJson.get(definition.schema)!;
    // Authenticate Memory before any short-ID lookup; reuse that access for the action.
    // Full UUIDs retain the original path (no extra lookup).
    let access:Awaited<ReturnType<ToolContext['memory']>>|undefined;
    const memory=async(w:boolean)=>access??=await ctx.memory(w);
    const archiveLookup=name==='memory_restore'||name==='memory_archive_repair'||name==='memory_restructure'||name==='memory_lineage'||name==='memory_forget'||name==='memory_history'||name==='memory_scene_members'||name==='memory_read'&&Boolean(raw&&typeof raw==='object'&&'includeArchived'in raw&&raw.includeArchived===true);
    const expanded=schemaHasIds(strict)?await expandShortIds(env,area==='memory'?'memory':'knowledge',strict,raw,()=>memory(write),archiveLookup):raw;
    const data=definition.schema.parse(expanded);
    const helpInput=name==='get_help'?data as z.infer<typeof toolSchemas.get_help>:undefined;
    const value=helpInput?.tool?operationHelp(scopes,helpInput.tool,helpInput.operation,ctx.managementVersion):await definition.action(env,actor,data,{...ctx,memory,notesRead:scopes.includes('notes:read')});
    if(write)ctx.onWrite?.();
    return {ok:true,value};
  }catch(error) {
    const message=error instanceof Error?error.message:String(error);
    const code=error instanceof StorageError||error instanceof MemoryError?error.code:error instanceof z.ZodError?'INVALID_ARGUMENT':/PATH_CONFLICT|UNIQUE constraint failed: (?:records|folders)\./.test(message)?'PATH_CONFLICT':/FOREIGN KEY constraint failed/.test(message)?'REFERENTIAL_CONFLICT':'OPERATION_FAILED';
    const retryable=['VERSION_CONFLICT','METADATA_CONFLICT','TASK_ORDER_CONFLICT','ORDER_VERSION_CONFLICT','SNAPSHOT_CHANGED','STALE_REVISION'].includes(code);
    const details=error instanceof z.ZodError?error.issues.map(issue=>({path:issue.path.join('.'),message:issue.message})):error instanceof StorageError?error.details:undefined;
    return {ok:false,error:{code,message,retryable,...(details?{details}:{})}};
  }
}

/** `memory` builds a trusted MemoryAccess from the verified OAuth token; it is absent
 * for callers that cannot hold Memory scopes. Tools outside the caller's read scopes are
 * neither listed nor callable. */
export function createRecalloomServer(env:Env,scopes:string[],actor='oauth-client',onWrite?:()=>void,requestedTool?:string,memory:ToolContext['memory']=noMemory,compact=false,managementVersion?:number) {
  const mcp=new McpServer({name:'recalloom',version:'0.1.0'}, {instructions:SERVER_INSTRUCTIONS,capabilities:{tools:{},resources:{}}});
  // Same canonical Markdown as get_help: MCP clients may discover/read these
  // static resources without accessing D1, Vectorize, or user records.
  for(const doc of requestedTool?[]:listHelpResources()){
    mcp.registerResource('recalloom-help-'+doc.topic,doc.uri,{
      title:doc.title,description:doc.summary,mimeType:'text/markdown'
    },async uri=>{
      if(!canRead(scopes,'any'))
        throw new StorageError('INSUFFICIENT_SCOPE','Reading help requires notes:read or memory:read');
      return {contents:[{uri:uri.href,mimeType:'text/markdown',text:doc.content}]};
    });
  }
  const result=(outcome:ToolOutcome)=>{
    if(outcome.ok)return {content:[{type:'text' as const,text:JSON.stringify(outcome.value)}],structuredContent:{result:outcome.value} as any};
    return {content:[{type:'text' as const,text:JSON.stringify(outcome.error)}],structuredContent:outcome.error as any,isError:true};
  };
  const names=requestedTool?[requestedTool]:compact?publicToolNames(scopes,managementVersion):TOOL_NAMES;
  for(const name of names){
    if(isGroup(name)){
      if(!groups[name].some(op=>canRead(scopes,toolArea(op))))continue;
      const guidance=groupGuidance[name];
      mcp.registerTool(name,{title:guidance.title,description:guidance.description,inputSchema:inputSchemas.get(compactSchema) as any,
        annotations:{readOnlyHint:guidance.readOnly,destructiveHint:guidance.destructive,idempotentHint:guidance.readOnly}},async(raw:any)=>
        result(await runGroupedOperation(env,scopes,actor,name,raw,{memory,onWrite,managementVersion})));
      continue;
    }
    if(!Object.hasOwn(toolDefinitions,name))continue;
    const operation=name as RecalloomToolName;
    const definition=toolDefinitions[operation],area=toolArea(operation),write=definition.write;
    if(!canRead(scopes,area))continue;
    const guidance=TOOL_GUIDANCE[operation];
    mcp.registerTool(name,{
      title:guidance.title,
      description:guidance.description,
      inputSchema:inputSchemas.get(definition.schema) as any,
      // Tool annotations are advisory. Auth scope checks and revision controls remain authoritative.
      annotations:{readOnlyHint:!write,destructiveHint:write&&guidance.destructive,idempotentHint:!write||name==='mutate_tasks'}
    },async (raw:any)=>{
      return result(await runTool(env,scopes,actor,operation,raw,{memory,onWrite,managementVersion}));
    });
  }
  return mcp;
}
