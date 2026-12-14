import {api,mutate,queryString} from '../api';

/* Owner Memory API (/api/memory). Mirrors src/memory/* responses. */
export type MemoryType='fact'|'episode'|'decision'|'preference'|'constraint'|'experience'|'intention';
export type CorePolicy='none'|'relevant'|'pinned';
export type NormativeForce='must_not'|'must'|'should'|'prefer'|'none';
export type Endpoint={kind:'known';at:string}|{kind:'unknown'}|{kind:'unbounded'};
export type Validity={start:Endpoint;end:Endpoint;precision:string;timeZone?:string;expression?:string};
export type MemoryListItem={id:string;type:MemoryType;title:string;subjectId:string|null;attributeKey:string|null;status:string;freshness:string;
 normativeForce:NormativeForce;stateRevision:number;semanticRevision:number;updatedAt:string;lastVerifiedAt:string|null;excerpt:string};
export type MemoryEntry={id:string;type:MemoryType;title:string;subject_id:string|null;attribute_key:string|null;qualifier_key:string|null;status:string;assertionStatus:string|null;lifecycle:'normal'|'archived';freshness:string;normative_force:NormativeForce;core_policy:CorePolicy;cardinality:string;origin:'source'|'derived';
 state_revision:number;semantic_revision:number;content:string;time:Validity;updated_at:string;last_verified_at:string|null};
export type MemoryRevision={semanticRevision:number;changeKind:string;disposition:string;time:Validity;reason:string;recordedAt:string;content:string;
 /** Older revisions predate trust tracking and carry no freshness. */
 snapshot?:{freshness?:string;trust?:'confirm'|'review';management?:string;derivedFrom?:{id:string;semanticRevision:number}[]};
 evidence:{id:string;sourceKind:string;basis:string;observedAt:string|null}[]};
export type MemoryEvidence={id:string;sourceKind:string;basis:string;content:string;observedAt:string|null;recordedAt:string;timeZone:string|null;sessionId:string|null;sequence:number|null};
export type MemoryHistory={id:string;status:string;revisions:MemoryRevision[];events:{kind:string;reason:string;recordedAt:string}[]};
export type CheckpointItem={text:string;sourceIds:string[]};
export type Checkpoint={approval:CheckpointItem|null;verified:CheckpointItem[];reported?:CheckpointItem[];next:(CheckpointItem&{status:'proposed'|'confirmed'})[];constraintRefs:string[];resourceRefs:string[];stateRevision:number;updatedAt:string};
export type Scene={id:string;kind:'persistent'|'goal';name:string;description:string;aliases?:string[];status:string;archivedFrom?:string|null;goalStatus:string|null;externalRef:string|null;stateRevision:number;updatedAt:string;
 checkpoint:Checkpoint|null;memories?:number;members?:{id:string;title:string;type:MemoryType;status:string}[]};
export type Diagnostics={entries:Record<string,number>;constraints:Record<string,number>;
 index:{bound:boolean;jobs:Record<string,number>;garbage:number;recentFailures:{attempts:number;error:string;at:string}[]};
 curation:{deferred:Record<string,number>;sessions:number;unprocessedMessages:number;lastActivity:string|null;commits:number;lastCommit:string|null};
 scenes:{kind:string;status:string;count:number}[];grants:number};

export const TYPE_LABELS:Record<MemoryType,string>={fact:'事实',episode:'事件',decision:'决定',preference:'偏好',constraint:'约束',experience:'经验',intention:'意图'};
export const CORE_LABELS:Record<CorePolicy,string>={none:'正常召回',relevant:'相关时优先',pinned:'常驻核心'};
export const FORCE_LABELS:Record<NormativeForce,string>={must_not:'禁止',must:'必须',should:'应当',prefer:'倾向',none:'无'};
export const DISPOSITION_LABELS:Record<string,string>={current:'当前',valid_history:'曾经有效',corrected_error:'已纠正（从未成立）',refined:'已细化',retired_unknown:'已结束',disputed:'有争议',withdrawn:'已撤回'};
export const BASIS_LABELS:Record<string,string>={'user-stated':'用户陈述','user-corrected':'用户纠正',observed:'观测','assistant-reported':'助手报告','external-reported':'外部内容',inferred:'推断'};
/** Trust: unverified entries are what an agent reported; nobody has confirmed them. */
export const FRESHNESS_LABELS:Record<string,string>={verified:'已确认',unverified:'未验证',needs_review:'待复核'};
export const requestId=()=>crypto.randomUUID().replaceAll('-','').slice(0,24);

