import type {Env} from './types.js';
import {StorageError} from './types.js';
import {STALE_NEIGHBORS_FROM} from './neighbors.js';

/** D1 holds authoritative edges; Vectorize supplies non-persistent candidates.
 * Nothing here inserts semantic similarity into record_links automatically.
 */
export type KnowledgeNode={
 id:string;name:string;kind:string;status:string;folderId:string|null;
 folderName:string|null;updatedAt:string;revision:number
};
export type KnowledgeEdge={
 id:string;sourceId:string;targetId:string;type:'explicit'|'reference'|'embed'|'semantic'|'folder';
 relation:string;score?:number;snippet?:string;support?:number
};
type ExplicitEdge=KnowledgeEdge & {type:'explicit'};
export type SemanticState='ready'|'indexing'|'unavailable'|'archived'|'disabled';
type IndexedChunk={chunk_id:string;record_id:string;revision:number;content:string};
const clamp=(n:number,min:number,max:number)=>Math.min(max,Math.max(min,n));
const MAX_GRAPH_NODES=2000;
const nodeFields='r.id,r.name,r.kind,r.status,r.folder_id AS folderId,f.name AS folderName,r.updated_at AS updatedAt,c.revision';

async function node(env:Env,id:string):Promise<KnowledgeNode>{
 const row=await env.DB.prepare('SELECT '+nodeFields+' FROM records r JOIN record_contents c ON c.record_id=r.id LEFT JOIN folders f ON f.id=r.folder_id WHERE r.id=?')
  .bind(id).first<KnowledgeNode>();
 if(!row)throw new StorageError('RECORD_NOT_FOUND');
 return row;
}

export function joinEdges(rows:Array<{sourceId:string;targetId:string;relation:string}>):ExplicitEdge[]{
 return rows.map(row=>({
  id:'explicit:'+row.sourceId+':'+row.targetId+':'+row.relation,
  sourceId:row.sourceId,targetId:row.targetId,type:'explicit',
  relation:row.relation
 }));
}

async function wikiLinksFor(env:Env,id:string):Promise<KnowledgeEdge[]>{
 const rows=(await env.DB.prepare(
  "SELECT source_id AS sourceId,target_id AS targetId,kind FROM record_references WHERE target_id IS NOT NULL AND (source_id=? OR target_id=?) GROUP BY source_id,target_id,kind ORDER BY source_id,target_id LIMIT 200"
 ).bind(id,id).all()).results as Array<{sourceId:string;targetId:string;kind:'link'|'embed'}>;
 return rows.map(r=>({id:'wiki:'+r.kind+':'+r.sourceId+':'+r.targetId,
  sourceId:r.sourceId,targetId:r.targetId,type:r.kind==='link'?'reference':'embed',
  relation:r.kind==='link'?'正文引用':'内容嵌入'}));
}
async function linksFor(env:Env,id:string,limit=120):Promise<ExplicitEdge[]>{
 const rows=(await env.DB.prepare(
  'SELECT source_id AS sourceId,target_id AS targetId,relation FROM record_links WHERE source_id=? OR target_id=? ORDER BY relation,source_id,target_id LIMIT ?'
 ).bind(id,id,clamp(limit,1,200)).all()).results as Array<{sourceId:string;targetId:string;relation:string}>;
 return joinEdges(rows);
}

/** Vectorize queryById uses existing embeddings: no new Workers AI calls.
 * Query at most 3 distinct chunks, verify both candidate and current source revisions
 * against D1, then collapse multiple chunk hits into document-level candidates.
 */
