/* Recall resource comparison on a real SQLite schema (all migrations) with the D1 API
 * subset used by recall. Counts what drives cost on Cloudflare: query embeddings, D1
 * round trips (batches + single statements), D1 statements, and the injected text size.
 * Usage: tsx scripts/memory-recall-bench.ts [repoRoot]   (default: this checkout)
 * Latency here is local SQLite and indicative only; it is not a production p50/p95. */
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const root=resolve(process.argv[2]??'.');
const load=(p:string)=>import(pathToFileURL(resolve(root,p)).href);
const {memoryFixture}=await load('test/memory-fixture.ts');
const {commitMemoryMutation}=await load('src/memory/store.ts');
const {processMemoryIndexJobs}=await load('src/memory/indexing.ts');
const {contextSearch,estimateTokens}=await load('src/memory/recall.ts');

function embedding(text:string){
 const v=new Array(512).fill(0),body=text.replace(/^(title: .*? \| text: |task: search result \| query: )/,'');
 for(let i=0;i<body.length-1;i++){let h=0;for(const c of body.slice(i,i+2))h=(h*31+c.codePointAt(0)!)>>>0;v[h%512]+=1;}
 const n=Math.hypot(...v)||1;return v.map(x=>x/n);
}
function vectorize(){
 const store=new Map<string,{values:number[];metadata:Record<string,unknown>}>();
 return {store,index:{
  async upsert(vs:{id:string;values:number[];metadata?:Record<string,unknown>}[]){for(const v of vs)store.set(v.id,{values:v.values,metadata:v.metadata??{}});return {mutationId:'m'};},
  async getByIds(ids:string[]){return ids.flatMap(id=>store.has(id)?[{id,...store.get(id)!}]:[]);},
  async deleteByIds(ids:string[]){for(const id of ids)store.delete(id);return {mutationId:'d'};},
  async query(vector:number[],o:{topK:number;filter?:Record<string,unknown>}){
   const matches=[...store].filter(([,v])=>!o.filter||Object.entries(o.filter).every(([k,x])=>v.metadata[k]===x))
    .map(([id,v])=>({id,score:v.values.reduce((s,x,i)=>s+x*vector[i]!,0),metadata:v.metadata})).sort((a,b)=>b.score-a.score).slice(0,o.topK);
   return {matches,count:matches.length};
  }}};
}

async function setup(knowledgeDocs:number){
 const f=memoryFixture(),env=f.env as any,counts={embeddings:0,roundTrips:0,statements:0};
 const memory=vectorize(),knowledge=vectorize();
 env.AI={run:async(_m:string,{input}:{input:string[]})=>{counts.embeddings+=input.length;return {data:input.map(t=>({embedding:embedding(t)}))};}};
 env.MEMORY_VECTORIZE=memory.index;env.VECTORIZE=knowledge.index;
 const create=(id:string,title:string,content:string)=>f.source('s-'+id,content).then(()=>commitMemoryMutation(env,f.owner,{mutationId:'m-'+id,
  operations:[{op:'create',type:'fact',title,content,cardinality:'none',sourceIds:['s-'+id]}]}));
 await create('a','Atlas 内存','Atlas 主机内存为 16GB');
 await create('b','Atlas 系统','Atlas 主机运行 Debian 13');
 while((await processMemoryIndexJobs(env)).processed);
 f.sql.prepare("INSERT INTO folders(id,parent_id,name,description,created_at,updated_at) VALUES('aaaaaaaa-0000-4000-8000-000000000001',NULL,'Projects','','t','t')").run();
 f.sql.prepare("INSERT INTO folders(id,parent_id,name,description,created_at,updated_at) VALUES('aaaaaaaa-0000-4000-8000-000000000002','aaaaaaaa-0000-4000-8000-000000000001','Atlas-Operations','','t','t')").run();
 for(let n=1;n<=knowledgeDocs;n++){
  const id=`${n}`.repeat(8)+'-1111-4111-8111-111111111111';
  f.sql.prepare("INSERT INTO records(id,folder_id,name,kind,status,description,created_at,updated_at,metadata_revision) VALUES(?,'aaaaaaaa-0000-4000-8000-000000000002',?,'document','active','','t','t',1)").run(id,`Atlas 主机内存升级与容量规划记录-${n}.md`);
  f.sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,'x',1,'h')").run(id);
  await knowledge.index.upsert([{id:'k'+n,values:embedding('Atlas 主机内存多少'),metadata:{record_id:id,revision:1}}]);
 }
 // Count only recall traffic from here on, excluding setup embeddings.
 counts.embeddings=0;
 const prepare=env.DB.prepare,batch=env.DB.batch;
 env.DB={prepare(query:string){const s=prepare(query);
   for(const m of ['all','first','run'] as const){const orig=s[m].bind(s);s[m]=async()=>{if(!s.inBatch){counts.roundTrips++;counts.statements++;}return orig();};}
   return s;},
  async batch(statements:any[]){counts.roundTrips++;counts.statements+=statements.length;for(const s of statements)s.inBatch=true;return batch(statements);}};
 return {f,env,counts};
}
const OPEN={memoryFloor:0,memorySpread:1,constraintFloor:0};
const knowledgeSection=(rendered:string)=>{const at=rendered.search(/\n## (Knowledge pointers|Potentially relevant knowledge)/);return at<0?'':rendered.slice(at+1).replace(/\n<\/recalloom-memory>$/,'');};

async function scenario(name:string,docs:number,query:string,turns=1,knowledge=true){
 const {env,counts,f}=await setup(docs);
 let tokens=0,knowledgeTokens=0,pointerLines=0;const ms:number[]=[];const seenMemory:string[]=[],seenKnowledge:string[]=[];
 for(let t=0;t<turns;t++){
  const started=performance.now();
  const r=await contextSearch(env,f.owner,{query,exclude:seenMemory,...(seenKnowledge.length?{knowledgeExclude:seenKnowledge}:{})},{knowledge,gates:OPEN});
  ms.push(performance.now()-started);
  // A V1.1 host records what reached the context; V1 has no knowledge ledger.
  seenMemory.push(...r.items.map((i:any)=>`${i.id}@${i.semanticRevision}`));
  seenKnowledge.push(...r.knowledge.filter((k:any)=>Number.isInteger(k.revision)).map((k:any)=>`${k.id}@${k.revision}`));
  tokens+=estimateTokens(r.rendered);const ks=knowledgeSection(r.rendered);knowledgeTokens+=estimateTokens(ks);
  pointerLines+=ks.split('\n').filter((l:string)=>l.startsWith('- ')).length;
 }
 f.sql.close();
 ms.sort((a,b)=>a-b);
 return {scenario:name,turns,embeddings:counts.embeddings,d1RoundTrips:counts.roundTrips,d1Statements:counts.statements,
  injectedTokens:tokens,knowledgeTokens,knowledgePointers:pointerLines,localMsMedian:Number(ms[Math.floor(ms.length/2)]!.toFixed(1))};
}

const rows=[
 await scenario('no knowledge hit',0,'今天天气怎么样'),
 await scenario('3 relevant docs',3,'Atlas 主机内存多少'),
 await scenario('5 relevant docs',5,'Atlas 主机内存多少'),
 await scenario('5 docs, 10 turns same topic',5,'Atlas 主机内存多少',10),
 await scenario('knowledge disabled',5,'Atlas 主机内存多少',1,false)
];
console.log(JSON.stringify({root,rows},null,1));
