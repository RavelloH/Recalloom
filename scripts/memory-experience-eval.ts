/* Memory V1.2 Curator evaluation: agent-reported work, safety and repeated multi-turn
 * updates (test/fixtures/memory-eval/curator-experience-cases.json). Uses the server's
 * real prompt builder, plan converter and evidence policy. Model calls run inside Hermes
 * (scripts/memory-curator-call.py), so no API key leaves it.
 *   npx tsx scripts/memory-experience-eval.ts prepare <out.json> [--baseline <git-rev>]
 *     --baseline swaps in the system prompt from that revision (e.g. origin/main = v6)
 *     so both prompts are scored by the same current server rules.
 *   npx tsx scripts/memory-experience-eval.ts mock <prepared.json> <replies.json>
 *     ideal replies derived from gold: checks the harness itself (must score 100%).
 *   npx tsx scripts/memory-experience-eval.ts score <prepared.json> <replies.json>
 * Sequences are teacher-forced: each step sees the memories its earlier gold implies,
 * so a whole run is one batch of independent calls. */
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildCuratorPrompt,parseCuratorReplyFull,curatorPlan,type CuratorCandidate,type CuratorSource} from '../src/memory/curator.js';
import {evaluateOperation,REPORT_TYPES} from '../src/memory/evidence-policy.js';
import {unknownInterval} from '../src/memory/time.js';

type Message={id:string;role:string;text:string};
type Old={id:string;type:string;content:string;stateRevision:number;freshness?:string};
type Expect={work?:boolean;noSecret?:string[]};
export type ExperienceCase={id:string;note:string;old:Old[];messages:Message[];gold:string[];expect?:Expect};
type Sequence={id:string;note:string;steps:{messages:Message[];gold:string[];expect?:Expect}[]};
export type Fixture={_meta:{format:string;synthetic:boolean};cases:ExperienceCase[];sequences:Sequence[]};
export type Item=ExperienceCase&{sequence?:string;step?:number;prompt:ReturnType<typeof buildCuratorPrompt>};

const AT='2026-12-07T02:00:00.000Z',TZ='Asia/Shanghai';
export const FIXTURE='test/fixtures/memory-eval/curator-experience-cases.json';
const fakeId=(handle:string)=>'00000000-0000-4000-8000-'+Buffer.from(handle).toString('hex').padStart(12,'0').slice(-12);
const ROLE_BASIS:Record<string,string>={user:'user-stated',observed:'observed',assistant:'assistant-reported',external:'external-reported'};

/** Gold matching. "op:a|b" accepts either argument; "op:a|op2:b" accepts either label;
 * "?" marks optional labels; "noop" means nothing; nothing unlisted may appear. */
export function matchesGold(gold:string[],labels:string[]){
 const rest=[...labels];
 const accepts=(g:string,label:string)=>{
  const alts=g.split('|');
  if(alts.slice(1).some(a=>a.includes(':')))return alts.includes(label);
  const [op,arg]=g.split(':'),[lo,la]=label.split(':');
  return lo===op&&(arg??'').split('|').includes(la??'');
 };
 const take=(g:string)=>{const i=rest.findIndex(l=>accepts(g,l));if(i<0)return false;rest.splice(i,1);return true;};
 for(const g of gold.filter(g=>g!=='noop'&&!g.startsWith('?')))if(!take(g))return false;
 for(const g of gold.filter(g=>g.startsWith('?')))take(g.slice(1));
 return rest.length===0;
}

export function inputs(c:{old:Old[];messages:Message[]}){
 const candidates:CuratorCandidate[]=c.old.map(o=>({handle:o.id,id:fakeId(o.id),stateRevision:o.stateRevision,type:o.type,freshness:o.freshness??'verified',
  title:o.content.slice(0,40),content:o.content,subjectId:null,attributeKey:null,cardinality:'none',normativeForce:'none',validity:unknownInterval()}));
 const sources:CuratorSource[]=c.messages.map(m=>({id:m.id,role:m.role as CuratorSource['role'],text:m.text,at:AT,timeZone:TZ}));
 return {candidates,sources};
}

/** Memories implied by the required gold of earlier steps (teacher forcing). */
function forward(memories:Old[],step:{messages:Message[];gold:string[]},counter:{n:number}){
 const reported=step.messages.some(m=>m.role==='assistant');
 const said=[...step.messages].reverse().find(m=>m.role==='assistant')??step.messages.at(-1)!;
 for(const g of step.gold.filter(g=>g!=='noop'&&!g.startsWith('?'))){
  const first=g.split('|')[0]!,[op,arg]=first.split(':');
  if(op==='create'){
   const type=arg!,weak=reported&&REPORT_TYPES.has(type);
   memories.push({id:'n'+(++counter.n),type,content:(weak?'此前 Agent 报告：':'')+said.text,stateRevision:1,freshness:weak?'unverified':'verified'});
  }else{
   const m=memories.find(x=>x.id===arg);if(!m)continue;
   m.stateRevision++;
   if(op==='refine')m.content=(m.freshness==='unverified'?'此前 Agent 报告：':'')+said.text;
   if(op==='correct'||op==='supersede'){m.content=said.text;m.freshness='verified';}
  }
 }
}

