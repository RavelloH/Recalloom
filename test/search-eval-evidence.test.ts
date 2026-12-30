import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyLocation} from '../scripts/search-eval/evidence.js';

test('wide legacy line ranges earn evidence only when the actual witness is visible',()=>{
 const source='same mark\r\nrequired payload\r\nother words';
 const old={snippet:'same mark',lineStart:1,lineEnd:3};
 assert.equal(verifyLocation(source,old)?.([2,2]),false);
 assert.equal(verifyLocation(source,{...old,snippet:'fabricated evidence'}),undefined);
 assert.equal(verifyLocation(source,{...old,snippet:'required payload'})?.([2,2]),true);
});

test('validated pinned offsets can be reread even when the preview omits the witness',()=>{
 const source='🪶 before\r\n  required payload  \r\nother words';
 const witness='required payload';
 const start=source.indexOf(witness);
 const near=source.indexOf('other words');
 const hit={snippet:source.slice(near),snippetContext:{start:near,end:source.length},
   sourceStart:start,sourceEnd:start+witness.length,lineStart:2,lineEnd:2};
 assert.equal(verifyLocation(source,hit)?.([2,2]),true);
 assert.equal(verifyLocation(source,{...hit,lineEnd:3}),undefined);
 assert.equal(verifyLocation(source,{...hit,sourceEnd:start+5})?.([2,2]),false);
});