export const memoryList=(filters:{status:string;query?:string;type?:string},cursor?:string)=>
 api<{items:MemoryListItem[];page:{hasMore:boolean;nextCursor:string|null}}>('/memory/entries?'+queryString({status:filters.status,query:filters.query||undefined,type:filters.type||undefined,cursor,limit:50}));
export const memoryEntry=(id:string)=>api<MemoryEntry>('/memory/entries/'+id+'?includeArchived=true');
export const memoryHistory=(id:string)=>api<MemoryHistory>('/memory/entries/'+id+'/history');
export const memoryEvidence=(id:string,revision:number,sourceId:string,signal?:AbortSignal)=>api<MemoryEvidence>(
 '/memory/entries/'+encodeURIComponent(id)+'/history/'+revision+'/evidence/'+encodeURIComponent(sourceId),{signal});
export const createMemory=(input:{type:MemoryType;title:string;content:string;normativeForce:NormativeForce})=>mutate('/memory/entries',{requestId:requestId(),...input});
export type RestructureInput={requestId:string;mode:'merge'|'split';originals:{id:string;expectedStateRevision:number}[];outputs:{type:MemoryType;title:string;content:string}[];reason:string;dryRun:boolean;previewToken?:string};
export const restructureMemory=(input:RestructureInput)=>mutate<{previewToken?:string;sourceReferences?:number;sceneIds?:string[];created?:string[];archived?:string[]}>('/memory/entries/restructure',input);
export type IdentityInput={requestId:string;expectedStateRevision:number;subjectId:string|null;attributeKey:string|null;qualifierKey:string|null;cardinality:'none'|'multi'|'single';reason:string;dryRun:boolean;previewToken?:string};
export const editIdentity=(id:string,input:IdentityInput)=>mutate<{previewToken?:string;subjectId?:string|null;attributeKey?:string|null;qualifierKey?:string|null;conflicts?:{id:string;title:string}[];historicalConflicts?:{id:string}[];items?:{id:string}[]}>('/memory/entries/'+id+'/identity',input);
export type LineagePage={items:{id:string;originalRevision:number;status:string|null;title:string|null;freshness:string|null;stateRevision:number|null;missing:boolean}[];nextAfterId:string|null};
export const readLineage=(id:string,direction:'origins'|'derived',afterId?:string)=>api<LineagePage>('/memory/entries/'+id+'/lineage?'+queryString({direction,afterId}));
export const evidenceCandidates=(id:string)=>api<{id:string;expectedStateRevision:number;items:{id:string;basis:string;recordedAt:string;observedAt:string|null}[]}>('/memory/entries/'+id+'/evidence-candidates');
export const confirmEvidence=(id:string,input:{requestId:string;expectedStateRevision:number;sourceId:string;reason:string;resolveDispute?:boolean})=>mutate('/memory/entries/'+id+'/confirm-evidence',input);
export const repairArchive=(id:string,input:{requestId:string;expectedStateRevision:number;reason:string})=>mutate('/memory/entries/'+id+'/archive-repair',input);
export const editMemory=(id:string,input:{expectedStateRevision:number;reason:string;changes:{type?:MemoryType;normativeForce?:NormativeForce;corePolicy?:CorePolicy;review?:true}})=>mutate('/memory/entries/'+id+'/edit',{requestId:requestId(),...input});
export const changeMemory=(id:string,input:{kind:'correct'|'supersede'|'refine';expectedStateRevision:number;content:string;reason:string})=>mutate('/memory/entries/'+id+'/change',{requestId:requestId(),...input});
/** Owner only. confirm attests the statement exactly as written; review flags it as doubtful. */
export const changeTrust=(id:string,input:{action:'confirm'|'review';expectedStateRevision:number;note?:string})=>
 mutate('/memory/entries/'+id+'/trust',{requestId:requestId(),...input});
