type Interval={start:number;end:number};
export type LocatedHit={
  snippet:string;lineStart?:number;lineEnd?:number;sourceStart?:number;sourceEnd?:number;
  snippetContext?:Interval&{prefix?:string};
};

const normalized=(text:string)=>text.replace(/\r\n|\r/g,'\n');
const lineOf=(source:string,offset:number)=>1+(source.slice(0,offset).match(/\r\n|\r|\n/g)?.length??0);
const covers=(outer:Interval,inner:Interval)=>outer.start<=inner.start&&outer.end>=inner.end;

export function verifyLocation(source:string,hit:LocatedHit){
 const lines=[0,...Array.from(source.matchAll(/\r\n|\r|\n/g),match=>match.index!+match[0].length)];
 const {lineStart,lineEnd}=hit;
 if(!Number.isInteger(lineStart)||!Number.isInteger(lineEnd)||lineStart!<1||lineEnd!<lineStart!||lineEnd!>lines.length)return;
 const claimed={start:lines[lineStart!-1]!,end:lines[lineEnd!]??source.length};
 const valid=(range:Interval)=>Number.isInteger(range.start)&&Number.isInteger(range.end)&&
   range.start>=0&&range.end>range.start&&range.end<=source.length;
 const hasSpan=hit.sourceStart!==undefined||hit.sourceEnd!==undefined;
 const span=hasSpan?{start:hit.sourceStart!,end:hit.sourceEnd!}:undefined;
 if(span&&(!valid(span)||lineOf(source,span.start)!==lineStart||lineOf(source,span.end-1)!==lineEnd))return;
 const show=hit.snippetContext;
 const snippet=normalized(hit.snippet).trim();
 if(!snippet)return;
 if(show){
  if(!valid(show) || hit.snippet!==(show.prefix??'')+source.slice(show.start,show.end) ||
    (show.prefix&&!normalized(source.slice(0,show.start)).includes(show.prefix)))return;
 }else if(!normalized(source.slice(claimed.start,claimed.end)).includes(snippet))return;
 return (wanted:readonly [number,number])=>{
  const [low,high]=wanted;
  if(low<1||high>lines.length||high<low)return false;
  const start=lines[low-1]!,end=lines[high]??source.length;
  const raw=source.slice(start,end);
  if(!raw.trim())return false;
  const evidence={start:start+raw.length-raw.trimStart().length,end:start+raw.trimEnd().length};
  // A display window has independently verified absolute offsets. Legacy
  // snippets require both the pinned line range and the actual evidence text.
  return Boolean((span&&covers(span,evidence)) || (show&&covers(show,evidence)) ||
    (!show&&covers(claimed,evidence)&&snippet.includes(normalized(raw.trim()))));
 };
}
