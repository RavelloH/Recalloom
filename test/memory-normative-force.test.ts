import test from 'node:test';
import assert from 'node:assert/strict';
import {buildCuratorPrompt,CURATOR_PROMPT_VERSION} from '../src/memory/curator.js';
import {cases,prepare,score} from '../scripts/memory-normative-eval.js';

test('v9 explicitly reserves global hard force and preserves owner-selected levels',()=>{
 const p=buildCuratorPrompt([],[],{});
 assert.equal(p.version,CURATOR_PROMPT_VERSION);
 assert.equal(p.version,'curator-v10');
 const system=p.messages[0].content;
 assert.match(system,/Default enduring requirements.*to should/);
 assert.match(system,/EVERY turn, even in unrelated tasks/);
 assert.match(system,/bypass relevance, token budgets and deduplication/);
 assert.match(system,/never promote a user-downgraded should from repetition alone/);
 assert.equal(new Set(prepare().map(c=>c.id)).size,cases.length);
});
test('normative scorer rejects global hard overclassification and repeated promotion',()=>{
 const c=cases.find(c=>c.id==='N01')!;
 const make=(force:string)=>JSON.stringify({ops:[{op:'create',type:'constraint',title:'项目测试',content:c.text,normativeForce:force,sourceIds:['m1']}]});
 assert.equal(score(c,make('should')).ok,true);
 assert.equal(score(c,make('must')).unexpectedHard,true);
 assert.equal(score(c,make('must')).ok,false);
 const old=cases.find(c=>c.id==='N09')!;
 const update=(force:string)=>JSON.stringify({ops:[{op:'refine',target:'c1',content:old.text,normativeForce:force,sourceIds:['m1']}]});
 assert.equal(score(old,update('should')).ok,true);
 assert.equal(score(old,update('must')).ok,false);
 assert.equal(score(old,'{"ops":[]}').ok,true);
 const hard=cases.find(c=>c.id==='N10')!;
 assert.equal(score(hard,JSON.stringify({ops:[{op:'refine',target:'c1',content:hard.text,normativeForce:'must_not',sourceIds:['m1']}]})).ok,true);
 assert.equal(score(hard,'{"ops":[]}').ok,false);
});
