import type {SearchDocument} from './search-excerpt.js';
import {matchesIndexedSpan,searchExcerpt,verifiedSourceSpan} from './search-excerpt.js';
import {scanMarkdownHeadings} from './outline.js';
import {paragraphChunkSpans,reciprocalRankFusion} from './search-ranking.js';
import {searchSnippetRange} from './search-snippet.js';
import {RERANK_CANDIDATES,RERANK_CONTEXT_CHARS,RERANK_TOTAL_CHARS,type PassageReranker} from './search-rerank.js';

export const searchGranularities=['document','passage','grouped'] as const;
export type SearchGranularity=typeof searchGranularities[number];
export type SearchSpan={start:number;end:number};
export type SearchChannel='exact'|'metadata'|'literal'|'bm25'|'semantic';
export type SearchCandidate={
  id:string;name:string;kind:string;status:string;revision:number;score:number;
  source:SearchChannel|'hybrid';sourceText:string;
  chunkIndex?:number;sourceSpan?:SearchSpan;semanticScore?:number;lexicalScore?:number;folderName?:string|null;
  matchPosition?:number;
};
export type SearchEvidence=SearchSpan & {source:SearchChannel};
export type SearchHit=Omit<SearchCandidate,'sourceText'|'sourceSpan'|'matchPosition'> & {
  snippet:string;snippetFormat:'markdown'|'text';lineStart?:number;lineEnd?:number;
  path?:string;headingPath?:string[];sourceStart?:number;sourceEnd?:number;
  passageId?:string;evidence?:SearchEvidence[];locationDegraded?:true;
  snippetContext?:{start:number;end:number;prefix?:string};
  matchSources?:SearchChannel[];channelRanks?:Partial<Record<SearchChannel,number>>;
  rerankScore?:number;firstStageRank?:number;
  passages?:SearchHit[];
};

const MAX_SNIPPET_CHARS=1800;
const MAX_TOTAL_CHARS=36000;
const MAX_LITERAL_MATCHES=30;
const MAX_EVIDENCE=8;

function literalSpans(query:string,source:string):SearchSpan[]{
  const escaped=query.replace(/[.*+?^$${}()|[\]\\]/g,'\\$&');
  const spans:SearchSpan[]=[];
  for(const match of source.matchAll(new RegExp(escaped,'giu'))){
    spans.push({start:match.index!,end:match.index!+match[0].length});
    if(spans.length===MAX_LITERAL_MATCHES)break;
  }
  return spans;
}

function fullLineStart(content:string,start:number){
  if(!start)return 0;
  return Math.max(content.lastIndexOf('\r',start-1),content.lastIndexOf('\n',start-1))+1;
}

function fullLineEnd(content:string,end:number){
  const cr=content.indexOf('\r',end),lf=content.indexOf('\n',end);
  return Math.min(cr<0?content.length:cr,lf<0?content.length:lf);
}

function lineAt(content:string,offset:number){
  return 1+(content.slice(0,offset).match(/\r\n|\r|\n/g)?.length??0);
}

function headingPath(content:string,line:number){
  const stack:Array<{level:number;title:string}>=[];
  // Keep heading extraction on the same Markdown rules used by record outlines.
  for(const item of scanMarkdownHeadings(content.split(/\r\n|\r|\n/,line))){
    if(item.lineStart>line)break;
    while(stack.at(-1)&&stack.at(-1)!.level>=item.level)stack.pop();
    stack.push(item);
  }
  return stack.map(item=>item.title.slice(0,180));
}

function tablePrefix(content:string,start:number){
  if(!/^\s*\|/.test(content.slice(start,fullLineEnd(content,start))))return;
  const prefix=content.slice(Math.max(0,start-3000),start);
  const rows=prefix.split(/\r\n|\r|\n/);
  rows.pop();
  const separator=/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
  for(let i=rows.length-1;i>0 && rows[i]!.includes('|');i--){
    if(separator.test(rows[i]!) && rows[i-1]!.includes('|'))return rows[i-1]!+'\n'+rows[i]!+'\n';
  }
}

