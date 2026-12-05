/* Local CPU estimate for Memory hot paths (Node V8; Workers run V8 too, but this is an
 * estimate, not a production measurement). D1 I/O wait is not Worker CPU time, so the
 * SQLite fixture is excluded: we time only the JavaScript a Worker would execute.
 * Usage: npx tsx scripts/memory-cpu-benchmark.ts */
import {memoryPlanSchema} from '../src/memory/model.js';
import {nextVersion,initialVersion,historicalVersion,sha256} from '../src/version.js';

const body=(n:number,seed:string)=>Array.from({length:Math.ceil(n/64)},(_,i)=>`${seed} line ${i} 记忆正文 lorem ipsum dolor sit amet `).join('\n').slice(0,n);
function cpu<T>(label:string,runs:number,fn:()=>T|Promise<T>){
 return (async()=>{
  for(let i=0;i<3;i++)await fn();
  const samples:number[]=[];
  // Wall time of single-threaded synchronous work (Windows cpuUsage ticks at ~15.6 ms).
  for(let i=0;i<runs;i++){const start=performance.now();await fn();samples.push(performance.now()-start);}
  samples.sort((a,b)=>a-b);
  const p=(q:number)=>samples[Math.min(samples.length-1,Math.floor(q*samples.length))]!.toFixed(2);
  console.log(label.padEnd(58),'p50',p(0.5),'ms  p95',p(0.95),'ms');
 })();
}
const plan=(ops:number,size:number)=>({mutationId:'bench',operations:Array.from({length:ops},(_,i)=>({op:'create',type:'fact',title:'Entry '+i,
 content:body(size,'e'+i),subjectId:'subject_'+i,attributeKey:'attr',cardinality:'single',sourceIds:['s'+i]}))});
const typical=plan(5,600),worst=plan(20,16000);
const old16=body(16000,'old'),new16=old16.slice(0,8000)+body(8000,'new');
let history=initialVersion(body(2000,'v1'));
for(let r=2;r<=30;r++)history=nextVersion(history,body(2000,'v'+r),r);

await cpu('parse plan: 5 ops x 600B (typical Curator batch)',200,()=>memoryPlanSchema.parse(typical));
await cpu('parse plan: 20 ops x 16KiB (upper bound)',50,()=>memoryPlanSchema.parse(worst));
await cpu('sha256 plan + 5 bodies (typical)',200,async()=>{await sha256(JSON.stringify(typical));for(const o of typical.operations)await sha256(o.content);});
await cpu('sha256 plan + 20 x 16KiB bodies (upper bound)',50,async()=>{await sha256(JSON.stringify(worst));for(const o of worst.operations)await sha256(o.content);});
for(const size of [300,1000,2000,4000,8000])
 await cpu(`text-version diff, ${size}B body, half rewritten`,100,()=>{const a=body(size,'a');return nextVersion(initialVersion(a),a.slice(0,size/2)+body(size/2,'b'),2);});
for(const size of [1000,4000])
 await cpu(`text-version diff, ${size}B body, one sentence edited`,100,()=>{const a=body(size,'a');return nextVersion(initialVersion(a),a.replace('line 3 ','line three '),2);});
await cpu('text-version diff, one 16KiB body change',100,()=>nextVersion(initialVersion(old16),new16,2));
await cpu('text-version diff x 20 (upper bound commit of changes)',20,()=>{for(let i=0;i<20;i++)nextVersion(initialVersion(old16),new16,2);});
await cpu('history read: reconstruct rev 1 of 30 (2KB body)',200,()=>historicalVersion(history,1));
console.log('\nWorkers Free allows 10 ms CPU per invocation; Paid defaults to 30 s. These are local estimates.');
