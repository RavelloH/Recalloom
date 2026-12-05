import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import type {Env} from '../src/types.js';
import {commitMemoryMutation,readMemoryEntry,readMemoryRevision,findMemoryAt,registerMemorySource,MemoryError,type MemoryAccess} from '../src/memory/store.js';
import {normalizeDayRange,coversInstant,intervalSchema,unknownInterval} from '../src/memory/time.js';
import {memoryPlanSchema} from '../src/memory/model.js';

function fixture(){
 const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON');
 for(const file of readdirSync('migrations').filter(n=>n.endsWith('.sql')).sort())sql.exec(readFileSync('migrations/'+file,'utf8'));
 let beforeBatch:(()=>void)|undefined;
 const prepare=(query:string)=>{let args:unknown[]=[];return {
  query,get args(){return args;},bind(...values:unknown[]){args=values;return this;},
  async all(){return {results:sql.prepare(query).all(...args as never[])};},
  async first(){return sql.prepare(query).get(...args as never[])??null;},
  async run(){return {meta:{changes:Number(sql.prepare(query).run(...args as never[]).changes)}};}
 };};
 const DB={prepare,async batch(statements:ReturnType<typeof prepare>[]){
  const callback=beforeBatch;beforeBatch=undefined;callback?.();
  sql.exec('BEGIN');try{const results=[];for(const s of statements)results.push(await s.run());sql.exec('COMMIT');return results;}catch(e){sql.exec('ROLLBACK');throw e;}
 }};
 const env={DB} as unknown as Env;
 const owner:MemoryAccess={scopeId:'owner',scopeEpoch:1,actorId:'local-test'};
 sql.prepare("INSERT INTO memory_scopes(id,owner_id,created_at) VALUES('other','other','2026-01-01')").run();
 const other:MemoryAccess={scopeId:'other',scopeEpoch:1,actorId:'another-test'};
 const source=(id:string,content:string,basis:'user-stated'|'user-corrected'='user-stated',a=owner)=>registerMemorySource(env,a,{id,sourceKind:'manual',basis,content});
 const create=(mutationId:string,sourceId:string,content='Atlas RAM is 8GB',opts:Record<string,unknown>={},a=owner)=>commitMemoryMutation(env,a,{mutationId,operations:[{
  op:'create',type:'fact',title:'Atlas RAM',content,subjectId:'atlas',attributeKey:'ram',cardinality:'single',sourceIds:[sourceId],...opts
 }]});
 return {sql,env,owner,other,source,create,onBatch:(callback:()=>void)=>{beforeBatch=callback;}};
}
const err=(code:string)=>(e:unknown)=>e instanceof MemoryError&&e.code===code;
test('civil-day intervals include the last day in source timezone, including DST',()=>{
 const t=normalizeDayRange('2026-10-01','2026-11-30','Asia/Tokyo');
 assert.deepEqual(t.start,{kind:'known',at:'2026-09-30T15:00:00.000Z'});
 assert.deepEqual(t.end,{kind:'known',at:'2026-11-30T15:00:00.000Z'});
 assert.equal(coversInstant(t,'2026-11-30T14:59:59.999Z'),true);
 assert.equal(coversInstant(t,'2026-11-30T15:00:00.000Z'),false);
 const dst=normalizeDayRange('2026-03-08','2026-03-08','America/New_York');
 assert.deepEqual(dst.start,{kind:'known',at:'2026-03-08T05:00:00.000Z'});
 assert.deepEqual(dst.end,{kind:'known',at:'2026-03-09T04:00:00.000Z'});
 assert.equal(coversInstant(unknownInterval(),'2026-12-01T00:00:00.000Z'),false);
 assert.throws(()=>normalizeDayRange('2026-02-30','2026-03-01','UTC'));
 assert.throws(()=>intervalSchema.parse({start:{kind:'known',at:'2026-12-01T00:00:00.000Z'},end:{kind:'known',at:'2026-11-30T00:00:00.000Z'},precision:'day'}));
});
test('idempotent receipt and scoped identity, including cross-domain evidence rejection',async()=>{
 const f=fixture();
 await f.source('s1','Atlas 8GB');
 const r=await f.create('m1','s1');
 assert.deepEqual(await f.create('m1','s1'),r);
 await assert.rejects(f.create('m1','s1','Atlas 16GB'),err('IDEMPOTENCY_CONFLICT'));
 await assert.rejects(f.create('m2','s1'),err('IDENTITY_CONFLICT'));
 await assert.rejects(f.create('m3','s1',undefined,{},f.other),err('INVALID_EVIDENCE'));
 await f.source('s1','Other Atlas 8GB','user-stated',f.other);
 const other=await f.create('m1','s1',undefined,{},f.other);
 assert.notEqual(other.items[0]!.id,r.items[0]!.id);
 await assert.rejects(readMemoryEntry(f.env,f.other,r.items[0]!.id),err('MEMORY_NOT_FOUND'));
 assert.equal(f.sql.prepare('SELECT count(*) n FROM memory_entries').get()!.n,2);
 f.sql.close();
});
test('supersession closes old interval, late historical assertion does not replace current body',async()=>{
 const f=fixture();await f.source('s1','Atlas 8GB');
 const time={start:{kind:'known',at:'2026-10-01T00:00:00.000Z'},end:{kind:'unbounded'},precision:'day'};
 const id=(await f.create('m1','s1',undefined,{time})).items[0]!.id;
 await f.source('s2','Atlas upgraded December 1');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'m2',operations:[{op:'supersede',targetId:id,expectedStateRevision:1,
 content:'Atlas RAM is 16GB',reason:'upgrade',sourceIds:['s2'],time:{...time,start:{kind:'known',at:'2026-12-01T00:00:00.000Z'}}}]});
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).content,'Atlas RAM is 16GB');
 assert.equal((await readMemoryRevision(f.env,f.owner,id,1)).content,'Atlas RAM is 8GB');
 assert.deepEqual((await readMemoryRevision(f.env,f.owner,id,1)).time.end,{kind:'known',at:'2026-12-01T00:00:00.000Z'});
 assert.deepEqual((await findMemoryAt(f.env,f.owner,'atlas','ram','2026-11-30T23:59:59.999Z')).map(x=>x.content),['Atlas RAM is 8GB']);
 assert.deepEqual((await findMemoryAt(f.env,f.owner,'atlas','ram','2026-12-01T00:00:00.000Z')).map(x=>x.content),['Atlas RAM is 16GB']);
 await f.source('s3','Atlas was 4GB in September');
 await f.create('m3','s3','Atlas RAM was 4GB',{historical:true,time:normalizeDayRange('2026-09-01','2026-09-30','UTC')});
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).content,'Atlas RAM is 16GB');
 assert.deepEqual((await findMemoryAt(f.env,f.owner,'atlas','ram','2026-09-15T00:00:00.000Z')).map(x=>x.content),['Atlas RAM was 4GB']);
 f.sql.close();
});
test('correction keeps audit not historical truth and reinforcement only changes state',async()=>{
 const f=fixture();await f.source('s1','mistaken 8GB');
 const id=(await f.create('m1','s1',undefined,{time:normalizeDayRange('2026-11-01','2026-11-30','UTC')})).items[0]!.id;
 await f.source('s2','Actually always 16GB','user-corrected');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'m2',operations:[{op:'correct',targetId:id,expectedStateRevision:1,sourceIds:['s2'],content:'Atlas RAM is 16GB',reason:'wrong prior claim'}]});
 assert.equal((await readMemoryRevision(f.env,f.owner,id,1)).disposition,'corrected_error');
 assert.deepEqual((await findMemoryAt(f.env,f.owner,'atlas','ram','2026-11-30T12:00:00.000Z')).map(x=>x.content),['Atlas RAM is 16GB']);
 await f.source('s3','Confirmed 16GB');
 const r=await commitMemoryMutation(f.env,f.owner,{mutationId:'m3',operations:[{op:'reinforce',targetId:id,expectedStateRevision:2,sourceIds:['s3']}]});
 assert.deepEqual(r.items[0],{id,op:'reinforce',stateRevision:3,semanticRevision:2,bodyRevision:2,changed:true});
 const repeat=await commitMemoryMutation(f.env,f.owner,{mutationId:'m4',operations:[{op:'reinforce',targetId:id,expectedStateRevision:3,sourceIds:['s3']}]});
 assert.equal(repeat.items[0]!.changed,false);
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).state_revision,3);
 f.sql.close();
});
test('CAS race aborts the entire mutation including earlier creates and receipt',async()=>{
 const f=fixture();await f.source('s1','Atlas 8GB');const id=(await f.create('m1','s1')).items[0]!.id;await f.source('s2','new evidence');
 f.onBatch(()=>{f.sql.prepare('UPDATE memory_entries SET state_revision=2 WHERE scope_id=? AND id=?').run('owner',id);});
 const plan={mutationId:'race',operations:[{op:'create',type:'episode',title:'Event',content:'Synthetic event',cardinality:'none',sourceIds:['s2']},
  {op:'reinforce',targetId:id,expectedStateRevision:1,sourceIds:['s2']}]};
 await assert.rejects(commitMemoryMutation(f.env,f.owner,plan),err('STALE_REVISION'));
 assert.equal(f.sql.prepare('SELECT count(*) n FROM memory_entries').get()!.n,1);
 assert.equal(f.sql.prepare("SELECT count(*) n FROM memory_mutations WHERE mutation_id='race'").get()!.n,0);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM memory_evidence').get()!.n,1);
 f.sql.close();
});
test('scope epoch revocation fences a queued write and historical reads',async()=>{
 const f=fixture();await f.source('s1','Atlas 8GB');const id=(await f.create('m1','s1')).items[0]!.id;await f.source('s2','another confirmation');
 f.onBatch(()=>{f.sql.prepare("UPDATE memory_scopes SET epoch=2 WHERE id='owner'").run();});
 await assert.rejects(commitMemoryMutation(f.env,f.owner,{mutationId:'revoked',operations:[{op:'reinforce',targetId:id,expectedStateRevision:1,sourceIds:['s2']}]}),err('MEMORY_ACCESS_REVOKED'));
 await assert.rejects(readMemoryEntry(f.env,f.owner,id),err('MEMORY_ACCESS_REVOKED'));
 assert.equal(f.sql.prepare('SELECT count(*) n FROM memory_evidence').get()!.n,1);
 f.sql.close();
});
test('operation union forbids rewriting during reinforcement and unknown fields',()=>{
 assert.equal(memoryPlanSchema.safeParse({mutationId:'x',operations:[{op:'reinforce',targetId:'a',expectedStateRevision:1,sourceIds:['s'],content:'illegal'}]}).success,false);
 assert.equal(memoryPlanSchema.safeParse({mutationId:'x',operations:[{op:'create',type:'fact',title:'X',content:'X',sourceIds:['s'],cardinality:'none',scopeId:'other'}]}).success,false);
});

