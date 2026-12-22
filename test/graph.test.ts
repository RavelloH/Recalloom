import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {joinEdges,relatedSemantic,graphView,recordRelations,type KnowledgeNode} from '../src/graph.js';
import type {Env} from '../src/types.js';
import {refreshNeighbors} from '../src/neighbors.js';
import {memoryFixture} from './memory-fixture.js';

const source:KnowledgeNode={
 id:'aaa',name:'A',kind:'document',status:'active',folderId:null,folderName:null,updatedAt:'',revision:2
};
const rows=[
 {chunk_id:'bbb:0',record_id:'bbb',revision:3,current_revision:3,status:'active',content:'B text is relevant to A'},
 {chunk_id:'ccc:0',record_id:'ccc',revision:2,current_revision:3,status:'active',content:'Stale C'},
 {chunk_id:'ddd:0',record_id:'ddd',revision:2,current_revision:2,status:'archived',content:'Archived D'},
 {chunk_id:'eee:0',record_id:'eee',revision:1,current_revision:1,status:'active',content:'Metadata ID disagrees'},
 {chunk_id:'fff:0',record_id:'fff',revision:1,current_revision:1,status:'active',content:'F is also related'}
];
function fake(matches:Array<{id:string;score:number;metadata:Record<string,string|number>}>,options:{
 index?:boolean;legacy?:boolean;fail?:boolean
}={}){
 let requests=0;
 const db={
  prepare:(sql:string)=>({
   bind:(...params:unknown[])=>({
    all:async()=>{
     if(sql.includes('SELECT chunk_id AS chunkId'))return {results:options.index===false?[]:[{chunkId:'aaa:0'},{chunkId:'aaa:1'}]};
     if(sql.includes('SELECT s.chunk_id,s.content,s.revision')){
      assert.ok(params.length<=100,'D1 allows at most 100 bound parameters');
      const requested=new Set((JSON.parse(params[0] as string)) as string[]);
      return {results:rows.filter(r=>requested.has(r.chunk_id))};
     }
     throw Error('Unexpected SQL '+sql.slice(0,100));
    }
   })
  })
 };
 const vector={
  ...(options.legacy?{}:{queryById:async()=>{
   requests++;
   if(options.fail)throw Error('index outage');
   return {matches};
  }}),
  getByIds:async(ids:string[])=>ids.map(()=>({values:[0.1,0.2]})),
  query:async()=>{
   requests++;
   if(options.fail)throw Error('index outage');
   return {matches};
  }
 };
 return {env:{DB:db,VECTORIZE:vector} as unknown as Env,count:()=>requests};
}
describe('knowledge graph semantic suggestions',()=>{
 it('preserves both link direction and relation type',()=>{
  const e=joinEdges([
   {sourceId:'x',targetId:'y',relation:'references'},
   {sourceId:'y',targetId:'x',relation:'supports'}
  ]);
  assert.equal(e.length,2);
  assert.equal(e[0]!.type,'explicit');
  assert.equal(e[0]!.sourceId,'x');
  assert.equal(e[1]!.sourceId,'y');
  assert.notEqual(e[0]!.id,e[1]!.id);
 });
 it('does not include archived documents or stale and inconsistent vector hits',async()=>{
  const matches=[
   {id:'bbb:0',score:0.92,metadata:{record_id:'bbb',revision:3}},
   {id:'ccc:0',score:0.99,metadata:{record_id:'ccc',revision:2}},
   {id:'ddd:0',score:0.99,metadata:{record_id:'ddd',revision:2}},
   {id:'eee:0',score:0.98,metadata:{record_id:'WRONG',revision:1}},
   {id:'fff:0',score:0.74,metadata:{record_id:'fff',revision:1}},
   {id:'aaa:0',score:1,metadata:{record_id:'aaa',revision:2}},
   {id:'no-D1-row',score:0.95,metadata:{record_id:'ghost',revision:1}},
   {id:'bbb:0',score:0.3,metadata:{record_id:'bbb',revision:3}}
  ];
  const {env,count}=fake(matches);
  const result=await relatedSemantic(env,source,20);
  assert.equal(result.status,'ready');
  assert.equal(count(),2,'one query for each representative source chunk');
  assert.deepEqual(result.edges.map(x=>x.targetId),['bbb','fff']);
  assert.equal(result.edges[0]!.score,0.92);
  assert.equal(result.edges[0]!.support,2);
  assert.equal(result.edges[0]!.snippet,'B text is relevant to A');
  assert.ok(result.edges.every(x=>x.type==='semantic'));
 });
 it('supports index bindings without queryById',async()=>{
  const {env,count}=fake([{id:'bbb:0',score:0.87,metadata:{record_id:'bbb',revision:3}}],{legacy:true});
  const result=await relatedSemantic(env,source,1);
  assert.equal(result.status,'ready');
  assert.equal(count(),2);
  assert.equal(result.edges[0]!.targetId,'bbb');
 });
 it('does not call Vectorize for archived records or unindexed sources',async()=>{
  const {env,count}=fake([],{index:false});
  assert.equal((await relatedSemantic(env,source)).status,'indexing');
  assert.equal((await relatedSemantic(env,{...source,status:'archived'})).status,'archived');
  assert.equal(count(),0);
 });
 it('degrades gracefully when Vectorize is unavailable',async()=>{
  const {env}=fake([],{fail:true});
  const result=await relatedSemantic(env,source);
  assert.equal(result.status,'unavailable');
  assert.deepEqual(result.edges,[]);
 });
});

