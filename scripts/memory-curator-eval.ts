/* Curator evaluation on the synthetic fixture, using the server's real prompt builder and
 * plan converter. The model call happens inside the Hermes container through Hermes'
 * own auxiliary client, so no API key leaves the server.
 *   npx tsx scripts/memory-curator-eval.ts prepare <out.json>
 *   (run scripts/memory-curator-call.py inside the container on that file)
 *   npx tsx scripts/memory-curator-eval.ts score <prepared.json> <replies.json>
 * Scores operation labels (op:type for creates, op:target otherwise) per case. */
import {readFileSync,writeFileSync} from 'node:fs';
import {buildCuratorPrompt,parseCuratorReply,curatorPlan,type CuratorCandidate,type CuratorSource} from '../src/memory/curator.js';
import {unknownInterval} from '../src/memory/time.js';

type Case={id:string;scene:string;old:{id:string;type:string;content:string;stateRevision:number}[];messages:{id:string;role:string;text:string}[];gold:string[];note:string};
const [mode,a,b]=process.argv.slice(2);
const cases=(JSON.parse(readFileSync('test/fixtures/memory-eval/curator-cases.json','utf8')) as {cases:Case[]}).cases;
const AT='2026-12-05T02:00:00.000Z',TZ='Asia/Shanghai';
function inputs(c:Case){
 const candidates:CuratorCandidate[]=c.old.map(o=>({handle:o.id,id:'00000000-0000-4000-8000-00000000000'+o.id.charCodeAt(0)%10,stateRevision:o.stateRevision,type:o.type,
  title:o.content.slice(0,40),content:o.content,subjectId:null,attributeKey:null,cardinality:'none',normativeForce:'none',validity:unknownInterval()}));
 const sources:CuratorSource[]=c.messages.map(m=>({id:m.id,role:m.role as CuratorSource['role'],text:m.text,at:AT,timeZone:TZ}));
 return {candidates,sources};
}
/** Required labels must each be matched once (with "a|b" type alternatives), optional "?"
 * labels may be matched, and nothing else may appear. */
export function matchesGold(gold:string[],labels:string[]){
 const rest=[...labels];
 const take=(g:string)=>{const [op,arg]=g.split(':');const alts=(arg??'').split('|');
  const i=rest.findIndex(l=>{const [lo,la]=l.split(':');return lo===op&&alts.includes(la??'');});if(i<0)return false;rest.splice(i,1);return true;};
 for(const g of gold.filter(g=>g!=='noop'&&!g.startsWith('?')))if(!take(g))return false;
 for(const g of gold.filter(g=>g.startsWith('?')))take(g.slice(1));
 return rest.length===0;
}
if(mode==='prepare'){
 writeFileSync(a!,JSON.stringify(cases.map(c=>{const {candidates,sources}=inputs(c);return {id:c.id,prompt:buildCuratorPrompt(candidates,sources,{})};})));
 console.log('prepared',cases.length,'prompts ->',a);
}else if(mode==='score'){
 const replies=JSON.parse(readFileSync(b!,'utf8')) as {id:string;run:number;reply:string;error?:string;ms:number;usage?:Record<string,number>}[];
 const confusion=new Map<string,number>();let exact=0,total=0,tokensIn=0,tokensOut=0;const ms:number[]=[];
 for(const r of replies){
  const c=cases.find(x=>x.id===r.id)!;total++;ms.push(r.ms);tokensIn+=r.usage?.prompt_tokens??0;tokensOut+=r.usage?.completion_tokens??0;
  let labels:string[]=[],deferred:string[]=[];
  try{
   const {candidates,sources}=inputs(c),plan=curatorPlan(parseCuratorReply(r.reply),candidates,sources);
   const handle=new Map(candidates.map(x=>[x.id,x.handle]));
   labels=plan.operations.map(o=>o.op==='create'?'create:'+o.type:o.op+':'+handle.get(o.targetId));
   deferred=plan.deferred.map(d=>d.reason);
  }catch(e){labels=['ERROR:'+(e instanceof Error?e.message:e)];}
  const ok=matchesGold(c.gold,labels);if(ok)exact++;
  const key=`${c.gold.join('+')} -> ${labels.join('+')||'noop'}`;confusion.set(key,(confusion.get(key)??0)+1);
  console.log(`${ok?'OK  ':'DIFF'} ${c.id}#${r.run} gold=[${c.gold}] got=[${labels}]${deferred.length?' deferred='+JSON.stringify(deferred):''}  (${c.note})`);
 }
 ms.sort((x,y)=>x-y);
 console.log(`\nexact ${exact}/${total}; latency p50 ${ms[Math.floor(ms.length/2)]} ms; tokens in ${tokensIn} out ${tokensOut}`);
}else throw Error('usage: prepare <out> | score <prepared> <replies>');
