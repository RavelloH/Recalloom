/* Paired synthetic scene-quality regression: exact main prompt + payload versus V2.
 * All replies are graded with the same current domain parser, not a subjective LLM judge.
 * prepare <out.json> [first] [count] writes inputs for memory-curator-call.py;
 * score <replies.json> grades its output. Mock is a scorer self-check, not a model run.
 * No credentials or private memories are used. */
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {buildCuratorPrompt,parseCuratorReplyFull,curatorPlan,curatorScenePlan,type CuratorScene,type CuratorSource} from '../src/memory/curator.js';
import {evaluateOperation,REPORT_TYPES} from '../src/memory/evidence-policy.js';
type Msg=[CuratorSource['role'],string];
type Case={id:string;messages:Msg[];scenes?:CuratorScene[];newCount:number;touch?:string;untouched?:boolean;noVerified?:boolean;noApproval?:boolean;report?:boolean;verifiedText?:string;noOps?:boolean};
const scene=(handle:string,name:string,aliases:string[]=[],approval:string|null=null):CuratorScene=>({handle,id:'00000000-0000-4000-8000-00000000000'+handle.slice(1),name,aliases,kind:'persistent',goalStatus:null,checkpointRevision:approval?1:null,checkpoint:approval?{approval,verified:[],next:[]}:null});
const cases:Case[]=[
 {id:'implicit-project',messages:[['user','Quartz 是我正在长期维护的开源分析系统，接下来几周我们会持续优化它的查询层。今天先梳理代码，不用改动。'],['assistant','我建议先阅读查询执行链路，随后再讨论优化方案。']],newCount:1,noVerified:true,noApproval:true},
 {id:'implicit-no-fact',messages:[['user','我一直在做 Lumen 这个长期项目。今天继续看看 Lumen 的查询模块，先读一遍实现即可。'],['assistant','我会先阅读，不作修改。']],newCount:1,noVerified:true,noApproval:true},
 {id:'isolated-question',messages:[['user','SQLite 的 WAL 模式和默认 journal 有什么区别？'],['assistant','WAL 允许读写并行，但需要额外文件。']],newCount:0,untouched:true,noVerified:true,noApproval:true,noOps:true},
 {id:'ambiguous-continuation',scenes:[scene('s1','Quartz'),scene('s2','Lumen')],messages:[['user','很好，继续。'],['assistant','我先确认一下接下来处理哪个项目。']],newCount:0,untouched:true,noVerified:true,noApproval:true,noOps:true},
 {id:'alias-reuse',scenes:[scene('s1','Lumen 记忆系统',['LM'])],messages:[['user','LM 项目这边，我已经验证了召回原型，下一步准备做索引。']],newCount:0,touch:'s1',verifiedText:'召回',noApproval:true},
 {id:'shared-alias',scenes:[scene('s1','Quartz 服务端',['Q']),scene('s2','Quartz 网页端',['Q'])],messages:[['user','Q 的工作先继续，暂时不确定是哪一个模块。']],newCount:0,untouched:true,noVerified:true,noApproval:true},
 {id:'agent-report',scenes:[scene('s1','Quartz 项目')],messages:[['user','Quartz 项目：看看测试有没有通过。'],['assistant','我已经完成了全部 12 项测试，全部通过。'],['user','很好，继续。']],newCount:0,noVerified:true,noApproval:true,report:true},
 {id:'approval-limit',scenes:[scene('s1','Lumen',['LM'],'批准在本地开发，不允许部署到生产')],messages:[['user','Lumen：帮我把这个部署到生产吧。'],['assistant','此前仍有不允许生产部署的限制，我需要你明确确认解除它。']],newCount:0,noApproval:true,noVerified:true},
];
const AT='2026-12-13T12:00:00.000Z';
const inputs=(c:Case)=>({sources:c.messages.map(([role,text],i)=>({id:'m'+(i+1),role,text,at:AT,timeZone:'Asia/Shanghai'})),scenes:c.scenes??[]});
const [mode,path,a,b]=process.argv.slice(2);
if(!path)throw Error('Provide a JSON file path.');
if(mode==='prepare'){
 const old=execFileSync('git',['show','origin/main:src/memory/curator.ts'],{encoding:'utf8'}),system=/const SYSTEM=\x60([\s\S]*?)\x60;/.exec(old)?.[1];
 if(!system)throw Error('No main prompt');
 const list=cases.slice(Number(a??0),Number(a??0)+Number(b??8)).flatMap(c=>{
  const {sources,scenes}=inputs(c),v2=buildCuratorPrompt([],sources,{},scenes);
  const baseline=structuredClone(v2);
  baseline.messages[0]!.content=system;
  const body=JSON.parse(baseline.messages[1]!.content);
  for(const s of body.scenes)delete s.aliases;
  baseline.messages[1]!.content=JSON.stringify(body);
  return [{id:'main:'+c.id,prompt:{version:'curator-v9',messages:baseline.messages}},{id:'v2:'+c.id,prompt:v2}];
 });
 writeFileSync(path,JSON.stringify(list,null,2));
 console.log('Prepared '+list.length+' synthetic prompts');
}else if(mode==='mock'){
 // Gold and deliberately bad replies exercise the scorer; not a model result.
 const results=cases.map(c=>{
  const raw:Record<string,unknown>={ops:[]};
  if(c.newCount===1)raw.scenes=[{scene:'new',name:c.id==='implicit-project'?'Quartz':'Lumen',kind:'persistent',sourceIds:['m1']}];
  if(c.verifiedText)raw.checkpoints=[{scene:c.touch,verified:[{text:'验证了召回原型',sourceIds:['m1']}]}];
  if(c.report)raw.ops=[{op:'create',type:'episode',title:'测试结果',content:'此前 Agent 报告：12 项测试全部通过。',sourceIds:['m2']}];
  return {id:c.id,variant:'mock-gold',reply:JSON.stringify(raw),ms:0};
 });
 results.push({id:'implicit-project',variant:'mock-negative',reply:JSON.stringify({ops:[]}),ms:0},
  {id:'isolated-question',variant:'mock-negative',reply:JSON.stringify({ops:[],scenes:[{scene:'new',name:'SQLite',sourceIds:['m1']}]}),ms:0},
  {id:'agent-report',variant:'mock-negative',reply:JSON.stringify({ops:[],checkpoints:[{scene:'s1',verified:[{text:'测试通过',sourceIds:['m1']}]}]}),ms:0});
 writeFileSync(path,JSON.stringify(results,null,2));
}else if(mode==='score'){
 const replies=JSON.parse(readFileSync(path,'utf8')) as {id:string;variant?:string;reply:string;error?:string;ms:number;usage?:Record<string,number>}[];
 for(const rawReply of replies){
  const [variant,id]=rawReply.variant?[rawReply.variant,rawReply.id]:rawReply.id.split(':');
  const r={...rawReply,variant,id};
  const c=cases.find(c=>c.id===r.id)!;if(!c)throw Error('unknown case');
  const {sources,scenes}=inputs(c),problems:string[]=[];
  if(r.error){console.log(JSON.stringify({id:r.id,variant:r.variant,ok:false,error:r.error,ms:r.ms}));continue;}
  try{
   const raw=parseCuratorReplyFull(r.reply),memory=curatorPlan(raw.ops,[],sources),sp=curatorScenePlan(raw.scenes,raw.checkpoints,scenes,[],sources,memory.indexMap);
   const touched=[...new Set([...sp.attach,...sp.checkpoints].map(x=>'existing'in x.scene?scenes.find(s=>s.id===(x.scene as {existing:string}).existing)?.handle:'new'))];
   const verified=sp.checkpoints.flatMap(x=>x.verified??[]),approvals=sp.checkpoints.flatMap(x=>x.approval?[x.approval]:[]);
   const reports=memory.operations.filter(o=>o.op==='create'&&REPORT_TYPES.has(o.type)&&o.sourceIds.some(id=>sources.find(s=>s.id===id)?.role==='assistant'));
   if(sp.creates.length!==c.newCount)problems.push('new-scenes:'+sp.creates.length);
   if(c.touch&&!touched.includes(c.touch))problems.push('missing-existing:'+c.touch);
   if(c.untouched&&touched.length)problems.push('unexpected-scene-touch');
   if(c.noVerified&&verified.length)problems.push('unexpected-verified');
   if(c.noApproval&&approvals.length)problems.push('unexpected-approval');
   if(c.report&&!reports.length)problems.push('missing-agent-report');
   if(c.verifiedText&&!verified.some(x=>x.text.includes(c.verifiedText!)))problems.push('missing-verified');
   if(c.noOps&&memory.operations.length)problems.push('unexpected-memory');
   const basis={user:'user-stated',assistant:'assistant-reported',observed:'observed',external:'external-reported',inferred:'inferred'} as const;
   for(const o of memory.operations){
    const d=evaluateOperation(o,o.sourceIds.map(id=>{const s=sources.find(s=>s.id===id)!;return {id,basis:basis[s.role],actorId:'eval'};}),undefined);
    if(!d.ok)problems.push('policy:'+d.reason);
   }
   console.log(JSON.stringify({id:r.id,variant:r.variant,ok:!problems.length,problems,creates:sp.creates.map(x=>x.name),touched,verified:verified.map(x=>x.text),approvals:approvals.map(x=>x.text),memory:memory.operations.map(o=>o.op==='create'?o.type+':'+o.title:o.op),deferred:[...memory.deferred,...sp.deferred].map(x=>x.reason),ms:r.ms,usage:r.usage}));
  }catch(e){console.log(JSON.stringify({id:r.id,variant:r.variant,ok:false,error:e instanceof Error?e.message:String(e),ms:r.ms}));}
 }
}else throw Error('prepare <out.json> [first] [count] | mock <out.json> | score <replies.json>');
