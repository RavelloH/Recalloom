import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createServer} from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {chromium} from 'playwright-core';
import {readLocalAuthVars} from './local-auth-config.mjs';

const base=process.env.RECALLOOM_TEST_BASE;
assert.match(base??'',/^http:\/\/127\.0\.0\.1:\d+$/,'isolated loopback Worker only');
const raw=readLocalAuthVars().split(/\r?\n/).find(line=>/^\s*MCP_AUTH_SECRET\s*=/.test(line));
const secret=process.env.RECALLOOM_TEST_SECRET??raw?.slice(raw.indexOf('=')+1).trim().replace(/^["']|["']$/g,'');
assert.ok(secret,'Local test key required');
const browserPath=[process.env.RECALLOOM_BROWSER_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(file=>file&&existsSync(file));
assert.ok(browserPath,'Chromium/Edge required');
const finalServer=createServer((_req,res)=>{res.writeHead(200,{'content-type':'text/plain'});res.end('Cross-origin final callback');});
await new Promise((resolve,reject)=>{finalServer.once('error',reject);finalServer.listen(0,'127.0.0.1',resolve);});
finalServer.unref();
const finalOrigin='http://127.0.0.1:'+finalServer.address().port;
let chainCode=null;
const callbackServer=createServer((req,res)=>{
 const u=new URL(req.url,'http://127.0.0.1');
 if(u.pathname==='/oauth/chain'){chainCode=u.searchParams.get('code');res.writeHead(302,{location:finalOrigin+'/done'});res.end();return;}
 res.writeHead(200,{'content-type':'text/plain','cache-control':'no-store'});res.end('OAuth test callback');
});
await new Promise((resolve,reject)=>{callbackServer.once('error',reject);callbackServer.listen(0,'127.0.0.1',resolve);});
callbackServer.unref();
const callback='http://127.0.0.1:'+callbackServer.address().port+'/oauth/callback';
const verifier=randomBytes(32).toString('base64url');
const register=await fetch(base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'Recalloom consent browser test',redirect_uris:[callback,callback.replace('/callback','/chain')],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})});
assert.equal(register.status,201);
const client=await register.json();
const url=new URL('/authorize',base);
for(const [k,v] of Object.entries({client_id:client.client_id,redirect_uri:callback,response_type:'code',scope:'notes:read',resource:base+'/mcp',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',state:'browser-consent'}))url.searchParams.set(k,v);
const browser=await chromium.launch({executablePath:browserPath,headless:true,args:['--no-first-run','--disable-extensions']});
try{
 const context=await browser.newContext({viewport:{width:390,height:844},colorScheme:'dark'});
 const page=await context.newPage();page.setDefaultTimeout(30000);
 const errors=[],requests=[];
 page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.request().method()==='POST'&&new URL(r.url()).pathname==='/authorize')console.log('Consent POST',r.status(),'origin',r.request().headers().origin??'missing');});page.on('request',r=>requests.push(new URL(r.url()).pathname));
 await page.goto(url.href);
 await page.getByRole('heading',{name:'授权 Recalloom',exact:true}).waitFor();
 // Layout is part of the contract: all four presets, the scope groups and the
 // actions stay within the viewport, even for a narrow mobile screen.
 for(const width of [320,390,1365]){
  await page.setViewportSize({width,height:width===320?568:900});
  const layout=await page.evaluate(()=>{
   const panel=document.querySelector('.consent-panel').getBoundingClientRect();
   const presets=[...document.querySelectorAll('.consent-presets button')].map(e=>e.getBoundingClientRect());
   return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,top:panel.top,left:panel.left,right:panel.right,
    hidden:getComputedStyle(document.getElementById('oauth-data')).display,
    presetCount:presets.length,gap:presets[1].left-presets[0].right,rows:presets[2].top>presets[0].top};
  });
  assert.ok(layout.scrollWidth<=width+1&&layout.left>=0&&layout.right<=width&&layout.top>=0,JSON.stringify(layout));
  assert.equal(layout.hidden,'none');
  assert.equal(layout.presetCount,4);
  assert.ok(layout.gap>=7&&layout.rows,JSON.stringify(layout));
 }
 await page.setViewportSize({width:390,height:844});
 const write=page.getByRole('checkbox',{name:'写入知识库',exact:true});
 assert.equal(await write.isChecked(),true);
 await write.uncheck();
 await page.getByPlaceholder('输入授权密钥').fill(secret);
 await page.getByRole('button',{name:'授权访问',exact:true}).click();
 try{await page.waitForURL(u=>u.origin===new URL(callback).origin,{timeout:20000});}catch(e){console.log('Consent visible result',await page.locator('body').innerText());console.log('Browser errors',errors);throw e;}
 const code=new URL(page.url()).searchParams.get('code');assert.ok(code,'native form redirects with code');
 const token=await fetch(base+'/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,redirect_uri:callback,code,code_verifier:verifier,resource:base+'/mcp'})});
 assert.equal(token.status,200);
 assert.equal((await token.json()).scope,'notes:read');
 assert.ok(requests.some(p=>p.endsWith('/challenge')&&p.includes('/oauth-cap/')),'real Cap challenge requested');
 assert.ok(requests.some(p=>p.endsWith('/redeem')&&p.includes('/oauth-cap/')),'real Cap proof redeemed');
 assert.ok(!requests.some(p=>/\/assets\/(record|visual-editor|library|home)-/.test(p)),'OAuth does not load editor or knowledge views');
 assert.equal(errors.length,0,JSON.stringify(errors));
 const denial=await context.newPage();
 await denial.goto(url.href);
 await denial.getByRole('button',{name:'拒绝',exact:true}).click();
 await denial.waitForURL(u=>u.origin===new URL(callback).origin);
 assert.equal(new URL(denial.url()).searchParams.get('error'),'access_denied');
 const chained=await context.newPage(),chainUrl=new URL(url),chainCallback=callback.replace('/callback','/chain');
 chainUrl.searchParams.set('redirect_uri',chainCallback);chainUrl.searchParams.set('state','chain-test');
 await chained.goto(chainUrl.href);
 await chained.getByPlaceholder('输入授权密钥').fill(secret);
 await chained.getByRole('button',{name:'授权访问',exact:true}).click();
 await chained.waitForURL(u=>u.origin===finalOrigin,{timeout:30000});
 assert.ok(chainCode,'registered callback received authorization code before cross-origin redirect');
 const chainToken=await fetch(base+'/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,redirect_uri:chainCallback,code:chainCode,code_verifier:verifier,resource:base+'/mcp'})});
 assert.equal(chainToken.status,200);
 console.log('PASS actual browser mobile dark OAuth, Cap, read-only scope, denial and cross-origin callback redirect chain');
}finally{await browser.close();await new Promise(resolve=>callbackServer.close(resolve));await new Promise(resolve=>finalServer.close(resolve));}