export async function relatedSemantic(env:Env,source:KnowledgeNode,limit=10):Promise<{status:SemanticState;edges:KnowledgeEdge[]}>{
 if(source.status==='archived')return {status:'archived',edges:[]};
 const current=(await env.DB.prepare(
  'SELECT chunk_id AS chunkId FROM search_chunks WHERE record_id=? AND revision=? ORDER BY chunk_index LIMIT 3'
 ).bind(source.id,source.revision).all()).results as Array<{chunkId:string}>;
 if(!current.length)return {status:'indexing',edges:[]};
 try{
  // Workers types expose queryById on newer Vectorize indexes, while the
  // Env binding is typed as the legacy VectorizeIndex. Support both safely.
  const index=env.VECTORIZE as VectorizeIndex & {queryById?:(id:string,options?:VectorizeQueryOptions)=>Promise<VectorizeMatches>};
  const options:VectorizeQueryOptions={topK:50,returnMetadata:'all'};
  const matched=await Promise.all(current.map(async row=>{
   if(index.queryById)return index.queryById(row.chunkId,options);
   const vector=(await index.getByIds([row.chunkId]))[0];
   if(!vector)return {count:0,matches:[]};
   return index.query(vector.values,options);
  }));
  const all=matched.flatMap((batch,ix)=>(batch.matches??[]).map(hit=>({
   id:hit.id,score:hit.score,metadata:hit.metadata,queryIndex:ix
  })));
  // Reserve no space for the source's own chunks, and never trust Vectorize metadata alone.
  const candidates=all.filter(m=>m.score>=0.5 && m.metadata &&
   typeof m.metadata.record_id==='string'&&m.metadata.record_id!==source.id &&
   typeof m.metadata.revision==='number');
  const ids=[...new Set(candidates.map(c=>c.id))].slice(0,120);
  if(!ids.length)return {status:'ready',edges:[]};
  const rows=(await env.DB.prepare(
   'SELECT s.chunk_id,s.content,s.revision,r.id AS record_id,c.revision AS current_revision,r.status FROM search_chunks s JOIN records r ON r.id=s.record_id JOIN record_contents c ON c.record_id=r.id WHERE s.chunk_id IN (SELECT value FROM json_each(?))'
  ).bind(JSON.stringify(ids)).all()).results as Array<IndexedChunk&{current_revision:number;status:string}>;
  const byChunk=new Map(rows.map(row=>[row.chunk_id,row]));
  const grouped=new Map<string,{score:number;support:Set<number>;snippet:string}>();
  for(const hit of candidates){
   const chunk=byChunk.get(hit.id);
   if(!chunk || chunk.status==='archived'||chunk.revision!==chunk.current_revision||
    chunk.revision!==Number(hit.metadata?.revision)||chunk.record_id!==hit.metadata?.record_id)continue;
   const score=clamp(hit.score,0,1);
   const existing=grouped.get(chunk.record_id);
   if(!existing){grouped.set(chunk.record_id,{score,support:new Set([hit.queryIndex]),snippet:chunk.content.slice(0,240)});}
   else{existing.support.add(hit.queryIndex);if(score>existing.score){existing.score=score;existing.snippet=chunk.content.slice(0,240);}}
  }
  const edges=[...grouped.entries()].map(([targetId,item])=>({
   id:'semantic:'+source.id+':'+targetId,sourceId:source.id,targetId,type:'semantic' as const,
   relation:'语义相似',score:Math.round(item.score*1000)/1000,
   snippet:item.snippet,support:item.support.size
  })).sort((a,b)=>(b.score!-a.score!)||(b.support!-a.support!)).slice(0,clamp(limit,1,25));
  return {status:'ready',edges};
 }catch(e){
  console.warn('Recalloom semantic relations unavailable',e instanceof Error?e.name:'unknown');
  // A local Wrangler session usually has no Workers AI/Vectorize data;
  // explicit relations must remain available even if semantic lookup fails.
  return {status:'unavailable',edges:[]};
 }
}

async function nodesByIds(env:Env,ids:string[]):Promise<KnowledgeNode[]>{
 if(!ids.length)return [];
 return (await env.DB.prepare(
  'SELECT '+nodeFields+' FROM records r JOIN record_contents c ON c.record_id=r.id LEFT JOIN folders f ON f.id=r.folder_id WHERE r.id IN (SELECT value FROM json_each(?))'
 ).bind(JSON.stringify(ids)).all()).results as KnowledgeNode[];
}