function expandMatch(content:string,match:SearchSpan):SearchSpan{
  const start=fullLineStart(content,match.start),end=fullLineEnd(content,Math.max(match.start,match.end-1));
  if(end-start<=MAX_SNIPPET_CHARS)return {start,end};
  // For a huge line, keep the evidence and display a bounded excerpt.
  return match;
}

function clipDisplay(content:string,span:SearchSpan,query:string){
  if(span.end-span.start<=MAX_SNIPPET_CHARS)return span;
  const window=searchSnippetRange(query,content.slice(span.start,span.end),MAX_SNIPPET_CHARS);
  return {start:span.start+window.start,end:span.start+window.end};
}

function display(content:string,span:SearchSpan,query:string){
  const expanded=expandMatch(content,span);
  const {start,end}=clipDisplay(content,expanded,query);
  const raw=content.slice(start,end);
  // A partial block might parse as a different construct. Keep its original text visible.
  const enclosing=content.slice(0,start).split(/\r\n|\r|\n/);
  enclosing.pop();
  let fence='',math=false,rmd=0;
  const update=(line:string)=>{
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(marker&&!math){
      if(!fence)fence=marker[1]!;
      else if(marker[1]![0]===fence[0]&&marker[1]!.length>=fence.length&&!marker[2]!.trim())fence='';
    }else if(!fence && /^\s*\$\$/.test(line)&&!/^\s*\$\$.+\$\$\s*$/.test(line))math=!math;
    if(!fence && !math && /^\s*:{3,}/.test(line)){
      if(/^\s*:{3,}\s*$/.test(line))rmd=Math.max(0,rmd-1);
      else if(!/:{3,}\s*$/.test(line))rmd++;
    }
  };
  enclosing.forEach(update);
  const startedInside=Boolean(fence || math || rmd);
  for(const line of raw.split(/\r\n|\r|\n/))update(line);
  const plain=startedInside || Boolean(fence || math || rmd) || start!==expanded.start || end!==expanded.end ||
    start!==fullLineStart(content,start) || end!==fullLineEnd(content,end);
  const prefix=plain?undefined:tablePrefix(content,start);
  return {
    snippet:(prefix??'')+raw,
    snippetFormat:plain?'text' as const:'markdown' as const,
    snippetContext:{start,end,...(prefix?{prefix}:{})},
  };
}

type EvidenceCandidate={
  row:SearchCandidate; span?:SearchSpan; match?:SearchSpan;
  evidence:SearchEvidence[]; ranks:Partial<Record<SearchChannel,number>>;
  locationDegraded?:true;window?:SourceWindow;
};
export type PassageEvidenceCache=Map<PassageDocument,EvidenceCandidate[]>;
export type SourceWindow={start:number;lines:number;content:string;bytes:number};
export type PassageDocument=SearchDocument & {path?:string;folderName?:string|null;status:string;
  partial?:true;windows?:SourceWindow[];spanWindows?:Map<number,SourceWindow>};

function candidateChannel(row:SearchCandidate):SearchChannel{
  return row.source==='hybrid'?'semantic':row.source;
}

function channelRanks(rows:SearchCandidate[]){
  const ranks=new Map<SearchCandidate,number>();
  const last:Partial<Record<SearchChannel,number>>={};
  for(const row of rows){
    const channel=candidateChannel(row);
    const rank=(last[channel]??0)+1;
    ranks.set(row,rank);
    last[channel]=rank;
  }
  return ranks;
}

