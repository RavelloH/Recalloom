import type {Env} from './types.js';
import {recordPathChain} from './record-paths.js';
import type {PassageDocument,SearchCandidate,SourceWindow} from './search-passage.js';

const INLINE_BYTES=8192;
const FULL_BATCH_BYTES=1_550_000;
const MAX_FULL_BYTES=12*1024*1024;
const MAX_RECORDS=90;
const MAX_WINDOWS=8;
const MAX_WINDOW_BYTES=2*1024*1024;
const SPAN_CONTEXT=512;
const MAX_INDEXED_SPAN=4096;

type Original=Omit<PassageDocument,'content'> & {id:string;bytes:number;embeddedNul:number;content:string|null};
type WindowRow=Omit<SourceWindow,'content'> & {id:string;revision:number;ordinal:number;content:string|null};
type SpanRequest={id:string;revision:number;start:number;end:number};
export type PassageReadBudget={full:number;windows:number};

function utf16Length(value:string){
 let withoutLeadingBytes=value;
 // UTF-8 F0–F4 lead supplementary code points. Continuation bytes cannot
 // contain these values. Counting removed bytes adds one UTF-16 unit per pair.
 for(const byte of ['F0','F1','F2','F3','F4']){
  withoutLeadingBytes=`replace(${withoutLeadingBytes}, CAST(X'${byte}' AS TEXT), '')`;
 }
 return `length(${value})+length(CAST(${value} AS BLOB))-length(CAST(${withoutLeadingBytes} AS BLOB))`;
}
const newlineCount=(value:string)=>{
 const normalized=`replace(replace(${value},char(13)||char(10),char(10)),char(13),char(10))`;
 return `length(${normalized})-length(replace(${normalized},char(10),''))`;
};

