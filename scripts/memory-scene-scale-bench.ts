/* Local SQLite scale test of the actual V2 scene lookup and recall paths.
 * Synthetic data only; does not measure Cloudflare CPU, rows billed or ANN quality.
 * Usage: node --import tsx scripts/memory-scene-scale-bench.ts */
import assert from 'node:assert/strict';
import {memoryFixture} from '../test/memory-fixture.js';
import {namedSceneCandidates,sceneLookupTerms} from '../src/memory/scenes.js';
import {contextSearch} from '../src/memory/recall.js';

const f=memoryFixture(),env=f.env as any,ts='2026-01-01T00:00:00.000Z';
const insert=f.sql.prepare("INSERT INTO memory_scenes(scope_id,id,kind,name,status,aliases_json,created_at,updated_at) VALUES(?,?,'persistent',?,?,?,?,?)");
const sceneId=(i:number)=>'00000000-0000-4000-8000-'+i.toString(16).padStart(12,'0');
const add=(scope:string,i:number,name:string,status:string,aliases:string[])=>insert.run(scope,sceneId(i),name,status,JSON.stringify(aliases),ts,ts);
let trips=0,statements=0,embeddings=0;
const db=env.DB;
env.DB={prepare(query:string){const s=db.prepare(query);
 for(const key of ['all','first','run']){const orig=s[key].bind(s);s[key]=async()=>{if(!s.inBatch){trips++;statements++;}return orig();};}
 return s;
},async batch(ss:any[]){trips++;statements+=ss.length;for(const s of ss)s.inBatch=true;return db.batch(ss);}};
env.AI={run:async()=>{embeddings++;return {data:[{embedding:Array(512).fill(0.1)}]};}};
env.MEMORY_VECTORIZE={query:async()=>({matches:[]})};
const plan=()=>f.sql.prepare("EXPLAIN QUERY PLAN SELECT t.scene_id FROM json_each(?) j CROSS JOIN memory_scene_terms t ON t.scope_id=? AND t.term=j.value GROUP BY t.scene_id LIMIT 32").all(JSON.stringify(sceneLookupTerms('AtlasTarget')), 'owner').map(r=>String(r.detail));
async function sample(n:number,query:string,expected:'unique'|'ambiguous'|'none'){
 const samples:number[]=[];
 trips=statements=embeddings=0;
 for(let i=0;i<35;i++){
  const start=performance.now();
  const r=await contextSearch(env,f.owner,{query},{knowledge:false});
  if(i>=5)samples.push(performance.now()-start);
  if(expected==='unique'){assert.equal(r.scenes.length,1);assert.equal(r.scenes[0]!.id,sceneId(0));assert.equal(r.sceneChoices.length,0);}
  else if(expected==='ambiguous'){assert.equal(r.scenes.length,0);assert.ok(r.sceneChoices.length>=2&&r.sceneChoices.length<=3);}
  else {assert.equal(r.scenes.length,0);assert.equal(r.sceneChoices.length,0);}
 }
 samples.sort((a,b)=>a-b);
 assert.equal(embeddings,35);assert.equal(trips,70);assert.equal(statements,315);
 return {scenes:n,queryType:expected,queries:35,embeddingsPerQuery:embeddings/35,d1TripsPerQuery:trips/35,statementsPerQuery:statements/35,localP50Ms:+samples[Math.floor(samples.length*0.5)]!.toFixed(2),localP95Ms:+samples[Math.floor(samples.length*0.95)]!.toFixed(2)};
}
try{
 add('owner',0,'Atlas target project','active',['AtlasTarget']);
 add('other',0,'Other private target','active',['AtlasTarget','NoOwnerHit']);
 add('owner',1,'Archived fixture','archived',['NoOwnerHit']);
 const results=[];
 let next=2;
 for(const n of [100,1000,10000]){
  f.sql.exec('BEGIN');
  try{for(;next<n;next++)add('owner',next,'Synthetic project '+next,'active',['Alias'+next,...(next%10===0?['SharedFixture']:[])]);f.sql.exec('COMMIT');}
  catch(e){f.sql.exec('ROLLBACK');throw e;}
  assert.match(plan().join(' '),/SEARCH t USING.*scope_id=.*term=/);
  assert.equal((await namedSceneCandidates(env,'owner','AtlasTarget'))[0]?.id,sceneId(0));
  assert.equal((await namedSceneCandidates(env,'owner','NoOwnerHit')).length,0);
  results.push(await sample(n,'AtlasTarget','unique'),await sample(n,'SharedFixture','ambiguous'),await sample(n,'NoOwnerHit','none'));
 }
 console.log(JSON.stringify({results,plan:plan(),note:'Local SQLite with fake embeddings and empty ANN; high-fanout GROUP BY may still visit all matching aliases, not a bounded D1 row-read guarantee.'},null,2));
}finally{f.sql.close();}