/** Strongest stored neighbours first, one edge per pair and a bounded degree per document. */
function pickSemantic(rows:Array<{sourceId:string;targetId:string;score:number}>,nodes:Map<string,KnowledgeNode>,
 confirmed:KnowledgeEdge[],focusId?:string):KnowledgeEdge[]{
 const pairs=new Set(confirmed.map(edge=>[edge.sourceId,edge.targetId].sort().join(':')));
 const degree=new Map<string,number>(),edges:KnowledgeEdge[]=[];
 for(const row of rows){
  const pair=[row.sourceId,row.targetId].sort().join(':');
  const cap=row.sourceId===focusId||row.targetId===focusId?8:4;
  if(!nodes.has(row.sourceId)||!nodes.has(row.targetId)||pairs.has(pair)||
   (degree.get(row.sourceId)??0)>=cap||(degree.get(row.targetId)??0)>=cap)continue;
  pairs.add(pair);
  edges.push({id:'semantic:'+row.sourceId+':'+row.targetId,sourceId:row.sourceId,targetId:row.targetId,
   type:'semantic',relation:'语义相似',score:Math.round(row.score*1000)/1000});
  for(const id of [row.sourceId,row.targetId])degree.set(id,(degree.get(id)??0)+1);
 }
 return edges;
}

async function storedNeighbors(env:Env,focusId?:string){
 const statement=env.DB.prepare('SELECT record_id AS sourceId,related_id AS targetId,score FROM record_neighbors'+
  (focusId?' WHERE record_id=? OR related_id=?':'')+' ORDER BY score DESC,record_id,related_id');
 return (await (focusId?statement.bind(focusId,focusId):statement.bind()).all()).results as Array<{sourceId:string;targetId:string;score:number}>;
}

export async function recordRelations(env:Env,id:string,options:{semantic?:boolean;limit?:number}={}){
 const source=await node(env,id);
 const explicit=await linksFor(env,id,160);
 const wiki=await wikiLinksFor(env,id);
 const confirmed:KnowledgeEdge[]=[...explicit,...wiki];
 const semantic=options.semantic===false?{status:'disabled' as const,edges:[] as KnowledgeEdge[]}:
  await relatedSemantic(env,source,clamp(options.limit??10,1,25));
 const allIds=[...new Set(confirmed.flatMap(e=>[e.sourceId,e.targetId]).concat(semantic.edges.map(e=>e.targetId)))].filter(peerId=>peerId!==source.id);
 const peers=await nodesByIds(env,allIds.slice(0,200));
 const byId=new Map(peers.map(p=>[p.id,p]));
 const links=confirmed.filter(e=>byId.has(e.sourceId===id?e.targetId:e.sourceId)).map(edge=>({
  ...edge,direction:edge.sourceId===id?'outgoing' as const:'incoming' as const,
  other:byId.get(edge.sourceId===id?edge.targetId:edge.sourceId)!
 }));
 const suggestions=semantic.edges.filter(e=>byId.has(e.targetId)&&
  !links.some(link=>link.other.id===e.targetId))
  .map(edge=>({...edge,other:byId.get(edge.targetId)!}));
 return {source,links,suggestions,semanticStatus:semantic.status,
  indexingMayLag:semantic.status==='indexing'||semantic.status==='unavailable'};
}

