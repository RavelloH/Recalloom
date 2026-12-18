/** Direct short record URLs resolve to the canonical editor route. */
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {existsSync} from 'node:fs';
import {readLocalAuthVars} from './local-auth-config.mjs';

const bin=[process.env.RECALLOOM_BROWSER_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(path=>path&&existsSync(path));
const line=existsSync('.dev.vars')?readLocalAuthVars().split(/\r?\n/).find(x=>/^\s*MCP_AUTH_SECRET\s*=/.test(x)):undefined;
const secret=process.env.RECALLOOM_TEST_SECRET||line?.slice(line.indexOf('=')+1).trim().replace(/^["']|["']$/g,'');
assert.ok(bin&&secret,'A local browser and test secret are required');
const base=process.env.RECALLOOM_TEST_BASE||'http://127.0.0.1:8897';
const browser=await chromium.launch({headless:true,executablePath:bin});
try{
 const page=await browser.newPage();
 await page.goto(base+'/login');
 await page.getByPlaceholder('输入授权密钥').fill(secret);
 await page.getByRole('button',{name:'登录',exact:true}).click();
 await page.waitForURL(base+'/',{timeout:120000});
 const record=await page.evaluate(async()=>{
  const response=await fetch('/api/records',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Short URL E2E '+Date.now()+'.md',content:'# Short URL\n\nCanonical record body'})});
  if(!response.ok)throw Error('create record: '+response.status);
  return response.json();
 });
 const path='/records/'+record.id;
 await page.goto(base+'/records/'+record.id.slice(0,8)+'?mode=source#short-url');
 await page.waitForURL(url=>url.pathname===path&&url.searchParams.get('mode')==='source'&&url.hash==='#short-url');
 await page.getByRole('heading',{level:1}).filter({hasText:'Short URL E2E'}).waitFor();
 await page.locator('.cm-editor').waitFor();
 await page.goto(base+'/records/'+record.id.slice(0,13).toUpperCase());
 await page.waitForURL(url=>url.pathname===path);
 await page.locator('.tiptap').getByText('Canonical record body',{exact:true}).waitFor();
 console.log('Short record URLs: canonical route, search/hash and both editor modes passed');
}finally{await browser.close();}
