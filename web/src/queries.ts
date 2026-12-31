import {QueryClient,infiniteQueryOptions,queryOptions} from '@tanstack/react-query';
import {api,activity,browse,queryString,record,tasks} from './api';
import type {Event,RecentUpdate} from './types';
import type {RelationsResponse,GraphResponse} from './graph-types';

/** One client for React and route loaders, so a loader-warmed cache is what pages read. */
export const queryClient=new QueryClient({defaultOptions:{queries:{retry:1,staleTime:15_000,refetchOnWindowFocus:false}}});

export type FolderDetail={id:string;name:string;parentId:string|null;description?:string;metadataRevision:number};
export type SearchMode='auto'|'literal'|'metadata'|'semantic'|'hybrid'|'lexical';
export type SearchGranularity='document'|'passage'|'grouped';
export type SearchHit={id:string;name:string;kind?:string;description?:string;snippet?:string;snippetFormat?:'text'|'markdown';revision?:number;chunkIndex?:number;lineStart?:number;lineEnd?:number;path?:string;folderName?:string|null;score?:number;semanticScore?:number;source?:'exact'|'literal'|'metadata'|'bm25'|'semantic'|'hybrid';passageId?:string;headingPath?:string[];passages?:SearchHit[]};
export type SearchResult={items:SearchHit[];appliedLimit:number;limitClamped?:boolean;searchSettingsUnavailable?:boolean;indexMayLag?:boolean;lexicalIndexMayLag?:boolean;semanticIndexMayLag?:boolean;semanticExpansionUnavailable?:boolean;partialResults?:{sourceBudget?:boolean;snippetBudget?:boolean};passageCount?:number;documentCount?:number;degraded?:boolean;unavailableChannels?:Array<'bm25'|'literal'|'semantic'|'rerank'>;navigation?:{match:'exact'|'ambiguous'|'missing'}};

export const recordQuery=(id:string)=>queryOptions({queryKey:['record',id],queryFn:()=>record(id)});
/** The editor pins its base on mount, so a cached record must be refreshed first. */
export const loadRecord=(client:QueryClient,id:string)=>client.fetchQuery({...recordQuery(id),staleTime:0})
 .catch(()=>client.getQueryData(recordQuery(id).queryKey)??null);
export const relationsQuery=(id:string,semantic=true)=>queryOptions({
 queryKey:['relations',id,semantic],queryFn:()=>api<RelationsResponse>('/records/'+id+'/relations?semantic='+semantic),staleTime:45_000
});
export const graphQuery=(focusId?:string)=>queryOptions({
 queryKey:['knowledge-graph',focusId??'all'],
 queryFn:()=>api<GraphResponse>('/graph?'+queryString({focusId,limit:focusId?100:2000})),staleTime:45_000
});
export const folderQuery=(id:string)=>queryOptions({queryKey:['folder',id],queryFn:()=>api<FolderDetail>('/folders/'+id)});
export const folderPagesQuery=(folderId:string|null,query='',sort?:'name'|'updated')=>infiniteQueryOptions({
 queryKey:['browse-pages',folderId,query,sort],
 initialPageParam:undefined as string|undefined,
 queryFn:({pageParam,signal})=>browse(folderId,pageParam,{query:query||undefined,sort},signal),
 getNextPageParam:last=>last.page.hasMore&&last.page.nextCursor!=null?String(last.page.nextCursor):undefined
});
export type ArchivedRecord={id:string;name:string;kind:'document'|'task_list';folderId:string|null;folderName:string|null;archivedFromPath:string|null;archivedAt:string|null;metadataRevision:number;revision:number;updatedAt:string};
export type ArchiveFilters={kind?:'document'|'task_list';sort?:'archived'|'oldest'|'name'|'path'};
export const archivedRecordsQuery=(query='',filters:ArchiveFilters={})=>infiniteQueryOptions({
 queryKey:['archived-records',query,{kind:filters.kind,sort:filters.sort??'archived'}],
 initialPageParam:undefined as string|undefined,
 queryFn:({pageParam,signal})=>api<{items:ArchivedRecord[];total:number;page:{hasMore:boolean;nextCursor:string|null}}>('/archives?'+queryString({cursor:pageParam,limit:50,query,...filters}),{signal}),
 getNextPageParam:last=>last.page.hasMore?last.page.nextCursor??undefined:undefined
});
export const tasksQuery=(recordId?:string)=>queryOptions({queryKey:['tasks',recordId??'all'],queryFn:()=>tasks(recordId?{recordId}:undefined)});
export const activityQuery=()=>queryOptions({queryKey:['activity'],queryFn:activity});
export const recentUpdatesQuery=()=>queryOptions({
 queryKey:['recent-updates'],
 queryFn:()=>api<{items:RecentUpdate[]}>('/recent-updates?limit=8'),
 // A fresh home mount should reflect changes just saved in another route.
 refetchOnMount:'always',
 staleTime:30_000
});
export const activityPagesQuery=()=>infiniteQueryOptions({
 queryKey:['recent-activity'],
 initialPageParam:undefined as string|undefined,
 queryFn:({pageParam})=>api<{items:Event[];page:{hasMore:boolean;nextCursor:string|null}}>('/activity?'+queryString({cursor:pageParam,limit:50})),
 getNextPageParam:last=>last.page.hasMore?last.page.nextCursor??undefined:undefined
});

/** The quick switcher and the search page share this query, so both show the same ranking. */
export const searchQuery=(query:string,mode:SearchMode='auto',limit?:number,granularity?:SearchGranularity)=>queryOptions({
 queryKey:['search',query,mode,limit,granularity],
 queryFn:async({signal})=>{
  const run=(m:SearchMode)=>api<SearchResult>('/search?'+queryString({query,mode:m,limit,granularity}),{signal});
  if(mode!=='auto'||granularity)return run(mode);
  // Semantic search depends on Workers AI; when it is unavailable, keyword results still answer.
  try{return await run('auto');}catch(error){if(signal.aborted)throw error;return {...(await run('literal')),degraded:true};}
 },
 staleTime:30_000,
 enabled:query.trim().length>0
});
export const searchModes:Array<{value:SearchMode;label:string;hint:string}>=[
 {value:'auto',label:'智能',hint:'关键词与语义结合'},
 {value:'literal',label:'关键词',hint:'标题与正文中的精确文本'},
 {value:'metadata',label:'名称',hint:'只匹配名称与描述'},
 {value:'lexical',label:'全文',hint:'按词项相关度检索原文'},
 {value:'semantic',label:'语义',hint:'按含义查找相关片段'}
];
export const isSearchMode=(value:unknown):value is SearchMode=>typeof value==='string'&&['auto','literal','metadata','semantic','hybrid','lexical'].includes(value);
