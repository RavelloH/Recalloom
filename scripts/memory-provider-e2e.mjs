import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {generateChallenge} from 'capjs-core';
import {readLocalAuthVars} from './local-auth-config.mjs';

/* Hermes provider against a real isolated Worker (run via run-editor-e2e.mjs): obtains a
 * Provider-preset OAuth grant through the real consent flow, then runs the Python
 * provider (integrations/hermes) with a scripted curator model. Synthetic data only. */
const base=process.env.RECALLOOM_TEST_BASE||'http://127.0.0.1:8897';
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(base).hostname),'isolated local Worker only');
const raw=readLocalAuthVars().split(/\r?\n/).find(line=>/^\s*MCP_AUTH_SECRET\s*=/.test(line));
const secret=process.env.RECALLOOM_TEST_SECRET??raw?.slice(raw.indexOf('=')+1).trim().replace(/^["']|["']$/g,'');
const callback='http://127.0.0.1:7366/callback',verifier=randomBytes(32).toString('base64url');
const call=async(path,init={})=>{const r=await fetch(new URL(path,base),{redirect:'manual',...init});const t=await r.text();let d;try{d=JSON.parse(t);}catch{d=t;}return {status:r.status,headers:r.headers,data:d,body:t};};
async function capProof(handle){
 const key=createHmac('sha256',secret).update('recalloom:web:v1:cap').digest('hex');
 const c=await generateChallenge(key,{scope:'recalloom:oauth-consent:'+createHash('sha256').update(handle).digest('hex'),format:2,protocols:['sha256-pow'],challengeCount:1,challengeDifficulty:1});
 const ch=c.challenges[0].payload;let nonce=0;while(!createHash('sha256').update(ch.salt+nonce).digest('hex').startsWith(ch.target))nonce++;
 const r=await call('/api/auth/oauth-cap/'+handle+'/redeem',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({token:c.token,solutions:[{nonce}]})});
 assert.equal(r.status,200);return r.data.token;
}
const dcr=await call('/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'Hermes provider E2E',redirect_uris:[callback],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})});
assert.equal(dcr.status,201);
const url=new URL('/authorize',base);
for(const [k,v] of Object.entries({client_id:dcr.data.client_id,redirect_uri:callback,response_type:'code',scope:'notes:read notes:write memory:read memory:write',resource:base+'/mcp',
 code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',state:'provider-e2e'}))url.searchParams.set(k,v);
const consent=await call(url.pathname+url.search);assert.equal(consent.status,200);
const handle=/name="handle" value="([^"]+)"/.exec(consent.body)[1],signature=/name="consentSignature" value="([^"]+)"/.exec(consent.body)[1];
const approved=await call(url.pathname+url.search,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',cookie:(consent.headers.get('set-cookie')??'').split(';')[0],origin:base},
 body:new URLSearchParams([['handle',handle],['consentSignature',signature],['capToken',await capProof(handle)],['secret',secret],['decision','approve'],['scope','notes:read'],['scope','notes:write'],['scope','memory:read'],['scope','memory:write']])});
assert.equal(approved.status,302,approved.body.slice(0,300));
const code=new URL(approved.headers.get('location')).searchParams.get('code');
const token=await call('/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
 body:new URLSearchParams({grant_type:'authorization_code',client_id:dcr.data.client_id,redirect_uri:callback,code,code_verifier:verifier,resource:base+'/mcp'})});
assert.equal(token.status,200);assert.equal(token.data.scope,'notes:read notes:write memory:read memory:write');
const python=process.env.PYTHON??(process.platform==='win32'?'python':'python3');
const run=spawnSync(python,['integrations/hermes/tests/provider_live_e2e.py'],{encoding:'utf8',
 env:{...process.env,RECALLOOM_BASE_URL:base,RECALLOOM_CLIENT_ID:dcr.data.client_id,RECALLOOM_REFRESH_TOKEN:token.data.refresh_token,RECALLOOM_TIME_ZONE:'Asia/Shanghai',PYTHONIOENCODING:'utf-8'}});
process.stdout.write(run.stdout);process.stderr.write(run.stderr);
assert.equal(run.status,0,'Python provider live E2E failed');