export function planPassageSources(rows:SearchCandidate[],hybrid:boolean){
  const ranks=channelRanks(rows);
  const byId=new Map<string,{rows:SearchCandidate[];score:number;lexical?:number;semantic?:number}>();
  for(const row of rows){
    const document=byId.get(row.id)??{rows:[],score:0};
    document.rows.push(row);
    document.score=Math.max(document.score,row.score);
    const channel=candidateChannel(row);
    const rank=ranks.get(row)!;
    if(channel==='semantic')document.semantic??=rank;
    else document.lexical??=rank;
    byId.set(row.id,document);
  }
  // Assume the best two channel ranks overlap. Verifying the actual spans
  // can only reduce this ceiling, including when weak agreement is used.
  return [...byId.values()].map(({rows,score,lexical,semantic})=>({rows,ceiling:hybrid?
    Math.max(reciprocalRankFusion(lexical,semantic),lexical!==undefined&&lexical>8&&semantic!==undefined
      ?Math.max(reciprocalRankFusion(lexical),reciprocalRankFusion(undefined,semantic))+.025:0):score}))
    .sort((a,b)=>b.ceiling-a.ceiling);
}

function gather(query:string,rows:SearchCandidate[],documents:Map<string,PassageDocument>,ranked:Map<SearchCandidate,number>){
  const candidates:EvidenceCandidate[]=[];
  for(const row of rows){
    const document=documents.get(row.id);
    if(!document || document.revision!==row.revision)continue;
    const content=document.content,source=candidateChannel(row),ranks={[source]:ranked.get(row)!};
    if(document.partial && source==='literal'){
      for(const window of document.windows??[]){
        const absolutize=(span:SearchSpan)=>({start:span.start+window.start,end:span.end+window.start});
        for(const local of literalSpans(query,window.content)){
          const match=absolutize(local);
          const span=absolutize(expandMatch(window.content,local));
          candidates.push({row,span,match,ranks,evidence:[{...match,source}],window});
        }
      }
      continue;
    }
    if(document.partial){
      const span=row.sourceSpan;
      const window=span&&document.spanWindows?.get(span.start);
      const unlocated=()=>candidates.push({row,ranks,evidence:[],locationDegraded:true});
      if(!span||!window){
        if(span)unlocated();
        continue;
      }
      const start=span.start-window.start,end=span.end-window.start;
      const splitsSurrogate=(index:number)=>{
        const unit=window.content.charCodeAt(index);
        return unit>=0xDC00 && unit<=0xDFFF;
      };
      if(start<0||end<=start||end>window.content.length||splitsSurrogate(start)||splitsSurrogate(end)){
        unlocated();
        continue;
      }
      const slice=window.content.slice(start,end);
      if(source==='semantic'&&!matchesIndexedSpan(row.sourceText,slice,span.start===0)){
        unlocated();
        continue;
      }
      const local=source==='semantic'?literalSpans(query,slice)[0]:undefined;
      const match=local?{start:span.start+local.start,end:span.start+local.end}:undefined;
      candidates.push({row,span,match,ranks,evidence:[{...span,source}],window});
      continue;
    }
    if(source==='semantic'){
      const span=verifiedSourceSpan(row.sourceText,document,row.chunkIndex,row.sourceSpan);
      const local=span?literalSpans(query,content.slice(span.start,span.end))[0]:undefined;
      const match=local&&span?{start:span.start+local.start,end:span.start+local.end}:undefined;
      candidates.push({row,span,match,ranks,evidence:span?[{...span,source}]:[],locationDegraded:span?undefined:true});
      continue;
    }
    if(source==='bm25'){
      const span=row.sourceSpan && Number.isInteger(row.sourceSpan.start) && Number.isInteger(row.sourceSpan.end) &&
        row.sourceSpan.start>=0 && row.sourceSpan.end>row.sourceSpan.start && row.sourceSpan.end<=content.length?row.sourceSpan:undefined;
      candidates.push({row,span,ranks,evidence:span?[{...span,source}]:[],locationDegraded:row.sourceSpan&&!span?true:undefined});
      continue;
    }
    const matches=source==='literal'?literalSpans(query,content):[];
    if(matches.length){
      const prefix=row.name.length+1;
      const chunks=paragraphChunkSpans(row.name+'\n'+content);
      const seen=new Set<number>();
      for(const match of matches){
        const ordinal=chunks.findIndex(chunk=>chunk.start<=prefix+match.start&&chunk.end>=prefix+match.end);
        if(ordinal>=0 && seen.has(ordinal))continue;
        if(ordinal>=0)seen.add(ordinal);
        const chunk=chunks[ordinal];
        const span=chunk?{start:Math.max(0,chunk.start-prefix),end:chunk.end-prefix}:expandMatch(content,match);
        candidates.push({row,span,match,ranks,evidence:[{...match,source}]});
      }
      continue;
    }
    if(source==='literal' && row.matchPosition && !matches.length)continue;
    const span=content?searchSnippetRange(query,content,1200):undefined;
    candidates.push({row,span,ranks,evidence:[]});
  }
  return candidates;
}

