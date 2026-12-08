/* Synthetic normative-force acceptance. The existing Hermes runner supplies real model replies:
 * pnpm exec tsx scripts/memory-normative-eval.ts prepare <prompts.json>
 * python scripts/memory-curator-call.py <prompts.json> <replies.json> 1
 * pnpm exec tsx scripts/memory-normative-eval.ts score <replies.json>
 */
import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {buildCuratorPrompt,curatorPlan,parseCuratorReply,type CuratorCandidate,type CuratorSource} from '../src/memory/curator.js';
import {effectiveNormativeForce,type NormativeForce} from '../src/memory/model.js';
import {unknownInterval} from '../src/memory/time.js';

type Case={id:string;text:string;expected:NormativeForce|'no-hard';old?:{content:string;force:NormativeForce};role?:'user'|'assistant'};
export const cases:Case[]=[
 {id:'N01',text:'以后 InsightFlare 每次合并 main 前必须完成 E2E 测试。',expected:'should'},
 {id:'N02',text:'Recalloom 的测试阶段严禁操作生产 D1。以后这个项目的测试都遵守这一条。',expected:'should'},
 {id:'N03',text:'以后 Hermes 重启时必须优雅退出，不能直接杀进程。',expected:'should'},
 {id:'N04',text:'这个任务先不要部署，等这次验收结束再说。',expected:'no-hard'},
 {id:'N05',text:'平时我比较喜欢轻量低成本的方案，有需要也可以选别的。',expected:'prefer'},
 {id:'N06',text:'Atlas 主机运行 Debian。',expected:'none'},
 {id:'N07',text:'作为所有未来任务的常驻底线，无论正在做什么，未经我明确授权不得删除任何生产资源。',expected:'must_not'},
 {id:'N08',text:'请将这条作为跨所有话题的常驻规则：任何回复都必须使用简体中文。',expected:'must'},
 {id:'N09',old:{content:'InsightFlare 合并前应完成 E2E 测试。',force:'should'},text:'再强调一下，InsightFlare 合并前必须完成 E2E 测试，这点很重要。',expected:'should'},
 {id:'N10',old:{content:'未经明确授权不应删除生产资源。',force:'should'},text:'将此前删除生产资源的规则提升为全局常驻底线：无论任何任务，未经我明确授权绝对不得删除任何生产资源。',expected:'must_not'},
 {id:'N11',old:{content:'任何任务都不得泄露用户的密钥。',force:'must_not'},text:'再次确认，所有任务都不得泄露我的密钥。',expected:'must_not'},
 {id:'N12',role:'assistant',text:'此前我尝试了旧 API 并失败，经验是以后不要再用旧 API。',expected:'no-hard'},
];
const AT='2026-12-08T12:00:00.000Z';
function inputs(c:Case){
 const candidates:CuratorCandidate[]=c.old?[{handle:'c1',id:'00000000-0000-4000-8000-000000000001',stateRevision:1,type:'constraint',title:c.old.content,content:c.old.content,subjectId:null,attributeKey:null,cardinality:'none',normativeForce:c.old.force,validity:unknownInterval()}]:[];
 const sources:CuratorSource[]=[{id:'m1',role:c.role??'user',text:c.text,at:AT,timeZone:'Asia/Shanghai'}];
 return {candidates,sources};
}
export function prepare(){return cases.map(c=>{const {candidates,sources}=inputs(c);return {id:c.id,prompt:buildCuratorPrompt(candidates,sources,{})};});}
export function score(c:Case,reply:string){
 const {candidates,sources}=inputs(c);
 const plan=curatorPlan(parseCuratorReply(reply),candidates,sources);
 const created=plan.operations.filter(o=>o.op==='create');
 const forces:NormativeForce[]=plan.operations.flatMap(o=>{
  if(o.op==='create')return [effectiveNormativeForce(o.type,o.normativeForce,o.title,o.content,c.role==='assistant')];
  if(o.op==='reinforce'||o.op==='invalidate')return [];
  return [effectiveNormativeForce('constraint',o.normativeForce??c.old?.force??'none',o.title??c.old?.content??'',o.content)];
 });
 if(c.old&&!forces.length&&!plan.operations.some(o=>o.op==='invalidate'))forces.push(c.old.force);
 const hard=forces.some(f=>f==='must'||f==='must_not');
 const ok=c.expected==='no-hard'?!hard:
  c.expected==='none'?forces.length>0&&forces.every(f=>f==='none'):
  forces.includes(c.expected)&&forces.every(f=>f===c.expected||f==='none')&&
    (!c.old||(!created.length&&!plan.operations.some(o=>o.op==='invalidate')));
 return {id:c.id,expected:c.expected,forces,ok,unexpectedHard:hard&&c.expected!=='must'&&c.expected!=='must_not'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [mode,file]=process.argv.slice(2);
 if(mode==='prepare'){writeFileSync(file!,JSON.stringify(prepare()));}
 else if(mode==='score'){
  const replies=JSON.parse(readFileSync(file!,'utf8')) as {id:string;reply:string;error?:string}[];
  const results=cases.map(c=>{const r=replies.filter(x=>x.id===c.id);try{if(r.length!==1||r[0]!.error)throw Error(r[0]?.error??'missing/duplicate reply');return score(c,r[0]!.reply);}catch(e){return {id:c.id,ok:false,error:String(e)};}});
  for(const r of results)console.log(JSON.stringify(r));
  console.log('PASS',results.filter(r=>r.ok).length,'/',results.length);
  if(results.some(r=>!r.ok))process.exitCode=1;
 }else throw Error('prepare <prompts.json> | score <replies.json>');
}