describe('knowledge graph D1 binding limits',()=>{
 it('loads a 100-document global subgraph with only two JSON parameters',async()=>{
  const nodes=Array.from({length:100},(_,i)=>({
   id:'record-'+i,name:'Document '+i,kind:'document',status:'active',
   folderId:null,folderName:null,updatedAt:'2026-11-05T00:00:00.000Z',revision:1
  }));
  let linkParams:unknown[]=[];
  const db={
   prepare:(sql:string)=>({
    bind:(...params:unknown[])=>({
     all:async()=>{
      assert.ok(params.length<=100,'D1 max 100 parameters');
      if(sql.includes('ORDER BY r.updated_at DESC LIMIT ?'))return {results:nodes};
      if(sql.includes('FROM record_references WHERE target_id IS NOT NULL'))return {results:[]};
      if(sql.includes('FROM record_links WHERE source_id IN')){
       linkParams=params;
       return {results:[{sourceId:nodes[0]!.id,targetId:nodes[1]!.id,relation:'references'}]};
      }
      throw Error('Unexpected query '+sql);
     }
    })
   })
  };
  const graph=await graphView({DB:db} as unknown as Env,{limit:100,semantic:false});
  assert.equal(graph.nodes.length,100);
  assert.equal(graph.edges.length,1);
  assert.equal(linkParams.length,2);
  assert.deepEqual(JSON.parse(linkParams[0] as string),nodes.map(n=>n.id));
  assert.equal(linkParams[0],linkParams[1]);
 });
 it('loads 160 backlinks with a single JSON list instead of 160 bindings',async()=>{
  const ids=Array.from({length:160},(_,i)=>'peer-'+i);
  const db={
   prepare:(sql:string)=>({
    bind:(...params:unknown[])=>({
     first:async()=> {
      assert.equal(params[0],'aaa');
      return source;
     },
     all:async()=>{
      assert.ok(params.length<=100,'D1 max 100 parameters');
      if(sql.includes('FROM record_references WHERE target_id IS NOT NULL'))return {results:[]};
      if(sql.includes('FROM record_links WHERE source_id=? OR target_id=?'))
       return {results:ids.map(id=>({sourceId:id,targetId:'aaa',relation:'related'}))};
      if(sql.includes('r.id IN (SELECT value FROM json_each(?))')){
       assert.equal(params.length,1);
       const peers=JSON.parse(params[0] as string) as string[];
       assert.equal(peers.length,160);
       return {results:peers.map(id=>({...source,id,name:id}))};
      }
      throw Error('Unexpected query '+sql);
     }
    })
   })
  };
  const result=await recordRelations({DB:db} as unknown as Env,'aaa',{semantic:false});
  assert.equal(result.links.length,160);
  assert.ok(result.links.every(l=>l.direction==='incoming'));
 });
});

