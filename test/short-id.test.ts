import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture} from './memory-fixture.js';
import {isShortIdRef,expandShortIds,shortIdMap,widenIdSchema,schemaHasIds,resolveShortIds,ID_REF_PATTERN} from '../src/short-id.js';
import {StorageError} from '../src/types.js';
import type {Env} from '../src/types.js';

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
 await assert.rejects(resolveShortIds(env,'memory',['9472e1f4']),code('ID_NOT_FOUND'));
});

test('full UUIDs and ID-free inputs never touch D1',async()=>{
 const env={DB:{prepare(){throw Error('no D1');},batch(){throw Error('no D1');}}} as unknown as Env;
 const schema={type:'object',properties:{id:{type:'string',format:'uuid'}}};
 const raw={id:A};
 assert.equal(await expandShortIds(env,'knowledge',schema,raw),raw);
 assert.deepEqual(await shortIdMap(env,'knowledge',[A]),new Map(),'display falls back to full IDs on failure');
});

test('display uses the shortest unique prefix of at least 8',async()=>{
 const {sql,env}=memoryFixture();
 folder(sql,A,'One');folder(sql,B,'Two');
 let map=await shortIdMap(env,'knowledge',[A,B]);
 assert.equal(map.get(A),'ac96d8c5');assert.equal(map.get(B),'9472e1f4');
 folder(sql,A2,'Three');
 map=await shortIdMap(env,'knowledge',[A,A2]);
 assert.equal(map.get(A),'ac96d8c5-b');assert.equal(map.get(A2),'ac96d8c5-f');
});