function overlaps(a:SearchSpan,b:SearchSpan){
  return Math.min(a.end,b.end)-Math.max(a.start,b.start);
}

function sameEvidence(a:EvidenceCandidate,b:EvidenceCandidate){
  if(!a.span || !b.span)return a.row.chunkIndex===b.row.chunkIndex && a.row.sourceText===b.row.sourceText;
  const common=overlaps(a.span,b.span);
  if(common<=0)return false;
  if(a.match && b.match) return overlaps(a.match,b.match)>0;
  if(a.match || b.match){
    const anchor=a.match??b.match!;
    return overlaps(anchor,a.span)>0 && overlaps(anchor,b.span)>0;
  }
  return common>=.5*Math.min(a.span.end-a.span.start,b.span.end-b.span.start);
}

function mergeCandidate(prior:EvidenceCandidate,next:EvidenceCandidate){
  for(const source of Object.keys(next.ranks) as SearchChannel[]){
    prior.ranks[source]=Math.min(prior.ranks[source]??Infinity,next.ranks[source]!);
  }
  for(const evidence of next.evidence){
    if(prior.evidence.length>=MAX_EVIDENCE)break;
    if(!prior.evidence.some(item=>item.start===evidence.start && item.end===evidence.end && item.source===evidence.source))prior.evidence.push(evidence);
  }
  // Prefer the actual substring for a lexical/semantic match to the same evidence.
  if(next.match && !prior.match){
    prior.match=next.match;
    prior.span=next.span;
    prior.window=next.window;
  }
  if(next.row.semanticScore!==undefined && (prior.row.semanticScore??-1)<next.row.semanticScore){
    prior.row={...prior.row,semanticScore:next.row.semanticScore,chunkIndex:next.row.chunkIndex};
  }
  if(next.row.lexicalScore!==undefined && (prior.row.lexicalScore??Infinity)>next.row.lexicalScore){
    prior.row={...prior.row,lexicalScore:next.row.lexicalScore};
  }
}

function diversifyPassages(ranked:EvidenceCandidate[],score:(candidate:EvidenceCandidate)=>number,limit:number){
  const remaining=[...ranked];
  const selected:EvidenceCandidate[]=[];
  const counts=new Map<string,number>();
  while(remaining.length && selected.length<limit){
    const first=remaining[0]!;
    const repeats=counts.get(first.row.id)??0;
    const alternate=repeats?remaining.findIndex(candidate=>
      candidate.locationDegraded===first.locationDegraded &&
      score(first)-score(candidate)<=.012 && (counts.get(candidate.row.id)??0)<repeats
    ):-1;
    const [candidate]=remaining.splice(Math.max(0,alternate),1);
    selected.push(candidate!);
    counts.set(candidate!.row.id,(counts.get(candidate!.row.id)??0)+1);
  }
  return [...selected,...remaining];
}

