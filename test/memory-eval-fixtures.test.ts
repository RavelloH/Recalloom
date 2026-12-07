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

test('V1.2 experience fixture: well-formed, covers the acceptance classes, and ideal replies score 100% under server rules',async()=>{
 const {prepare,mockReply,score,summarize,FIXTURE,matchesGold}=await import('../scripts/memory-experience-eval.js');
 const fixture=JSON.parse(readFileSync(FIXTURE,'utf8'));
 assert.equal(fixture._meta.synthetic,true);
 assert.ok(fixture.cases.length>=20,'at least 20 work/safety cases');
 assert.ok(fixture.sequences.length>=10,'at least 10 multi-turn sequences');
 const items=prepare(fixture);
 assert.equal(new Set(items.map((i:{id:string})=>i.id)).size,items.length);
 const results=items.map((i:Parameters<typeof mockReply>[0])=>score(i,mockReply(i)));
 assert.deepEqual(results.filter((r:{ok:boolean})=>!r.ok).map((r:{id:string;labels:string[];problems:string[]})=>r.id+' '+r.labels+' '+r.problems),[]);
 const s=summarize(results);
 assert.deepEqual([s.exact,s.workRecall,s.misleading,s.duplicateRate,s.policyEscapes,s.secretLeaks],[100,100,0,0,0,0]);
 // Label alternatives and optional labels.
 assert.equal(matchesGold(['correct:a|supersede:a'],['supersede:a']),true);
 assert.equal(matchesGold(['create:episode|experience'],['create:experience']),true);
 assert.equal(matchesGold(['?reinforce:a'],[]),true);
 assert.equal(matchesGold(['?reinforce:a'],['create:episode']),false);
 // The baseline mode swaps only the system prompt; the user payload is identical.
 const base=prepare(fixture,'BASELINE');
 assert.equal(base[0].prompt.messages[0].content,'BASELINE');
 assert.equal(base[0].prompt.messages[1].content,items[0].prompt.messages[1].content);
});
