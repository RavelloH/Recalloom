import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture} from './memory-fixture.js';
import {isShortIdRef,expandShortIds,shortIdMap,widenIdSchema,schemaHasIds,resolveShortIds,ID_REF_PATTERN} from '../src/short-id.js';
import {StorageError} from '../src/types.js';
import type {Env} from '../src/types.js';
import {MemoryError} from '../src/memory/access.js';
import {withdrawMemoryEntry} from '../src/memory/manage.js';
import {runTool} from '../src/mcp.js';

const A='ac96d8c5-b1d5-4e79-9aec-cdccccc27de7',A2='ac96d8c5-ffff-4e79-9aec-cdccccc27de7',B='9472e1f4-cdde-4f08-bc27-2a1090cc0d98';
const folder=(sql:ReturnType<typeof memoryFixture>['sql'],id:string,name:string)=>
 sql.prepare("INSERT INTO folders(id,parent_id,name,description,created_at,updated_at) VALUES(?,NULL,?,'','2026-01-01','2026-01-01')").run(id,name);
const code=(c:string)=>(e:unknown)=>e instanceof StorageError&&e.code===c;

test('short ID syntax accepts real UUID prefixes only',()=>{
 for(const ok of ['ac96d8c5','AC96D8C5','ac96d8c5-b','ac96d8c5-b1d5-4e7','ac96d8c5-b1d5-4e79-9aec-cdccccc27de'])assert.ok(isShortIdRef(ok),ok);
 for(const bad of ['ac96d8c','ac96d8c5-','ac96d8c5x',A,'ac96d8c5b1d5','task-one','ac96d8c5--b1'])assert.ok(!isShortIdRef(bad),bad);
 const pattern=new RegExp(ID_REF_PATTERN);
 assert.ok(pattern.test(A)&&pattern.test('ac96d8c5')&&!pattern.test('ac96d8c'));
});

test('schema widening only touches UUID-typed fields',()=>{
 const schema={type:'object',properties:{id:{type:'string',format:'uuid',pattern:'^x$'},clientId:{type:'string'}}};
 assert.ok(schemaHasIds(schema));
 const wide=widenIdSchema(schema) as any;
 assert.equal(wide.properties.id.format,undefined);assert.equal(wide.properties.id.pattern,ID_REF_PATTERN);
 assert.deepEqual(wide.properties.clientId,{type:'string'});
 assert.ok(!schemaHasIds({type:'object',properties:{name:{type:'string'}}}));
});

test('prefix lookups use the primary-key index, never a scan',()=>{
 const {sql}=memoryFixture();
 for(const query of [
  "SELECT id FROM (SELECT id FROM records WHERE ((id>=? AND id<?) OR (id>=? AND id<?)) LIMIT 2)",
  "SELECT id FROM (SELECT id FROM memory_entries WHERE scope_id=? AND ((id>=? AND id<?) OR (id>=? AND id<?)) LIMIT 2)"]){
  const plan=sql.prepare('EXPLAIN QUERY PLAN '+query).all(...(query.includes('scope_id')?['owner']:[]),'ac96d8c5','ac96d8c5g','AC96D8C5','AC96D8C5g').map((r:any)=>r.detail).join('\n');
  assert.match(plan,/SEARCH .*INDEX/,plan);assert.doesNotMatch(plan,/\bSCAN\b/,plan);
 }
});

test('expansion resolves unique prefixes, reports ambiguity and missing IDs',async()=>{
 const {sql,env}=memoryFixture();
 folder(sql,A,'One');folder(sql,B,'Two');
 const schema={type:'object',properties:{id:{type:'string',format:'uuid'},ids:{type:'array',items:{type:'string',format:'uuid'}},
  revisions:{type:'object',propertyNames:{type:'string',format:'uuid'},additionalProperties:{type:'number'}},taskId:{type:'string'}}};
 const raw={id:'ac96d8c5',ids:['9472E1F4',A],revisions:{'9472e1f4':3},taskId:'deadbeef'};
 const out=await expandShortIds(env,'knowledge',schema,raw) as any;
 assert.deepEqual(out,{id:A,ids:[B,A],revisions:{[B]:3},taskId:'deadbeef'});
 assert.deepEqual(raw.ids,['9472E1F4',A],'input is not mutated');
 folder(sql,A2,'Three');
 await assert.rejects(expandShortIds(env,'knowledge',schema,{id:'ac96d8c5'}),(e:unknown)=>code('AMBIGUOUS_ID')(e)&&((e as StorageError).details as any).candidates.length===2);
 assert.equal((await resolveShortIds(env,'knowledge',['ac96d8c5-b'])).get('ac96d8c5-b'),A);
 await assert.rejects(expandShortIds(env,'knowledge',schema,{id:'12345678'}),code('ID_NOT_FOUND'));
 // Knowledge lookups never see Memory IDs.
 await assert.rejects(resolveShortIds(env,'memory',['9472e1f4'],{scopeId:'owner',scopeEpoch:1,actorId:'test'}),code('ID_NOT_FOUND'));
});