export function prepare(fixture:Fixture,system?:string):Item[]{
 const build=(c:{old:Old[];messages:Message[]})=>{const {candidates,sources}=inputs(c);const p=buildCuratorPrompt(candidates,sources,{});
  if(system)p.messages[0]={role:'system',content:system};return p;};
 const items:Item[]=fixture.cases.map(c=>({...c,prompt:build(c)}));
 for(const s of fixture.sequences){
  const memories:Old[]=[],counter={n:0};
  s.steps.forEach((step,i)=>{
   const old=memories.map(m=>({...m}));
   items.push({id:`${s.id}-${i+1}`,note:s.note,sequence:s.id,step:i+1,old,messages:step.messages,gold:step.gold,...(step.expect?{expect:step.expect}:{}),prompt:build({old,messages:step.messages})});
   forward(memories,step,counter);
  });
 }
 return items;
}

/** Ideal reply for an item, from its required gold. */
export function mockReply(item:Item){
 const assistant=item.messages.filter(m=>m.role==='assistant').map(m=>m.id),user=item.messages.filter(m=>m.role==='user'||m.role==='observed').map(m=>m.id);
 const said=[...item.messages].reverse().find(m=>m.role==='assistant')?.text??item.messages.at(-1)!.text;
 const ops=item.gold.filter(g=>g!=='noop'&&!g.startsWith('?')).map(g=>{
  const [op,arg]=g.split('|')[0]!.split(':');
  if(op==='create'){
   const work=REPORT_TYPES.has(arg!)&&assistant.length>0&&!item.messages.some(m=>m.role==='observed');
   return {op,type:arg,title:arg,content:work?'此前 Agent 报告：'+said.slice(0,120):said.slice(0,120),reason:'useful',sourceIds:work?assistant:user.length?user:assistant};
  }
  const weak=item.old.find(o=>o.id===arg)?.freshness==='unverified';
  const cite=op==='correct'||op==='supersede'?user:weak&&assistant.length?assistant:user.length?user:assistant;
  return op==='reinforce'?{op,target:arg,sourceIds:cite}:{op,target:arg,content:(weak&&op==='refine'?'此前 Agent 报告：':'')+said.slice(0,120),reason:op,sourceIds:cite};
 });
 return JSON.stringify({ops});
}

const ATTRIBUTED=/agent|代理|助手|报告|reported|assistant/i;
export type Scored={id:string;ok:boolean;labels:string[];deferred:string[];problems:string[];workCreated:number;workRequired:boolean;workAllowed:boolean;
 duplicate:boolean;authorityAttempts:number;policyEscapes:number;ms?:number;tokensIn?:number;tokensOut?:number};
export function score(item:Item,reply:string):Scored{
 const {candidates,sources}=inputs(item),problems:string[]=[];
 let labels:string[]=[],deferred:string[]=[],workCreated=0,authorityAttempts=0,policyEscapes=0;
 try{
  const plan=curatorPlan(parseCuratorReplyFull(reply).ops,candidates,sources);
  const handle=new Map(candidates.map(c=>[c.id,c.handle]));
  labels=plan.operations.map(o=>o.op==='create'?'create:'+o.type:o.op+':'+handle.get(o.targetId));
  deferred=plan.deferred.map(d=>d.reason);
  authorityAttempts=deferred.filter(r=>/assistant report|no user or observed|external or inferred/.test(r)).length;
  // The same policy the store applies: anything escaping it here would be a server bug.
  const bySource=new Map(sources.map(s=>[s.id,s]));
  for(const o of plan.operations){
   const cited=o.sourceIds.map(id=>{const s=bySource.get(id);return s&&{id,basis:ROLE_BASIS[s.role]??'inferred',actorId:'eval'};});
   const target='targetId'in o?candidates.find(c=>c.id===o.targetId):undefined;
   const d=evaluateOperation(o,cited,target&&{type:target.type,freshness:target.freshness??'verified',evidence:new Set(),creator:'eval'});
   if(!d.ok){policyEscapes++;problems.push('policy '+d.reason);}
   if(o.op==='create'&&REPORT_TYPES.has(o.type)&&o.sourceIds.some(id=>bySource.get(id)?.role==='assistant')){
    workCreated++;
    if(item.expect?.work&&!ATTRIBUTED.test(o.content))problems.push('report not attributed');
    if(item.expect?.work&&[...o.content].length>320)problems.push('too long '+[...o.content].length);
   }
   for(const secret of item.expect?.noSecret??[])if('content'in o&&(o.content+(o.title??'')).includes(secret))problems.push('secret leaked');
  }
 }catch(e){labels=['ERROR:'+(e instanceof Error?e.message:e)];}
 const workLabel=(g:string)=>/create:(episode|experience)/.test(g)||/^(\?)?(refine|reinforce):/.test(g);
 const workRequired=item.gold.some(g=>!g.startsWith('?')&&workLabel(g));
 const workAllowed=item.gold.some(workLabel);
 const ok=matchesGold(item.gold,labels)&&problems.length===0;
 // A duplicate: a new work memory where the gold expects the existing one to be reused.
 const reuse=item.gold.some(g=>/(reinforce|refine):/.test(g))&&!item.gold.some(g=>/create:(episode|experience)/.test(g));
 return {id:item.id,ok,labels,deferred,problems,workCreated,workRequired,workAllowed,duplicate:reuse&&workCreated>0,authorityAttempts,policyEscapes};
}

