import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {generateChallenge} from 'capjs-core';
import {readLocalAuthVars} from './local-auth-config.mjs';

/* Owner Memory API against a real isolated Worker + D1 (run via run-editor-e2e.mjs).
 * Covers real D1 batch semantics the unit fixture only imitates: consistent snapshot
 * export, atomic import, forgetting, CSRF and session enforcement. Synthetic data only. */
const base=process.env.RECALLOOM_TEST_BASE||'http://127.0.0.1:8897';
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(base).hostname),'isolated local Worker only');
const raw=readLocalAuthVars().split(/\r?\n/).find(line=>/^\s*MCP_AUTH_SECRET\s*=/.test(line));
const secret=process.env.RECALLOOM_TEST_SECRET??raw?.slice(raw.indexOf('=')+1).trim().replace(/^["']|["']$/g,'');
assert.ok(secret,'Local test secret is required');
let cookie='';
async function api(path,{method='GET',body,origin=base,auth=true}={}){
 const r=await fetch(base+path,{method,redirect:'manual',headers:{...(body===undefined?{}:{'content-type':'application/json'}),...(origin?{origin}:{}),...(auth&&cookie?{cookie}:{})},
  body:body===undefined?undefined:JSON.stringify(body)});
 const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}
 return {status:r.status,data,setCookie:r.headers.get('set-cookie')};
}
const expect=(res,status,label)=>assert.equal(res.status,status,label+': '+JSON.stringify(res.data).slice(0,600));
async function login(){
 const key=createHmac('sha256',secret).update('recalloom:web:v1:cap').digest('hex');
 const c=await generateChallenge(key,{scope:'recalloom:web-login',format:2,protocols:['sha256-pow'],challengeCount:1,challengeDifficulty:1});
 const challenge=c.challenges[0].payload;let nonce=0;
 while(!createHash('sha256').update(challenge.salt+nonce).digest('hex').startsWith(challenge.target))nonce++;
 const redeemed=await api('/api/auth/cap/redeem',{method:'POST',body:{token:c.token,solutions:[{nonce}]},auth:false});expect(redeemed,200,'redeem');
 const session=await api('/api/auth/login',{method:'POST',body:{secret,capToken:redeemed.data.token},auth:false});expect(session,200,'login');
 cookie=session.setCookie.split(';')[0];
}
async function main(){
 expect(await api('/api/memory/entries',{auth:false}),401,'Memory API requires a session');
 await login();
 const id=()=>'e2e-'+Math.random().toString(36).slice(2,12);
 expect(await api('/api/memory/entries',{method:'POST',origin:'https://evil.example',body:{requestId:id(),type:'fact',title:'x',content:'x'}}),403,'cross-origin write rejected');
 const created=await api('/api/memory/entries',{method:'POST',body:{requestId:id(),type:'fact',title:'Atlas RAM',content:'Atlas has 8GB RAM',subjectId:'Atlas',attributeKey:'RAM',cardinality:'single'}});
 expect(created,201,'create');const atlas=created.data.items[0].id;
 const pref=await api('/api/memory/entries',{method:'POST',body:{requestId:id(),type:'preference',title:'部署习惯',content:'不要在周五部署生产环境'}});
 expect(pref,201,'create preference');
 const duplicate=await api('/api/memory/entries',{method:'POST',body:{requestId:id(),type:'fact',title:'Atlas RAM',content:'Atlas has 4GB RAM',subjectId:'atlas',attributeKey:'ram',cardinality:'single'}});
 expect(duplicate,409,'normalized identity prevents a second current value');
 const changed=await api('/api/memory/entries/'+atlas+'/change',{method:'POST',body:{requestId:id(),kind:'supersede',expectedStateRevision:1,content:'Atlas has 16GB RAM',reason:'upgrade'}});
 expect(changed,200,'supersede');
 const list=await api('/api/memory/entries?normativeForce=should');expect(list,200,'list by force');
 assert.equal(list.data.items.length,1,'prohibition routed to the constraint channel on real D1');
 const history=await api('/api/memory/entries/'+atlas+'/history');expect(history,200,'history');
 assert.deepEqual(history.data.revisions.map(r=>r.content),['Atlas has 16GB RAM','Atlas has 8GB RAM']);
 const ev=history.data.revisions[0].evidence[0].id;
 const evidencePath='/api/memory/entries/'+atlas+'/history/2/evidence/'+encodeURIComponent(ev);
 const source=await api(evidencePath);expect(source,200,'owner source body');assert.equal(source.data.content,'Atlas has 16GB RAM');
 expect(await api(evidencePath,{auth:false}),401,'evidence requires owner session');
 expect(await api('/api/memory/entries/'+atlas+'/history/1/evidence/'+encodeURIComponent(ev)),404,'wrong revision rejected');
 expect(await api('/api/memory/entries/'+pref.data.items[0].id+'/history/1/evidence/'+encodeURIComponent(ev)),404,'unrelated source rejected');
 const prefHistory=await api('/api/memory/entries/'+pref.data.items[0].id+'/history');
 const prefEvidence='/api/memory/entries/'+pref.data.items[0].id+'/history/1/evidence/'+encodeURIComponent(prefHistory.data.revisions[0].evidence[0].id);

 // Owner trust changes: same body, new semantic revision, CSRF-protected, no-op rejected.
 const trustPath='/api/memory/entries/'+atlas+'/trust';
 expect(await api(trustPath,{method:'POST',origin:'https://evil.example',body:{requestId:id(),action:'review',expectedStateRevision:2,note:'x'}}),403,'cross-origin trust change rejected');
 expect(await api(trustPath,{method:'POST',body:{requestId:id(),action:'confirm',expectedStateRevision:2}}),409,'already confirmed');
 const reviewed=await api(trustPath,{method:'POST',body:{requestId:id(),action:'review',expectedStateRevision:2,note:'数值存疑'}});expect(reviewed,200,'flag for review');
 assert.deepEqual([reviewed.data.items[0].semanticRevision,reviewed.data.items[0].bodyRevision],[3,2]);
 const flagged=await api('/api/memory/entries/'+atlas);expect(flagged,200,'read flagged');assert.equal(flagged.data.freshness,'needs_review');
 const confirmed=await api(trustPath,{method:'POST',body:{requestId:id(),action:'confirm',expectedStateRevision:reviewed.data.items[0].stateRevision}});expect(confirmed,200,'confirm');
 const trustHistory=await api('/api/memory/entries/'+atlas+'/history');expect(trustHistory,200,'trust history');
 assert.deepEqual(trustHistory.data.revisions.slice(0,2).map(r=>[r.snapshot.freshness,r.snapshot.trust,r.content]),[['verified','confirm','Atlas has 16GB RAM'],['needs_review','review','Atlas has 16GB RAM']]);

 const backup=await api('/api/memory/snapshot');expect(backup,200,'export');
 assert.equal(backup.data.format,'recalloom-memory-snapshot-v1');assert.equal(backup.data.data.entries.length,2,'export reads all tables in one D1 batch');
 const forgetPreview=await api('/api/memory/entries/'+pref.data.items[0].id+'/forget',{method:'POST',body:{expectedStateRevision:1,confirm:'FORGET'}});
 expect(forgetPreview,200,'forget preview');assert.equal(forgetPreview.data.dryRun,true);
 expect(await api('/api/memory/entries/'+pref.data.items[0].id+'/forget',{method:'POST',body:{expectedStateRevision:1,confirm:'FORGET',dryRun:false}}),200,'forget');
 expect(await api('/api/memory/entries/'+pref.data.items[0].id),404,'forgotten entry is gone');
 expect(await api(prefEvidence),404,'forgotten evidence is gone');
 const restorePreview=await api('/api/memory/snapshot/import',{method:'POST',body:{bundle:backup.data}});
 expect(restorePreview,200,'import preview');
 assert.deepEqual(restorePreview.data.skippedForgotten,{entries:1,sources:1},'an older backup cannot resurrect forgotten memory');
 assert.equal(restorePreview.data.conflictCount,0);
 const restored=await api('/api/memory/snapshot/import',{method:'POST',body:{bundle:backup.data,dryRun:false}});
 expect(restored,200,'import (no-op apart from skipped)');
 expect(await api('/api/memory/entries/'+pref.data.items[0].id),404,'still forgotten after restore');
 const tampered=structuredClone(backup.data);tampered.data.revisions[0].content='forged';
 expect(await api('/api/memory/snapshot/import',{method:'POST',body:{bundle:tampered}}),400,'tampered snapshot rejected');
 console.log('PASS Memory Web API E2E: session/CSRF, create, identity normalization, supersede, owner trust review/confirm, force filter, history, snapshot export, forget, import preview without resurrection, tamper detection');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