test('full UUIDs and ID-free inputs never touch D1',async()=>{
 const env={DB:{prepare(){throw Error('no D1');},batch(){throw Error('no D1');}}} as unknown as Env;
 const schema={type:'object',properties:{id:{type:'string',format:'uuid'}}};
 const raw={id:A};
 assert.equal(await expandShortIds(env,'knowledge',schema,raw),raw);
 assert.equal(shortIdMap([A]).get(A),'ac96d8c5','display needs no D1');
});

test('display uses 8-character prefixes, longer only within a colliding response',()=>{
 let map=shortIdMap([A,B]);
 assert.equal(map.get(A),'ac96d8c5');assert.equal(map.get(B),'9472e1f4');
 map=shortIdMap([A,A2,A]);
 assert.equal(map.get(A),'ac96d8c5-b');assert.equal(map.get(A2),'ac96d8c5-f');
 assert.equal(shortIdMap(['not-a-uuid']).size,0);
});


test('Memory short IDs preserve visibility and the grant fence before returning lookup details',async()=>{
 const f=memoryFixture();
 try{
  await f.source('fixture-source','Synthetic acceptance statement');
  const created=await f.create('fixture-mutation','fixture-source');
  const id=created.items[0]!.id,prefix=id.slice(0,8);
  assert.equal((await resolveShortIds(f.env,'memory',[prefix],f.owner)).get(prefix),id);
  await assert.rejects(resolveShortIds(f.env,'memory',[prefix]),(e:unknown)=>e instanceof MemoryError&&e.code==='INSUFFICIENT_SCOPE');
  assert.equal((await runTool(f.env,['memory:read'],'fixture','memory_read',{id:prefix},{memory:async()=>f.owner})).ok,true);
  await withdrawMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,reason:'Synthetic acceptance'});
  await assert.rejects(resolveShortIds(f.env,'memory',[prefix],f.owner),code('ID_NOT_FOUND'));
  const hidden=await runTool(f.env,['memory:read'],'fixture','memory_read',{id:prefix},{memory:async()=>f.owner});
  assert.equal(hidden.ok,false);assert.ok(!JSON.stringify(hidden).includes(id));
  // A visible scene sharing the prefix must not become ambiguous due to the withdrawn entry.
  const sceneId=prefix+'-ffff-4aaa-8aaa-aaaaaaaaaaaa';
  f.sql.prepare("INSERT INTO memory_scenes(scope_id,id,kind,name,description,status,created_at,updated_at) VALUES('owner',?,'persistent','Fixture','','active','t','t')").run(sceneId);
  assert.equal((await resolveShortIds(f.env,'memory',[prefix],f.owner)).get(prefix),sceneId);
  await assert.rejects(resolveShortIds(f.env,'memory',[prefix],f.other),code('ID_NOT_FOUND'));
  const rejected=await runTool(f.env,['memory:read'],'fixture','memory_read',{id:prefix},{memory:async()=>{throw new MemoryError('MEMORY_ACCESS_REVOKED');}});
  assert.equal(rejected.ok,false);if(!rejected.ok)assert.equal(rejected.error.code,'MEMORY_ACCESS_REVOKED');
  f.onBatch(()=>f.sql.prepare("UPDATE memory_scopes SET epoch=epoch+1 WHERE id='owner'").run());
  await assert.rejects(resolveShortIds(f.env,'memory',[prefix],f.owner),(e:unknown)=>e instanceof MemoryError&&e.code==='MEMORY_ACCESS_REVOKED');
 }finally{f.sql.close();}
});