export async function renderPassages(
  query:string, rows:SearchCandidate[], documents:Map<string,PassageDocument>,
  granularity:SearchGranularity,limit:number,passagesPerDocument:number,hybrid:boolean,includeFolderName=false,rerank?:PassageReranker,
  snippets?:Map<string,Map<string,ReturnType<typeof describePassage>>>,cache?:PassageEvidenceCache,
){
  const ranks=channelRanks(rows);
  const byDocument=new Map<string,EvidenceCandidate[]>();
  const pending=cache?rows.filter(row=>{
    const doc=documents.get(row.id);
    return doc&&!cache.has(doc);
  }):rows;
  for(const candidate of gather(query,pending,documents,ranks)){
    const siblings=byDocument.get(candidate.row.id)??[];
    const existing=siblings.find(sibling=>sameEvidence(sibling,candidate));
    if(existing)mergeCandidate(existing,candidate);
    else siblings.push(candidate);
    byDocument.set(candidate.row.id,siblings);
  }
  if(cache){
    for(const [id,document] of documents){
      const siblings=cache.get(document)??byDocument.get(id)??[];
      cache.set(document,siblings);
      byDocument.set(id,siblings);
    }
  }
  const promotesCurrent=/(?:当前|现在|目前|最新|\b(?:current|latest|now)\b)/iu.test(query);
  const computeScore=(candidate:EvidenceCandidate)=>{
    if(!hybrid)return candidate.row.score;
    const {literal,bm25,semantic}=candidate.ranks;
    const lexical=Math.min(literal??Infinity,bm25??Infinity);
    const lexicalRank=Number.isFinite(lexical)?lexical:undefined;
    const combined=reciprocalRankFusion(lexicalRank,semantic);
    const weakAgreement=lexicalRank!==undefined && lexicalRank>8 && semantic!==undefined && (candidate.row.semanticScore??0)<.73;
    const ranked=weakAgreement?Math.max(reciprocalRankFusion(lexicalRank),reciprocalRankFusion(undefined,semantic))+.025:combined;
    return promotesCurrent && candidate.row.status==='superseded'?ranked*.87:ranked;
  };
  const ranked=[...byDocument.values()].flat();
  const scores=new Map(ranked.map(candidate=>[candidate,computeScore(candidate)]));
  const score=(candidate:EvidenceCandidate)=>scores.get(candidate)!;
  ranked.sort((a,b)=>
    Number(Boolean(a.locationDegraded))-Number(Boolean(b.locationDegraded))||score(b)-score(a)||
    (b.row.semanticScore??0)-(a.row.semanticScore??0)||
    (a.span?.start??0)-(b.span?.start??0)||a.row.id.localeCompare(b.row.id));
  let rerankState:'applied'|'unavailable'|undefined;
  const rerankScores=new Map<EvidenceCandidate,number>();
  const firstStageRanks=new Map<EvidenceCandidate,number>();
  if(rerank){
    const considered:Array<{candidate:EvidenceCandidate;index:number;text:string}>=[];
    let chars=0;
    for(const [index,candidate] of ranked.entries()){
      if(considered.length===RERANK_CANDIDATES||chars>=RERANK_TOTAL_CHARS)break;
      if(index>=RERANK_CANDIDATES||!candidate.span)continue;
      const {span,row,window}=candidate;
      const document=documents.get(row.id)!;
      const source=window?.content??document.content;
      const offset=window?.start??0;
      const heading=headingPath(source,lineAt(source,span.start-offset)).at(-1);
      const text=(row.name+'\n'+(heading?heading+'\n':'')+source.slice(span.start-offset,span.end-offset))
        .slice(0,Math.min(RERANK_CONTEXT_CHARS,RERANK_TOTAL_CHARS-chars)).replace(/[\uD800-\uDBFF]$/,'');
      if(!text.trim())continue;
      chars+=text.length;
      considered.push({candidate,index,text});
    }
    if(considered.length>1){
      try{
        const scores=await rerank(query,considered.map(item=>item.text));
        const model=considered.map((item,index)=>({...item,score:scores[index]!}))
          .sort((a,b)=>b.score-a.score||a.index-b.index);
        const modelRanks=new Map(model.map((item,index)=>[item.candidate,index]));
        for(const item of model){
          rerankScores.set(item.candidate,item.score);
          firstStageRanks.set(item.candidate,item.index+1);
        }
        const merged=[...considered].sort((a,b)=>
          (.55*a.index+.45*modelRanks.get(a.candidate)!)-(.55*b.index+.45*modelRanks.get(b.candidate)!)||a.index-b.index);
        considered.forEach(({index},rank)=>{ranked[index]=merged[rank]!.candidate;});
        rerankState='applied';
      }catch{
        rerankState='unavailable';
      }
    }
  }
  let chars=0,passageCount=0,truncated=false;
  const hits:SearchHit[]=[];
  const groups=new Map<string,SearchHit[]>();
  const ordered=granularity==='passage'&&rerankState!=='applied'?diversifyPassages(ranked,score,limit):ranked;
  for(const candidate of ordered){
    const {row,span,ranks,evidence,window}=candidate;
    let group=groups.get(row.id);
    if(granularity==='passage' && hits.length>=limit)break;
    if(granularity!=='passage' && !group && groups.size>=limit)continue;
    if(group && granularity!=='passage' && group.length>=(granularity==='document'?1:passagesPerDocument))continue;
    const document=documents.get(row.id)!;
    const sources=Object.keys(ranks) as SearchChannel[];
    const {sourceText,sourceSpan,folderName,matchPosition,...rest}=row;
    const source=window?.content??document.content;
    const offset=window?.start??0;
    const location=span;
    const local=location?{start:location.start-offset,end:location.end-offset}:undefined;
    let layouts=snippets?.get(source);
    let description:ReturnType<typeof describePassage>|undefined;
    if(local){
      if(!layouts && snippets){layouts=new Map();snippets.set(source,layouts);}
      const key=local.start+':'+local.end;
      description=layouts?.get(key)??describePassage(query,source,local);
      layouts?.set(key,description);
    }
    const shown=description?{...description.shown,snippetContext:{...description.shown.snippetContext}}:
      searchExcerpt(query,sourceText.slice(0,MAX_SNIPPET_CHARS));
    if(window && 'snippetContext' in shown){
      shown.snippetContext.start+=offset;
      shown.snippetContext.end+=offset;
      // A suffix alone cannot establish Markdown fence state.
      if(offset)shown.snippetFormat='text';
    }
    const lineStart=description?description.lineStart+(window?.lines??0):undefined;
    const lineEnd=description?description.lineEnd+(window?.lines??0):undefined;
    if(chars+shown.snippet.length>MAX_TOTAL_CHARS){truncated=true;continue;}
    chars+=shown.snippet.length;
    const both=sources.includes('semantic')&&(sources.includes('bm25')||sources.includes('literal'));
    const hit:SearchHit={...rest,...shown,lineStart,lineEnd,status:document.status,
      score:score(candidate),source:both?'hybrid':row.source,
      path:document.path,headingPath:description?.headings??[],
      matchSources:sources,channelRanks:ranks,evidence,
      ...(location?{sourceStart:location.start,sourceEnd:location.end,
        passageId:`${row.id}:${row.revision}:1:${location.start}-${location.end}`}:{}),
      ...(candidate.locationDegraded?{locationDegraded:true}:{}),
      ...(rerankScores.has(candidate)?{rerankScore:rerankScores.get(candidate),firstStageRank:firstStageRanks.get(candidate)}:{}),
      ...(includeFolderName?{folderName:document.folderName??null}:{}),
    };
    if(!group){group=[];groups.set(row.id,group);}
    group.push(hit);
    passageCount++;
    if(granularity!=='grouped')hits.push(hit);
  }
  if(granularity==='grouped')for(const passages of groups.values())hits.push({...passages[0]!,passages});
  return {results:hits,passageCount,documentCount:groups.size,rerankState,truncated};
}

function describePassage(query:string,source:string,span:SearchSpan){
  const lineStart=lineAt(source,span.start);
  return {shown:display(source,span,query),lineStart,lineEnd:lineAt(source,Math.max(span.start,span.end-1)),
    headings:headingPath(source,lineStart)};
}
