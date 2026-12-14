import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createServer} from 'node:http';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
const base=process.env.RECALLOOM_RC1_BASE;
const target=new URL(base??'');
assert.equal(target.protocol,'https:');assert.match(target.hostname,/^recalloom-memory-v2-rc1\.[a-z0-9-]+\.workers\.dev$/);
assert.equal(target.origin,base,'Use the exact RC1 origin');
const secret=process.env.RECALLOOM_RC1_SECRET;assert.ok(secret?.length>=32);
const callbackServer=createServer((_req,res)=>{res.writeHead(200,{'cache-control':'no-store'});res.end('RC1 callback');});
await new Promise((resolve,reject)=>{callbackServer.once('error',reject);callbackServer.listen(0,'127.0.0.1',resolve);});
const callback='http://127.0.0.1:'+callbackServer.address().port+'/callback';
const verifier=randomBytes(32).toString('base64url');
const scopes='memory:read memory:write';
const browserPath=[process.env.RECALLOOM_BROWSER_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].find(p=>p&&existsSync(p));
let browser;
try{
 const reg=await fetch(base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'Recalloom RC1 synthetic smoke',redirect_uris:[callback],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})});assert.equal(reg.status,201);
 const client=await reg.json();const url=new URL('/authorize',base);
 for(const [k,v] of Object.entries({client_id:client.client_id,redirect_uri:callback,response_type:'code',scope:scopes,resource:base+'/mcp',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',state:'rc1-smoke'}))url.searchParams.set(k,v);
 browser=await chromium.launch({executablePath:browserPath,headless:true});
 const page=await browser.newPage();await page.goto(url.href);
 for(const [name,on] of [['读取知识库',false],['写入知识库',false],['读取记忆',true],['管理记忆',true]]){const c=page.getByRole('checkbox',{name,exact:true});await c.setChecked(on);}
 await page.getByPlaceholder('输入授权密钥').fill(secret);
 await page.getByRole('button',{name:'授权访问',exact:true}).click();
 await page.waitForURL(u=>u.origin===new URL(callback).origin,{timeout:60000});
 const code=new URL(page.url()).searchParams.get('code');assert.ok(code);
 const tr=await fetch(base+'/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,redirect_uri:callback,code,code_verifier:verifier,resource:base+'/mcp'})});assert.equal(tr.status,200);
 const token=await tr.json();assert.deepEqual(new Set(token.scope.split(' ')),new Set(scopes.split(' ')));
 await browser.close();browser=undefined;
 const call=async(path,body)=>{const start=performance.now();const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+token.access_token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const d=await r.json();assert.equal(r.status,200,path+' '+r.status);assert.ok(!d.error,path+' '+JSON.stringify(d.error));return {data:d,ms:Math.round(performance.now()-start)};};
 const p='/mcp/provider/v1/';const op=async(operation,args)=>(await call(p+'memory/call',{operation,args})).data.result;
 const cap=await call(p+'capabilities');assert.equal(cap.data.memoryManagement,true);assert.equal(cap.data.memoryIndex,true);assert.equal(cap.data.knowledgeIndex,true);console.log('CAPABILITIES '+JSON.stringify({memoryManagement:cap.data.memoryManagement,memoryIndex:cap.data.memoryIndex,knowledgeIndex:cap.data.knowledgeIndex}));
 const run=randomUUID().slice(0,8);
 const rec=await op('memory_record',{requestId:'rc1-record-'+run,type:'experience',title:'RC1 synthetic Atlas cache '+run,content:'Synthetic test: Atlas sandbox cache capacity is 16 GiB. This is not a real user fact.',reason:'Isolated candidate smoke'});
 const id=rec.items[0].id;
 assert.ok(id,'created synthetic memory');
 const scene=await op('memory_scene_create',{requestId:'rc1-scene-'+run,kind:'persistent',name:'RC1 Atlas '+run});
 await op('memory_scene_members',{id:scene.id,expectedStateRevision:scene.stateRevision,mode:'add',entryIds:[id]});
 const read=await op('memory_read',{id});assert.equal(read.freshness,'unverified');
 console.log('WRITE '+JSON.stringify({record:id,scene:scene.id,freshness:read.freshness}));
 let namedSceneHits=0,memoryHits=0;
 for(let i=0;i<6;i++){
  const query=i%2?'Atlas sandbox cache capacity':'RC1 Atlas '+run;
  const {data,ms}=await call(p+'context/search',{query,deadlineMs:5000,budgetTokens:1200,knowledgeBudgetTokens:0});
  console.log('RECALL '+JSON.stringify({i,ms,timings:data.timings,degraded:data.degraded,found:data.items?.some(x=>x.id===id),scenes:data.scenes?.length,budget:data.budget?.usedTokens}));
  if(data.scenes?.some(x=>x.id===scene.id))namedSceneHits++;
  if(data.items?.some(x=>x.id===id))memoryHits++;
  if(i===0)await new Promise(r=>setTimeout(r,2000));
 }
 assert.ok(namedSceneHits>0,'named scene must be recalled');
 assert.ok(memoryHits>0,'synthetic memory must be recalled at least once');
 console.log('PASS RC1 authenticated browser OAuth and synthetic management/recall; literal vs semantic retrieval still needs separate verification');
}finally{if(browser)await browser.close();await new Promise(r=>callbackServer.close(r));}