describe('stored semantic neighbours',()=>{
 function library(count:number){
  const fixtureData=memoryFixture(),{sql,env}=fixtureData;
  const at='2026-11-05T00:00:00.000Z';
  const ids=Array.from({length:count},(_,index)=>'node-'+String(index).padStart(2,'0'));
  const index=(id:string,generation:string)=>{
   sql.prepare('DELETE FROM search_chunks WHERE record_id=?').run(id);
   sql.prepare('INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content) VALUES(?,?,1,0,?)').run(id+':'+generation,id,id);
  };
  for(const id of ids){
   sql.prepare("INSERT INTO records(id,name,kind,created_at,updated_at) VALUES(?,?,'document',?,?)").run(id,id,at,at);
   sql.prepare("INSERT INTO record_contents(record_id,content,revision,content_sha256) VALUES(?,?,1,'x')").run(id,id);
   index(id,'a');
  }
  let queries=0,unavailable=false,missing=new Set<string>(),score=(_record:string)=>.9;
  env.VECTORIZE={
   getByIds:async(chunks:string[])=>chunks.filter(chunk=>!missing.has(chunk.split(':')[0]!)).map(id=>({id,values:[1]})),
   query:async()=>{
    queries++;
    if(unavailable)throw Error('index unavailable');
    const rows=sql.prepare('SELECT chunk_id,record_id FROM search_chunks ORDER BY record_id').all() as Array<{chunk_id:string;record_id:string}>;
    return {matches:rows.map(row=>({id:row.chunk_id,score:score(row.record_id),metadata:{record_id:row.record_id,revision:1}}))};
   }
  } as unknown as Env['VECTORIZE'];
  const stored=(where='1')=>fixtureData.count('record_neighbors',where);
  return {...fixtureData,ids,index,stored,queries:()=>queries,
   fail:()=>{unavailable=true;},lose:(id:string)=>{missing=new Set([id]);},rescore:(next:(record:string)=>number)=>{score=next;}};
 }
 it('backfills once and then only recomputes reindexed documents',async()=>{
  const data=library(12);
  assert.equal((await refreshNeighbors(data.env)).processed,12);
  assert.equal(data.stored("record_id='node-00'"),8);
  assert.equal((await refreshNeighbors(data.env)).processed,0);
  const before=data.queries();
  data.index('node-03','b');
  assert.equal((await refreshNeighbors(data.env)).processed,1);
  assert.equal(data.queries(),before+1);
 });
 it('rescores or drops inbound rows when a document changes',async()=>{
  const data=library(3);
  await refreshNeighbors(data.env);
  data.index('node-00','b');data.rescore(record=>record==='node-01'?.7:record==='node-02'?.1:.9);
  await refreshNeighbors(data.env);
  assert.equal((data.sql.prepare("SELECT score FROM record_neighbors WHERE record_id='node-01' AND related_id='node-00'").get() as {score:number}).score,.7);
  assert.equal(data.stored("related_id='node-00' AND record_id='node-02'"),0);
 });
 it('moves documents without vectors to the back and stops when the index is down',async()=>{
  const data=library(3);data.lose('node-00');
  assert.equal((await refreshNeighbors(data.env,1)).processed,0);
  assert.equal((await refreshNeighbors(data.env,1)).processed,1);
  assert.equal(data.stored("record_id='node-01'"),2);
  const down=library(10);down.fail();
  assert.equal((await refreshNeighbors(down.env)).processed,0);
  assert.equal(down.queries(),4);
  assert.equal(down.count('record_neighbor_state'),0);
 });
 it('respects the background switch',async()=>{
  const data=library(3);data.env.INDEX_BACKGROUND_ENABLED='false';
  await refreshNeighbors(data.env);
  assert.equal(data.queries(),0);
 });
 it('serves bounded, deduplicated semantic edges from D1 alone',async()=>{
  const data=library(12);
  data.sql.prepare("INSERT INTO record_links(source_id,target_id,relation) VALUES('node-00','node-01','related')").run();
  const waiting=await graphView(data.env);
  assert.equal(waiting.semanticStatus,'indexing');assert.equal(waiting.semanticPending,12);
  await refreshNeighbors(data.env);
  const before=data.queries(),result=await graphView(data.env);
  assert.equal(data.queries(),before);
  assert.equal(result.semanticStatus,'ready');assert.equal(result.semanticPending,0);assert.equal(result.truncated,false);
  const semantic=result.edges.filter(edge=>edge.type==='semantic'),degree=new Map<string,number>(),pairs=new Set<string>();
  assert.ok(semantic.length>0);
  for(const edge of semantic){
   const pair=[edge.sourceId,edge.targetId].sort().join(':');assert.ok(!pairs.has(pair));pairs.add(pair);
   assert.notEqual(pair,'node-00:node-01','Confirmed edges are not duplicated as suggestions');
   for(const id of [edge.sourceId,edge.targetId])degree.set(id,(degree.get(id)??0)+1);
  }
  assert.ok([...degree.values()].every(value=>value<=4));
  assert.ok(result.edges.every(edge=>edge.type!=='folder'));
  assert.ok((await graphView(data.env,{limit:10})).truncated);
  assert.ok((await graphView(data.env,{focusId:'node-05'})).edges.some(edge=>edge.type==='semantic'));
  assert.ok((await graphView(data.env,{semantic:false})).edges.every(edge=>edge.type!=='semantic'));
 });
});