/** Reads D1 only: semantic edges come from the stored neighbours. */
export async function graphView(env:Env,options:{focusId?:string;limit?:number;semantic?:boolean}={}){
 const limit=clamp(options.limit??70,10,MAX_GRAPH_NODES),focusId=options.focusId;
 const semantic=options.semantic!==false;
 const nodes=new Map<string,KnowledgeNode>();
 const edges:KnowledgeEdge[]=[];
 let status:SemanticState=semantic?'ready':'disabled';
 let pending=0,truncated=false;
 if(focusId){
  const relations=await recordRelations(env,focusId,{semantic:false});
  nodes.set(focusId,relations.source);
  // Explicit links come first, then approximate candidates.
  for(const link of relations.links){
   if(nodes.size>=limit&&!nodes.has(link.other.id))break;
   nodes.set(link.other.id,link.other);
   edges.push({id:link.id,sourceId:link.sourceId,targetId:link.targetId,type:link.type,relation:link.relation});
  }
  if(semantic&&relations.source.status==='archived')status='archived';
  else if(semantic){
   const rows=await storedNeighbors(env,focusId);
   const peers=await nodesByIds(env,[...new Set(rows.map(row=>row.sourceId===focusId?row.targetId:row.sourceId))]);
   const candidates=new Map(peers.filter(peer=>peer.status!=='archived').map(peer=>[peer.id,peer]));
   candidates.set(focusId,relations.source);
   for(const edge of pickSemantic(rows,candidates,edges,focusId)){
    const other=candidates.get(edge.sourceId===focusId?edge.targetId:edge.sourceId)!;
    if(nodes.size>=limit&&!nodes.has(other.id))break;
    nodes.set(other.id,other);edges.push(edge);
   }
  }
  if(relations.source.folderId){
   const peers=(await env.DB.prepare(
    'SELECT '+nodeFields+' FROM records r JOIN record_contents c ON c.record_id=r.id LEFT JOIN folders f ON f.id=r.folder_id WHERE r.folder_id=? AND r.id!=? AND r.status!=\'archived\' ORDER BY r.updated_at DESC LIMIT 8'
   ).bind(relations.source.folderId,focusId).all()).results as KnowledgeNode[];
   for(const peer of peers){
    if(nodes.size>=limit&&!nodes.has(peer.id))break;
    nodes.set(peer.id,peer);
    if(!edges.some(e=>(e.sourceId===focusId&&e.targetId===peer.id)||(e.targetId===focusId&&e.sourceId===peer.id)))
     edges.push({id:'folder:'+focusId+':'+peer.id,sourceId:focusId,targetId:peer.id,type:'folder',relation:'同目录'});
   }
  }
 }else{
  const rows=(await env.DB.prepare(
   'SELECT '+nodeFields+' FROM records r JOIN record_contents c ON c.record_id=r.id LEFT JOIN folders f ON f.id=r.folder_id WHERE r.status!=\'archived\' ORDER BY r.updated_at DESC LIMIT ?'
  ).bind(limit+1).all()).results as KnowledgeNode[];
  truncated=rows.length>limit;
  for(const item of rows.slice(0,limit))nodes.set(item.id,item);
  if(nodes.size){
   const ids=JSON.stringify([...nodes.keys()]);
   const linked=(await env.DB.prepare(
    'SELECT source_id AS sourceId,target_id AS targetId,relation FROM record_links WHERE source_id IN (SELECT value FROM json_each(?)) AND target_id IN (SELECT value FROM json_each(?))'
   ).bind(ids,ids).all()).results as Array<{sourceId:string;targetId:string;relation:string}>;
   edges.push(...joinEdges(linked));
   const wiki=(await env.DB.prepare(
    "SELECT source_id AS sourceId,target_id AS targetId,kind FROM record_references WHERE target_id IS NOT NULL AND source_id IN (SELECT value FROM json_each(?)) AND target_id IN (SELECT value FROM json_each(?)) GROUP BY source_id,target_id,kind"
   ).bind(ids,ids).all()).results as Array<{sourceId:string;targetId:string;kind:'link'|'embed'}>;
   for(const item of wiki)edges.push({id:'wiki:'+item.kind+':'+item.sourceId+':'+item.targetId,
    sourceId:item.sourceId,targetId:item.targetId,type:item.kind==='link'?'reference':'embed',relation:item.kind==='link'?'正文引用':'内容嵌入'});
   if(semantic){
    edges.push(...pickSemantic(await storedNeighbors(env),nodes,edges));
    const stale=(await env.DB.prepare('SELECT s.record_id AS id '+STALE_NEIGHBORS_FROM).bind().all()).results as Array<{id:string}>;
    pending=stale.filter(row=>nodes.has(row.id)).length;
    if(pending&&!edges.some(edge=>edge.type==='semantic'))status='indexing';
   }
  }
 }
 return {nodes:[...nodes.values()],edges:edges.filter(e=>nodes.has(e.sourceId)&&nodes.has(e.targetId)),
  focusId:focusId??null,semanticStatus:status,semanticPending:pending,truncated,limit,scope:focusId?'local':'recent'};
}
