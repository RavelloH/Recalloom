/* Actual Workers AI embedding component evaluation; no RC1 login or database/vector writes.
 * Synthetic corpus only. Use the same account's existing Workers AI permission.
 * node --import tsx scripts/memory-embedding-live-eval.ts
 */
import assert from 'node:assert/strict';
import {embed,EMBEDDING_MODEL,EMBEDDING_DIMENSIONS} from '../src/indexing.js';
import {memoryProjection,memoryQueryProjection} from '../src/memory/indexing.js';
import {RECALL_GATES} from '../src/memory/recall.js';
import type {Env} from '../src/types.js';
const docs=[
 ['cache','缓存容量','测试项目将热数据保存在 16 GiB 内存缓存中，超过上限后淘汰最久未访问的条目。'],
 ['cold','冷数据归档','三十天以前的日志会被压缩为 Parquet 文件，保存到对象存储。'],
 ['auth','客户端授权','旧授权刷新时保留原先的权限；扩大管理权限必须重新征得用户同意。'],
 ['backup','备份恢复','备份导入必须预览冲突，不能恢复已经永久删除的记录。'],
 ['deploy','部署边界','只允许在隔离测试环境发布，正式环境部署需要额外明确批准。'],
 ['network','网络连接','客户端使用 WireGuard 隧道连接服务器，连接失败时检查 DNS 及路由。'],
 ['study','学习安排','英语考试复习重点为听力、阅读和翻译练习。'],
 ['garden','植物养护','室内绿植需要散射光，土壤干燥后再浇水。'],
 ['cache-disk','磁盘空间','测试服务器有 80 GiB 固态磁盘，用于存储构建产物与日志。'],
 ['archive-mail','邮件归档','已处理的邮件移动到归档文件夹，方便日后按发件人查询。'],
 ['login','登录会话','网页登录状态保留九十天；退出登录将撤销当前会话。'],
 ['migration','数据库升级','结构升级时保留原有记录、历史版本与外键，重复执行迁移不应修改数据。']
] as const;
const queries=[
 ['cache-zh','热层最多可以容纳多少数据？','cache'],
 ['cache-en','How much RAM can the hot cache hold?','cache'],
 ['cold-zh','较早的访问日志应该存放在哪里？','cold'],
 ['cold-en','Where do old analytics logs go?','cold'],
 ['auth','客户端更新令牌是否可以自动获得更多权限？','auth'],
 ['backup','已经彻底遗忘的数据能否从旧副本重新出现？','backup'],
 ['deploy','可以直接把变更发布到正式站点吗？','deploy'],
 ['network','远程隧道无法连通时应该排查什么？','network'],
 ['study','What should I practice before the English exam?','study'],
 ['garden','盆栽应该多久补充水分？','garden'],
 ['disk','构建产物所在的硬盘有多大？','cache-disk'],
 ['migration','重复运行数据库结构更新会丢失以前的版本吗？','migration'],
 ['negative-1','What is the distance from Earth to the Moon?',null],
 ['negative-2','怎么烤出松软的法式面包？',null],
 ['negative-3','What is the price of a violin?',null],
 ['negative-4','东京明天的天气怎么样？',null]
] as const;
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
assert.match(account??'',/^[a-f0-9]{32}$/i);
assert.ok(token,'Workers AI API access must already be configured');
let calls=0;
const env={AI:{run:async(model:string,body:unknown)=>{
 const response=await fetch('https://api.cloudflare.com/client/v4/accounts/'+account+'/ai/run/'+model,{
  method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
  body:JSON.stringify(body),signal:AbortSignal.timeout(45000)});
 calls++;
 const json=await response.json() as any;
 if(!response.ok||!json.success)throw new Error('Workers AI HTTP '+response.status+' code '+(json.errors?.[0]?.code??'unknown'));
 return json.result;
}}} as unknown as Env;
async function batches(texts:string[]){
 const vectors:number[][]=[];
 for(let i=0;i<texts.length;i+=8)vectors.push(...await embed(env,texts.slice(i,i+8)));
 return vectors;
}
const dot=(a:number[],b:number[])=>a.reduce((s,x,i)=>s+x*b[i]!,0)/(Math.hypot(...a)*Math.hypot(...b));
const docVectors=await batches(docs.flatMap(([,title,content])=>memoryProjection({subject_id:null,title,content})));
const queryVectors=await batches(queries.map(([,q])=>memoryQueryProjection(q)));
const rows=queries.map(([id,_,expected],i)=>{
 const ranked=docs.map(([id],j)=>({id,score:dot(queryVectors[i]!,docVectors[j]!)})).sort((a,b)=>b.score-a.score);
 const top=ranked[0]!;
 const admitted=ranked.filter(r=>r.score>=RECALL_GATES.memoryFloor&&r.score>=top.score-RECALL_GATES.memorySpread);
 const expectedScore=expected===null?null:ranked.find(r=>r.id===expected)!.score;
 return {id,expected,top:top.id,topScore:+top.score.toFixed(4),expectedScore:expectedScore===null?null:+expectedScore.toFixed(4),admitted:admitted.map(r=>({id:r.id,score:+r.score.toFixed(4)})),passed:expected===null?admitted.length===0:admitted.some(r=>r.id===expected)};
});
const admittedCount=rows.reduce((n,r)=>n+r.admitted.length,0);
const relevantCount=rows.filter(r=>r.expected!==null&&r.passed).length;
const precision=admittedCount?relevantCount/admittedCount:0;
console.log(JSON.stringify({admittedCount,relevantCount,precision,model:EMBEDDING_MODEL,dimensions:EMBEDDING_DIMENSIONS,calls,documents:docs.length,queries:queries.length,gates:RECALL_GATES,top1:rows.filter(r=>r.expected!==null&&r.expected===r.top).length,positivePass:rows.filter(r=>r.expected!==null&&r.passed).length,negativePass:rows.filter(r=>r.expected===null&&r.passed).length,rows,note:'Component evaluation only; actual Workers AI vectors and local cosine ranking. No literal matching, ANN, D1, RC1 application authentication or Curator generation tested.'},null,2));
