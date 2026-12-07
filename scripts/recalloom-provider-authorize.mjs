#!/usr/bin/env node
/* One-time OAuth authorization for the Recalloom Hermes memory provider.
 * Registers a public PKCE client (DCR), opens the consent page on your workstation
 * (preselecting notes:read + notes:write + memory:read + memory:write; any of them can be
 * unchecked there), receives the code on a loopback callback, and writes the client ID
 * and refresh token to a 0600 file. Pass --read-only-knowledge to request knowledge
 * reading without writing. Existing tokens never gain scopes: re-run this to change them.
 * Nothing secret is printed. Copy the values into the Hermes profile's .env as
 * RECALLOOM_BASE_URL, RECALLOOM_CLIENT_ID and RECALLOOM_REFRESH_TOKEN.
 *   node scripts/recalloom-provider-authorize.mjs https://your-recalloom.example [out.json]
 */
import http from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {writeFileSync,chmodSync} from 'node:fs';
import {spawn} from 'node:child_process';

const readOnlyKnowledge=process.argv.includes('--read-only-knowledge');
const args=process.argv.slice(2).filter(a=>a!=='--read-only-knowledge');
const base=(args[0]??'').replace(/\/$/,'');
const out=args[1]??'recalloom-provider-credentials.json';
if(!/^https?:\/\//.test(base)){console.error('usage: node scripts/recalloom-provider-authorize.mjs <recalloom-url> [out.json] [--read-only-knowledge]');process.exit(2);}
const scope=process.env.RECALLOOM_PROVIDER_SCOPE??(readOnlyKnowledge?'notes:read memory:read memory:write':'notes:read notes:write memory:read memory:write');
const verifier=randomBytes(32).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url'),state=randomBytes(16).toString('hex');

const server=http.createServer();
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const redirect=`http://127.0.0.1:${server.address().port}/callback`;
const reg=await fetch(base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
 client_name:'Hermes Recalloom memory provider',redirect_uris:[redirect],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})});
if(!reg.ok){console.error('Client registration failed:',reg.status);process.exit(1);}
const {client_id:clientId}=await reg.json();
const url=new URL(base+'/authorize');
for(const [k,v] of Object.entries({client_id:clientId,redirect_uri:redirect,response_type:'code',scope,resource:base+'/mcp',code_challenge:challenge,code_challenge_method:'S256',state}))url.searchParams.set(k,v);
console.log('Open this URL to approve (the Memory Provider preset is preselected):\n'+url.href);
const opener=process.platform==='win32'?['cmd',['/c','start','',url.href]]:process.platform==='darwin'?['open',[url.href]]:['xdg-open',[url.href]];
try{spawn(opener[0],opener[1],{stdio:'ignore',detached:true}).unref();}catch{}

const code=await new Promise((resolve,reject)=>{
 const timer=setTimeout(()=>reject(Error('Timed out waiting for approval')),10*60_000);
 server.on('request',(req,res)=>{
  const u=new URL(req.url??'/',redirect);
  if(u.pathname!=='/callback'){res.writeHead(404).end();return;}
  const ok=u.searchParams.get('state')===state&&u.searchParams.get('code');
  res.writeHead(200,{'content-type':'text/plain; charset=utf-8'}).end(ok?'Authorized. You can close this tab.':'Authorization failed or was denied.');
  clearTimeout(timer);ok?resolve(u.searchParams.get('code')):reject(Error(u.searchParams.get('error')??'state mismatch'));
 });
}).finally(()=>server.close());
const token=await fetch(base+'/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
 body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,redirect_uri:redirect,code,code_verifier:verifier,resource:base+'/mcp'})});
if(!token.ok){console.error('Token exchange failed:',token.status);process.exit(1);}
const data=await token.json();
writeFileSync(out,JSON.stringify({RECALLOOM_BASE_URL:base,RECALLOOM_CLIENT_ID:clientId,RECALLOOM_REFRESH_TOKEN:data.refresh_token,scope:data.scope},null,1)+'\n',{mode:0o600});
try{chmodSync(out,0o600);}catch{}
console.log(`Granted scope: ${data.scope}\nCredentials written to ${out} (mode 0600). Move them into the Hermes profile .env and delete this file.`);
