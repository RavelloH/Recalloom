import assert from 'node:assert/strict';
import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {join} from 'node:path';

const dist='dist/web';
assert.ok(existsSync(join(dist,'index.html')),'Build first: pnpm build:web');
const html=readFileSync(join(dist,'index.html'),'utf8');
const scripts=[...html.matchAll(/<script\b[^>]*\bsrc=["']\/?(assets\/[^"']+\.js)["']/g)].map(match=>match[1]);
assert.equal(scripts.length,1,'Unexpected entry script count; update bundle audit');
const initialHtmlPreloads=[...html.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*href=["']([^"']+)/g)].map(m=>m[1]);
const initialJs=[...new Set([...scripts,...initialHtmlPreloads.map(p=>p.replace(/^\//,''))])];
const initialBuffers=initialJs.map(p=>readFileSync(join(dist,p)));
const rawBytes=initialBuffers.reduce((sum,b)=>sum+b.length,0);
const gzipBytes=initialBuffers.reduce((sum,b)=>sum+gzipSync(b,{level:9}).length,0);
const maxEntryGzip=250*1024;
assert.ok(gzipBytes<=maxEntryGzip,'Initial JS including preloads exceeds budget: '+gzipBytes);
const assets=readdirSync(join(dist,'assets'));
const initialCss=[...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']\/?(assets\/[^"']+\.css)["']/g)].map(m=>m[1]);
assert.ok(initialCss.length>0,'Missing initial stylesheet');
const cssBuffers=initialCss.map(p=>readFileSync(join(dist,p)));
const baseCss=Buffer.concat(cssBuffers);
const maxCssGzip=66*1024;
const cssGzip=cssBuffers.reduce((sum,b)=>sum+gzipSync(b,{level:9}).length,0);
// A shared CSS entry plus app-only CSS may have separate gzip dictionaries.
// Keep the original aggregate content ceiling, with a bounded transport overhead.
assert.ok(gzipSync(baseCss,{level:9}).length<=maxCssGzip,'Combined initial CSS exceeds original budget');
assert.ok(cssGzip<=maxCssGzip+256,'Initial CSS transfer exceeds split compression allowance');
// Shared layout CSS can legitimately reference a feature container; these
// selectors identify styles owned exclusively by deferred feature modules.
for(const selector of [
 '.graph-workspace',
 '.relation-panel',
 '.record-layout',
 '.bubble-menu-inner .toolbar-highlight',
 '.markdown-preview ul.contains-task-list',
 '.collection-preview'
]){
 assert.ok(!baseCss.toString('utf8').includes(selector),'Lazy feature styles leaked into app-wide CSS: '+selector);
 assert.ok(assets.some(name=>name.endsWith('.css')&&!initialCss.includes('assets/'+name)&&
  readFileSync(join(dist,'assets',name),'utf8').includes(selector)),'Missing deferred feature style: '+selector);
}
const deferred=['login','home','library','archive','record','tasks','search','activity','settings','collections','command-palette','motion-primitives','overlayscrollbars','visual-editor'];
for(const name of deferred){
 assert.ok(assets.some(asset=>asset.startsWith(name+'-')&&asset.endsWith('.js')),
  'Expected an independent, on-demand '+name+' chunk');
}
assert.ok(!initialHtmlPreloads.some(link=>deferred.some(name=>link.includes('/'+name+'-'))),
 'An on-demand feature has been added back to HTML modulepreload');
const format=bytes=>(bytes/1024).toFixed(1)+' KiB';
console.log('Initial JS budget PASS:',scripts[0],format(rawBytes),'raw,',format(gzipBytes),'gzip; limit',format(maxEntryGzip));
console.log('Initial CSS budget PASS:',initialCss.join(', '),format(cssGzip),'gzip; limit',format(maxCssGzip),'| graph, relation, record and editor/RMD styles deferred');
console.log('Deferred chunks verified:',deferred.join(', '),'| HTML modulepreloads:',initialHtmlPreloads.length);

const consent=readFileSync(join(dist,'oauth-consent.html'),'utf8');
assert.ok(consent.includes('oauth-consent-placeholder'),'Consent shell marker missing');
const consentJs=[...new Set([...consent.matchAll(/(?:src|href)=["']\/?(assets\/[^"']+\.js)["']/g)].map(m=>m[1]))];
const consentGzip=consentJs.reduce((sum,p)=>sum+gzipSync(readFileSync(join(dist,p)),{level:9}).length,0);
assert.ok(consentGzip<=maxEntryGzip,'Consent entry exceeds JS budget');
assert.ok(!consentJs.some(p=>deferred.some(name=>p.includes('/'+name+'-'))),'Consent must not load application features');
console.log('Consent JS budget PASS:',format(consentGzip),'gzip');