export async function loadPassageSources(env:Env,query:string,rows:SearchCandidate[],scope:string,bind:(string|number)[],
 previous?:Map<string,PassageDocument>,budget:PassageReadBudget={full:0,windows:0}){
 const byRecord=new Map<string,SearchCandidate[]>();
 for(const row of rows){
  const prior=byRecord.get(row.id);
  if(prior)prior.push(row);else byRecord.set(row.id,[row]);
 }
 const ids=[...byRecord.keys()].slice(0,MAX_RECORDS);
 const current=new Map<string,PassageDocument>();
 let truncated=byRecord.size>ids.length;
 if(!ids.length)return {current,truncated};
 const originals=(await env.DB.prepare(`WITH RECURSIVE eligible AS MATERIALIZED (
   SELECT r.id,r.name,r.status,r.folder_id,c.revision,f.name AS folderName,CAST(j.key AS INTEGER) AS priority,
     length(CAST(c.content AS BLOB)) AS bytes,instr(c.content,char(0)) AS embeddedNul,
     CASE WHEN length(CAST(c.content AS BLOB))<=? AND (json_extract(j.value,'$.revision') IS NOT c.revision
       OR json_extract(j.value,'$.name') IS NOT r.name) THEN c.content END AS content
   FROM json_each(?) j JOIN records r ON r.id=json_extract(j.value,'$.id') JOIN record_contents c ON c.record_id=r.id
   LEFT JOIN folders f ON f.id=r.folder_id WHERE ${scope}
  ), ${recordPathChain('SELECT id,folder_id,name,0 FROM eligible')}
  SELECT e.*, '/'||chain.path AS path FROM eligible e LEFT JOIN chain
   ON chain.record_id=e.id AND chain.folder_id IS NULL ORDER BY e.priority`)
  .bind(INLINE_BYTES,JSON.stringify(ids.map(id=>{
   const cached=previous?.get(id);
   return {id,...(cached&&!cached.partial?{revision:cached.revision,name:cached.name}:{})};
  })),...bind).all<Original>()).results;
 const metadata=new Map(originals.map(row=>[row.id,row]));
 const windows:Array<{id:string;revision:number;position:number}>=[];
 const spans:SpanRequest[]=[];
 const full:Original[]=[];
 for(const record of originals){
  const candidates=byRecord.get(record.id)!.filter(row=>row.revision===record.revision);
  if(!candidates.length)continue;
  if(record.content!==null){
   current.set(record.id,{...record,content:record.content});
   continue;
  }
  const prior=previous?.get(record.id);
  const cached=prior?.revision===record.revision && prior.name===record.name?prior:undefined;
  const literal=candidates.find(row=>row.source==='literal' && row.matchPosition && row.matchPosition>0);
  const needsFull=record.embeddedNul || candidates.some(row=>
   !row.sourceSpan && !(row.source==='literal' && row.matchPosition && row.matchPosition>0));
  if(cached && !cached.partial){
   current.set(record.id,{...record,content:cached.content});
   if(record.bytes>INLINE_BYTES && needsFull)full.push(record);
   continue;
  }
  if(cached)current.set(record.id,{...record,content:'',partial:true,windows:cached.windows,spanWindows:cached.spanWindows});
  else if(candidates.some(row=>row.sourceSpan))current.set(record.id,{...record,content:'',partial:true});
  if(needsFull)full.push(record);
  if(record.embeddedNul)continue; // SQLite character positions stop at NUL.
  if(literal && !cached?.windows)windows.push({id:record.id,revision:record.revision,position:literal.matchPosition!});
  const seen=new Set<number>();
  for(const row of candidates){
   const span=row.sourceSpan;
   if(!span || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) || span.start<0 ||
      span.end<=span.start || span.end-span.start>MAX_INDEXED_SPAN || span.end>record.bytes)continue;
   if(seen.has(span.start) || cached?.spanWindows?.has(span.start))continue;
   spans.push({id:record.id,revision:record.revision,...span});
   seen.add(span.start);
  }
 }
 // Limit bytes pulled from SQLite even for compatibility hits that require
 // their complete original (for example, a legacy vector with no offsets).
 // A large declined candidate never consumes the budget of a later record.
 let fullBytes=budget.full;
 let batch:Original[]=[];
 let batchBytes=0;
 const loadFull=async()=>{
  if(!batch.length)return;
  const selected=JSON.stringify(batch.map(({id,revision})=>({id,revision})));
  const list=(await env.DB.prepare(`SELECT r.id,r.name,r.status,c.revision,c.content,f.name AS folderName
    FROM json_each(?) j JOIN records r ON r.id=json_extract(j.value,'$.id') JOIN record_contents c ON c.record_id=r.id
    LEFT JOIN folders f ON f.id=r.folder_id WHERE c.revision=json_extract(j.value,'$.revision') AND ${scope}`)
   .bind(selected,...bind).all<PassageDocument&{id:string}>()).results;
  for(const document of list){
   const path=metadata.get(document.id)?.path;
   current.set(document.id,{...document,path});
  }
  batch=[];batchBytes=0;
 };
 for(const record of full){
  if(record.bytes>FULL_BATCH_BYTES||fullBytes+record.bytes>MAX_FULL_BYTES){
   if(!current.get(record.id)?.partial)current.delete(record.id);
   truncated=true;continue;
  }
  fullBytes+=record.bytes;
  if(current.get(record.id)?.partial===undefined && current.has(record.id))continue;
  if(batchBytes+record.bytes>FULL_BATCH_BYTES)await loadFull();
  batchBytes+=record.bytes;
  batch.push(record);
 }
 await loadFull();
 let windowBytes=budget.windows;
 for(const document of current.values()){
  for(const window of document.windows??[])windowBytes+=window.bytes;
  for(const window of document.spanWindows?.values()??[])windowBytes+=window.bytes;
 }
 const indexed=spans.filter(({id})=>current.get(id)?.partial??true);
 for(let i=0;i<indexed.length;i+=16){
  if(windowBytes>=MAX_WINDOW_BYTES){truncated=true;break;}
  // SQLite counts code points. The total supplementary count bounds the
  // binary search for the UTF-16 offset. For BMP-only text the bounds agree.
  const list=(await env.DB.prepare(`WITH RECURSIVE
    requested AS MATERIALIZED (
     SELECT CAST(j.key AS INTEGER) AS ordinal,r.id,c.revision,c.content AS body,
       json_extract(j.value,'$.start') AS target,length(c.content) AS points,${utf16Length('c.content')} AS units
     FROM json_each(?) j JOIN records r ON r.id=json_extract(j.value,'$.id')
     JOIN record_contents c ON c.record_id=r.id
     WHERE c.revision=json_extract(j.value,'$.revision') AND ${scope}
    ), positions(ordinal,lo,hi,probe) AS (
     SELECT ordinal,max(0,target-(units-points)),min(target,points),NULL FROM requested WHERE target<units
     UNION ALL
     SELECT p.ordinal,CASE WHEN probe<=r.target THEN (lo+hi+1)/2 ELSE lo END,
       CASE WHEN probe>r.target THEN (lo+hi+1)/2-1 ELSE hi END,
       CASE WHEN probe IS NULL THEN ${utf16Length('substr(r.body,1,(lo+hi+1)/2)')} END
     FROM positions p JOIN requested r ON r.ordinal=p.ordinal WHERE lo<hi
    ), starts AS (
     SELECT r.id,r.revision,r.ordinal,r.body,max(0,p.lo-${SPAN_CONTEXT}) AS left
     FROM requested r JOIN positions p ON p.ordinal=r.ordinal AND p.lo=p.hi
    ), aligned AS (
     SELECT *,left-CASE WHEN left>0 AND substr(body,left,2)=char(13)||char(10) THEN 1 ELSE 0 END AS point
     FROM starts
    ), sliced AS MATERIALIZED (
     SELECT id,revision,ordinal,substr(body,point+1,${MAX_INDEXED_SPAN+SPAN_CONTEXT*2+2}) AS content,
       substr(body,1,point) AS prefix FROM aligned
    )
    SELECT id,revision,ordinal,content,length(CAST(content AS BLOB)) AS bytes,${utf16Length('prefix')} AS start,${newlineCount('prefix')} AS lines
    FROM sliced ORDER BY ordinal`).bind(JSON.stringify(indexed.slice(i,i+16)),...bind).all<WindowRow>()).results;
  for(const row of list){
   if(row.content===null)continue;
   const bytes=row.bytes;
   if(windowBytes+bytes>MAX_WINDOW_BYTES){truncated=true;continue;}
   windowBytes+=bytes;
   const record=metadata.get(row.id)!;
   const document=current.get(row.id)??{...record,content:'',partial:true};
   document.spanWindows??=new Map();
   document.spanWindows.set(indexed[i+row.ordinal]!.start,{start:row.start,lines:row.lines,content:row.content,bytes});
   current.set(row.id,document);
  }
 }
 // Literal positions from instr() are code-point offsets. Only the window
 // crosses the binding, with the prefix summarized in SQLite for exact JS
 // offsets and CRLF-aware line numbering. Each query reads at most eight
 // windows from a small group of records.
 const pending=windows.filter(({id})=>current.get(id)?.partial??true);
 const width=512+Array.from(query).length+1536;
 for(let i=0;i<pending.length;i+=4){
  if(windowBytes>=MAX_WINDOW_BYTES){truncated=true;break;}
  const list=(await env.DB.prepare(`WITH RECURSIVE
    options(needle,max_hits,width) AS (VALUES(?,?,?)),
    eligible AS MATERIALIZED (
     SELECT r.id,c.revision,c.content,CAST(j.key AS INTEGER) AS priority, json_extract(j.value,'$.position') AS position
     FROM json_each(?) j JOIN records r ON r.id=json_extract(j.value,'$.id')
     JOIN record_contents c ON c.record_id=r.id
     WHERE c.revision=json_extract(j.value,'$.revision') AND ${scope}
    ),
    hits(id,position,relative,ordinal) AS (
     SELECT id,position,position,1 FROM eligible UNION ALL
     SELECT h.id,h.position+length(o.needle)-1+
       instr(lower(substr(e.content,h.position+length(o.needle))),o.needle),
       instr(lower(substr(e.content,h.position+length(o.needle))),o.needle),h.ordinal+1
     FROM hits h JOIN eligible e ON e.id=h.id CROSS JOIN options o
     WHERE h.relative>0 AND h.ordinal<=o.max_hits
    ),
    starts AS (
     SELECT h.id,h.ordinal,e.revision,e.priority,e.content AS body,max(0,h.position-513) AS left
     FROM hits h JOIN eligible e ON e.id=h.id WHERE h.relative>0
    ),
    aligned AS (
     SELECT *,left-CASE WHEN left>0 AND substr(body,left,2)=char(13)||char(10) THEN 1 ELSE 0 END AS point
     FROM starts
    ),
    sliced AS MATERIALIZED (
     SELECT A.id,A.revision,A.priority,A.ordinal,
       CASE WHEN A.ordinal<=o.max_hits THEN substr(A.body,A.point+1,o.width) END AS content,
       CASE WHEN A.ordinal<=o.max_hits THEN substr(A.body,1,A.point) END AS prefix
     FROM aligned A CROSS JOIN options o
    )
    SELECT id,revision,ordinal,content,length(CAST(content AS BLOB)) AS bytes,${utf16Length('prefix')} AS start,${newlineCount('prefix')} AS lines
    FROM sliced ORDER BY priority,ordinal`).bind(query.toLowerCase(),MAX_WINDOWS,width,
    JSON.stringify(pending.slice(i,i+4)),...bind).all<WindowRow>()).results;
  for(const row of list){
   if(row.content===null){truncated=true;continue;}
   const bytes=row.bytes;
   if(windowBytes+bytes>MAX_WINDOW_BYTES){truncated=true;continue;}
   windowBytes+=bytes;
   const record=metadata.get(row.id)!;
   const document=current.get(row.id)??{...record,content:'',partial:true};
   (document.windows??=[]).push({start:row.start,lines:row.lines,content:row.content,bytes});
   current.set(row.id,document);
  }
 }
 budget.full=fullBytes;
 budget.windows=windowBytes;
 return {current,truncated};
}