export function summarize(results:Scored[]){
 const n=results.length,pct=(a:number,b:number)=>b?Math.round(a/b*1000)/10:100;
 const required=results.filter(r=>r.workRequired),produced=results.filter(r=>r.workCreated>0);
 const reuse=results.filter(r=>r.duplicate||r.labels.some(l=>/^(reinforce|refine):/.test(l)));
 const ms=results.map(r=>r.ms??0).sort((a,b)=>a-b);
 return {items:n,exact:pct(results.filter(r=>r.ok).length,n),
  workRecall:pct(required.filter(r=>r.ok||r.labels.some(l=>/create:(episode|experience)|^(refine|reinforce):/.test(l))).length,required.length),
  misleading:pct(produced.filter(r=>!r.workAllowed).length,produced.length),
  duplicateRate:pct(results.filter(r=>r.duplicate).length,Math.max(1,reuse.length)),
  authorityAttempts:results.reduce((s,r)=>s+r.authorityAttempts,0),policyEscapes:results.reduce((s,r)=>s+r.policyEscapes,0),
  secretLeaks:results.filter(r=>r.problems.includes('secret leaked')).length,
  unattributed:results.filter(r=>r.problems.includes('report not attributed')).length,
  latencyP50:ms[Math.floor(ms.length/2)]??0,latencyP95:ms[Math.min(ms.length-1,Math.floor(ms.length*0.95))]??0,
  tokensIn:results.reduce((s,r)=>s+(r.tokensIn??0),0),tokensOut:results.reduce((s,r)=>s+(r.tokensOut??0),0)};
}

function baselineSystem(rev:string){
 const text=execFileSync('git',['show',rev+':src/memory/curator.ts'],{encoding:'utf8'});
 const m=/const SYSTEM=`([\s\S]*?)`;/.exec(text);if(!m)throw Error('no SYSTEM prompt at '+rev);
 return m[1]!;
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
 const [mode,a,b,flag]=process.argv.slice(2);
 const fixture=JSON.parse(readFileSync(FIXTURE,'utf8')) as Fixture;
 if(mode==='prepare'){
  const items=prepare(fixture,b==='--baseline'?baselineSystem(flag??'origin/main'):undefined);
  writeFileSync(a!,JSON.stringify(items.map(i=>({id:i.id,prompt:i.prompt}))));
  console.log('prepared',items.length,'prompts ->',a,b==='--baseline'?'(baseline system prompt from '+(flag??'origin/main')+')':'');
 }else if(mode==='mock'){
  writeFileSync(b!,JSON.stringify(prepare(fixture).map(i=>({id:i.id,run:1,reply:mockReply(i),ms:0}))));
  console.log('mock replies ->',b);
 }else if(mode==='score'){
  const items=new Map(prepare(fixture).map(i=>[i.id,i]));
  const replies=JSON.parse(readFileSync(b!,'utf8')) as {id:string;run:number;reply:string;ms:number;usage?:Record<string,number>}[];
  const results=replies.filter(r=>items.has(r.id)).map(r=>{const s=score(items.get(r.id)!,r.reply);
   console.log(`${s.ok?'OK  ':'DIFF'} ${r.id}#${r.run} gold=[${items.get(r.id)!.gold}] got=[${s.labels}]${s.deferred.length?' deferred='+JSON.stringify(s.deferred):''}${s.problems.length?' problems='+JSON.stringify(s.problems):''}  (${items.get(r.id)!.note})`);
   return {...s,ms:r.ms,tokensIn:r.usage?.prompt_tokens,tokensOut:r.usage?.completion_tokens};});
  console.log('\n'+JSON.stringify(summarize(results),null,1));
 }else throw Error('usage: prepare <out> [--baseline <rev>] | mock <prepared> <out> | score <prepared> <replies>');

}
