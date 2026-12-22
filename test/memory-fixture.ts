import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import type {Env} from '../src/types.js';
import {commitMemoryMutation,registerMemorySource,MemoryError,type MemoryAccess} from '../src/memory/store.js';

/** Real SQLite with every migration applied, behind the subset of the D1 API Memory uses.
 * `onBatch` runs a callback just before the next batch to simulate concurrent writers. */
export function memoryFixture(through?:string){
 const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON');
 for(const file of readdirSync('migrations').filter(n=>n.endsWith('.sql')&&(!through||n<=through)).sort())sql.exec(readFileSync('migrations/'+file,'utf8'));
 let tail:Promise<unknown>=Promise.resolve();
 let beforeBatch:(()=>void)|undefined,beforeWriteBatch:(()=>void)|undefined;
 const prepare=(query:string)=>{let args:unknown[]=[];return {
  query,get args(){return args;},bind(...values:unknown[]){args=values;return this;},
  async all(){return {results:sql.prepare(query).all(...args as never[])};},
  async first(){return sql.prepare(query).get(...args as never[])??null;},
  async run(){return {meta:{changes:Number(sql.prepare(query).run(...args as never[]).changes)}};}
 };};
 const run=async(statements:ReturnType<typeof prepare>[])=>{
  const callback=beforeBatch;beforeBatch=undefined;callback?.();
  if(statements.some(s=>!/^\s*(?:SELECT|WITH)\b/i.test(s.query))){const write=beforeWriteBatch;beforeWriteBatch=undefined;write?.();}
  // Like D1: one transaction; SELECT statements return rows, others return change counts.
  sql.exec('BEGIN');try{const results=[];for(const s of statements)results.push(/^\s*(?:SELECT|WITH)\b/i.test(s.query)?{...await s.all(),meta:{changes:0}}:await s.run());sql.exec('COMMIT');return results;}catch(e){sql.exec('ROLLBACK');throw e;}
 };
 // D1 runs batches one at a time.
 const DB={prepare,batch(statements:ReturnType<typeof prepare>[]){const next=tail.then(()=>run(statements));tail=next.catch(()=>{});return next;}};
 const env={DB} as unknown as Env;
 const owner:MemoryAccess={scopeId:'owner',scopeEpoch:1,actorId:'local-test'};
 sql.prepare("INSERT INTO memory_scopes(id,owner_id,created_at) VALUES('other','other','2026-01-01')").run();
 const other:MemoryAccess={scopeId:'other',scopeEpoch:1,actorId:'another-test'};
 const source=(id:string,content:string,basis:'user-stated'|'user-corrected'='user-stated',a=owner)=>registerMemorySource(env,a,{id,sourceKind:'manual',basis,content});
 const create=(mutationId:string,sourceId:string,content='Atlas RAM is 8GB',opts:Record<string,unknown>={},a=owner)=>commitMemoryMutation(env,a,{mutationId,operations:[{
  op:'create',type:'fact',title:'Atlas RAM',content,subjectId:'atlas',attributeKey:'ram',cardinality:'single',sourceIds:[sourceId],...opts
 }]});
 const count=(table:string,where='1')=>Number(sql.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get()!.n);
 return {sql,env,owner,other,source,create,count,onBatch:(callback:()=>void)=>{beforeBatch=callback;},onWriteBatch:(callback:()=>void)=>{beforeWriteBatch=callback;}};
}
export const memoryErr=(code:string)=>(e:unknown)=>e instanceof MemoryError&&e.code===code;