export const setWithdrawn=(id:string,withdraw:boolean,expectedStateRevision:number,reason:string)=>mutate('/memory/entries/'+id+(withdraw?'/archive':'/restore'),{expectedStateRevision,reason});
export const forgetMemory=(id:string,expectedStateRevision:number,dryRun:boolean,previewToken?:string)=>
 mutate<{exclusiveSources:number;sharedSourcesKept:number;previewToken:string;affectedCheckpoints:number;sceneMemberships:number;deferredItems:number;directDerivedEntriesKept:number}>('/memory/entries/'+id+'/forget',{expectedStateRevision,confirm:'FORGET',dryRun,previewToken});
export const sceneList=(status:string)=>api<{items:Scene[]}>('/memory/scenes?'+queryString({status}));
export type SceneHistory={items:{revision:number;recordedAt:string;change:Record<string,number|string|null>}[];nextBeforeRevision:number|null};
export const readSceneHistory=(id:string,stream:'scene'|'checkpoint',beforeRevision?:number)=>api<SceneHistory>('/memory/scenes/'+id+'/history?stream='+stream+(beforeRevision?'&beforeRevision='+beforeRevision:''));
export const readScene=(id:string)=>api<Scene>('/memory/scenes/'+id);
export const createScene=(input:{name:string;description:string;aliases?:string[];kind:'persistent'|'goal'})=>mutate<Scene>('/memory/scenes',{requestId:requestId(),...input});
export const editScene=(id:string,input:{expectedStateRevision:number;name?:string;description?:string;aliases?:string[];restore?:true;status?:string;goalStatus?:string})=>mutate<Scene>('/memory/scenes/'+id+'/edit',input);
export const editSceneMembers=(id:string,input:{expectedStateRevision:number;mode:'add'|'remove'|'replace';entryIds:string[]})=>mutate<Scene>('/memory/scenes/'+id+'/members',input);
export const editCheckpoint=(id:string,input:{expectedStateRevision:number;expectedCheckpointRevision:number|null;approval?:CheckpointItem|null;verified?:CheckpointItem[];reported?:CheckpointItem[];next?:Checkpoint['next'];constraintRefs?:string[];resourceRefs?:string[];resourceRecordIds?:string[]})=>mutate<Scene>('/memory/scenes/'+id+'/checkpoint',input);
export const updateScene=(id:string,input:{expectedStateRevision:number;status?:string;goalStatus?:string})=>mutate<Scene>('/memory/scenes/'+id,input);
export const forgetScene=(id:string,expectedStateRevision:number,dryRun=true,previewToken?:string)=>mutate<{previewToken:string;memberMemoriesKept:number;checkpointDeleted:boolean}>('/memory/scenes/'+id+'/forget',{expectedStateRevision,confirm:'FORGET',dryRun,previewToken});
export const diagnostics=()=>api<Diagnostics>('/memory/diagnostics');
export const importSnapshot=(bundle:unknown,dryRun:boolean)=>mutate<{entries:number;sources:number;skippedIdentical:number;skippedForgotten:{entries:number;sources:number};conflictCount:number}>(
 '/memory/snapshot/import',{bundle,dryRun});

export function validityText(t:Validity){
 const day=(e:Endpoint)=>e.kind==='known'?new Date(e.at).toLocaleDateString('zh-CN'):e.kind==='unbounded'?'至今':'未知';
 if(t.start.kind==='unknown'&&t.end.kind==='unknown')return t.expression?'时间未知（'+t.expression+'）':'时间未知';
 return (t.start.kind==='known'?day(t.start):'未知')+' – '+(t.end.kind==='unbounded'?'至今':day(t.end));
}