test('overlapping known historical states are rejected atomically rather than treated as concurrent truth',async()=>{
 const f=fixture();await f.source('s1','Atlas 8GB in November');
 await f.create('m1','s1',undefined,{time:normalizeDayRange('2026-11-01','2026-11-30','UTC')});
 await f.source('s2','Conflicting 4GB');
 await assert.rejects(f.create('m2','s2','Atlas RAM was 4GB',{historical:true,time:normalizeDayRange('2026-11-15','2026-11-30','UTC')}),err('HISTORY_CONFLICT'));
 assert.equal(f.sql.prepare('SELECT count(*) n FROM memory_entries').get()!.n,1);
 assert.equal(f.sql.prepare("SELECT count(*) n FROM memory_mutations WHERE mutation_id='m2'").get()!.n,0);
 f.sql.close();
});
test('evidence reused from an older semantic version is not independent confirmation',async()=>{
 const f=fixture();await f.source('s1','initial 8GB');const id=(await f.create('m1','s1')).items[0]!.id;
 await f.source('s2','upgraded 16GB');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'m2',operations:[{op:'supersede',targetId:id,expectedStateRevision:1,
 content:'Atlas RAM is 16GB',reason:'upgrade',sourceIds:['s2']}]});
 const result=await commitMemoryMutation(f.env,f.owner,{mutationId:'m3',operations:[{op:'reinforce',targetId:id,expectedStateRevision:2,sourceIds:['s1']}]});
 assert.equal(result.items[0]!.changed,false);
 assert.equal((await readMemoryEntry(f.env,f.owner,id)).state_revision,2);
 await assert.rejects(commitMemoryMutation(f.env,f.owner,{mutationId:'m4',operations:[{op:'supersede',targetId:id,expectedStateRevision:2,sourceIds:['s1'],content:'8GB',reason:'replay'}]}),err('NO_NEW_EVIDENCE'));
 f.sql.close();
});
