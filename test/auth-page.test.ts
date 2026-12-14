import test from 'node:test';
import assert from 'node:assert/strict';
import { consentForm, consentPage, consentRedirect, page, consentPageSignature, OAUTH_CONSENT_VERSION } from '../src/auth-page.js';

test('OAuth consent CSP permits verified client redirect origin (including redirect after POST)', () => {
  const response=page('授权','<form method="post"></form>',200,'https://chatgpt.com');
  const csp=response.headers.get('content-security-policy')??'';
  assert.match(csp,/(?:^|;)\s*form-action 'self' https:\/\/chatgpt\.com(?:;|$)/);
  assert.doesNotMatch(csp,/form-action\s+self\b/);
  assert.match(csp,/frame-ancestors 'none'/);
  assert.equal(response.headers.get('cache-control'),'no-store');
});

test('OAuth consent only lists a normalized callback origin', () => {
  const response=page('授权','',200,'https://example.org/callback?x=1');
  const csp=response.headers.get('content-security-policy')??'';
  assert.match(csp,/form-action 'self' https:\/\/example\.org;/);
  assert.doesNotMatch(csp,/callback|x=1/);
});

test('OAuth failure page does not admit arbitrary external form destinations', () => {
  const response=page('授权错误','<p>错误</p>',400);
  const csp=response.headers.get('content-security-policy')??'';
  assert.match(csp,/(?:^|;)\s*form-action 'self'(?:;|$)/);
  assert.doesNotMatch(csp,/chatgpt\.com/);
});

test('OAuth consent form explicitly preserves original authorization query on POST', () => {
  const request=new Request('https://recalloom.example/authorize?response_type=code&client_id=test-client&scope=notes%3Aread%20notes%3Awrite');
  const html=consentForm(request,'ChatGPT','chatgpt.com','test-handle',['notes:read','notes:write']);
  assert.match(html,/<form method="post" action="\/authorize\?response_type=code&#38;client_id=test-client&#38;scope=notes%3Aread%20notes%3Awrite">/);
  assert.match(html,/name="handle" value="test-handle"/);
  // Every scope is an owner-controlled checkbox; the server enforces at least one read
  // and write-implies-read. Memory is offered but not preselected here.
  assert.match(html,/type="checkbox" name="scope" value="notes:read" checked/);
  assert.match(html,/type="checkbox" name="scope" value="notes:write" checked/);
  assert.match(html,/type="checkbox" name="scope" value="memory:read">/);
  assert.match(html,/type="checkbox" name="scope" value="memory:write">/);
  assert.doesNotMatch(html,/type="hidden" name="scope"/);
});

test('OAuth consent sanitizes client-supplied display fields on retry', () => {
  const request=new Request('https://recalloom.example/authorize?state=ok');
  const html=consentForm(request,'<script>alert(1)</script>','chatgpt.com','handle',['notes:read'],'Bad <secret>');
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/&#60;script&#62;/);
  assert.match(html,/Bad &#60;secret&#62;/);
  assert.match(html,/role="alert"/);
  assert.match(html,/type="checkbox" name="scope" value="notes:write">/);
  assert.doesNotMatch(html,/value="notes:write" checked/);
});

test('OAuth page escapes untrusted title', async () => {
  const response=page('<script>alert(1)</script>','OK');
  const html=await response.text();
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/&#60;script&#62;/);
});

test('consent shell embeds inert escaped data and permits only self-hosted scripts',async()=>{
 const assets={fetch:async()=>new Response('<html><div id="oauth-consent-placeholder"></div><script src="/assets/oauth.js"></script></html>')} as unknown as Fetcher;
 const response=await consentPage(new Request('https://example.org/authorize?state=x'),assets,{
  clientName:'<script>alert(1)</script>',redirectHost:'client.example',handle:'handle',scopes:['notes:read'],signature:'sig'
 },200,'https://client.example/cb');
 const html=await response.text();
 assert.equal(response.status,200);
 assert.match(html,/data-consent=/);
 assert.doesNotMatch(html,/<script>alert/);
 assert.match(html,/name="consentSignature" value="sig"/);
 assert.match(response.headers.get('content-security-policy')??'',/script-src 'self' 'wasm-unsafe-eval'/);
 assert.equal(response.headers.get('referrer-policy'),'same-origin');
 assert.equal(response.headers.get('cache-control'),'no-store');
});

test('browser consent starts a new document navigation with the SDK destination and no referrer',async()=>{
 const headers=new Headers({'location':'https://oauth-redirect.example/r/test?code=fixture&state=demo','set-cookie':'consent=; Max-Age=0'});
 const r=consentRedirect(headers,true),html=await r.text();
 assert.equal(r.status,200);
 assert.equal(r.headers.get('location'),null);
 assert.equal(r.headers.get('set-cookie'),'consent=; Max-Age=0');
 assert.equal(r.headers.get('referrer-policy'),'no-referrer');
 assert.match(r.headers.get('content-security-policy')??'',/form-action 'none'/);
 assert.match(html,/http-equiv="refresh"/);
 assert.match(html,/code=fixture&#38;state=demo/);
 assert.equal(consentRedirect(headers,false).status,302);
});

import {webHmacHex} from '../src/web-keys.js';

test('consent form signature binds the displayed privilege contract; stale pre-V2 forms fail closed',async()=>{
 const request=new Request('https://recalloom.example/authorize?state=fixture&scope=memory%3Awrite');
 const handle='fixture-consent',key='local-synthetic-test-key';
 const url=new URL(request.url);
 const legacy=await webHmacHex(key,'proof',JSON.stringify(['oauth-consent-page',handle,url.pathname+url.search]));
 const signed=await consentPageSignature(request,key,handle);
 assert.equal(OAUTH_CONSENT_VERSION,2);
 assert.notEqual(signed,legacy);
 assert.equal(signed,await consentPageSignature(new Request(request.url,{method:'POST'}),key,handle));
 assert.notEqual(signed,await consentPageSignature(request,key,'different-handle'));
 assert.notEqual(signed,await consentPageSignature(new Request(request.url+'&state=changed'),key,handle));
});
