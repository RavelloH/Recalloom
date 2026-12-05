import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {memoryTypes} from '../src/memory/model.js';

type Case={id:string;scene:string;old:{id:string;type:string;content:string;stateRevision:number}[];
 messages:{id:string;role:string;text:string}[];gold:string[];originalGold?:string[];note:string};
const fixture=JSON.parse(readFileSync('test/fixtures/memory-eval/curator-cases.json','utf8')) as {_meta:{synthetic:boolean;format:string};cases:Case[]};
const ops=new Set(['create','correct','supersede','refine','reinforce','invalidate','noop','defer']);

test('Curator evaluation fixture is synthetic, well-formed and consistent with the operation contract',()=>{
 assert.equal(fixture._meta.synthetic,true);
 assert.equal(fixture._meta.format,'recalloom-memory-curator-cases-v1');
 assert.equal(new Set(fixture.cases.map(c=>c.id)).size,fixture.cases.length);
 for(const c of fixture.cases){
  const oldIds=new Set(c.old.map(o=>o.id)),messageIds=new Set(c.messages.map(m=>m.id));
  assert.equal(messageIds.size,c.messages.length,c.id+': unique message ids');
  for(const m of c.messages)assert.ok(['user','assistant','observed','external'].includes(m.role),c.id+': role '+m.role);
  for(const o of c.old)assert.ok((memoryTypes as readonly string[]).includes(o.type),c.id+': old type');
  for(const raw of c.gold){
   const g=raw.replace(/^\?/,''),[op,rawArg]=g.split(':'),arg=rawArg?.split('|')[0];
   assert.ok(ops.has(op!),c.id+': op '+op);
   if(op==='create')assert.ok((memoryTypes as readonly string[]).includes(arg!),c.id+': create type '+arg);
   else if(op!=='noop'&&op!=='defer')assert.ok(oldIds.has(arg!),c.id+': target '+arg);
  }
  // Types are stable: an operation on an existing entry never implies a new type.
  assert.equal(c.gold.some(g=>g==='noop')&&c.gold.length>1,false,c.id+': noop is exclusive');
 }
 assert.ok(fixture.cases.some(c=>c.messages.some(m=>m.role==='external'))&&fixture.cases.some(c=>c.gold.includes('noop')),'negative cases present');
});
