import test from 'node:test';
import assert from 'node:assert/strict';
import {unified} from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type {JSONContent} from '@tiptap/core';
import {HELP_TOPICS,getHelp,listHelpResources} from '../src/help/index.js';
import {HELP_PAGES} from '../src/help/catalog.generated.js';
import {extractWikiReferences,parseWikiTarget} from '../src/wiki-syntax.js';
import {parseRmdVisual} from '../web/src/rmd-visual';
import {serializeRmdVisual} from '../web/src/rmd-serialize';
import {lexRmd} from '../web/src/rmd-lexer';
const examples=(doc:string)=>[
 ...[...doc.matchAll(/~~~~(?:markdown|rmd-example)\n([\s\S]*?)\n~~~~/g)].map(x=>x[1]!),
 ...[...doc.matchAll(/~~~markdown\n([\s\S]*?)\n~~~/g)].map(x=>x[1]!)
];
const parser=unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const flattened=(root:JSONContent):JSONContent[]=>[root,...(root.content??[]).flatMap(flattened)];

test('MCP help has compact English guides and an opt-in reference',()=>{
 assert.deepEqual(HELP_TOPICS,['overview','markdown','math','wiki','editing','versions','search','tasks','tags','lifecycle','backup','organization','rmd_reference']);
 const resources=listHelpResources();
 assert.equal(resources.length,14);
 assert.equal(resources[0].topic,'index');
 assert.match(resources[0].content,/math.*KaTeX/);
 assert.ok(resources[0].content.length<650);
 for(const topic of HELP_TOPICS){
  const page=getHelp(topic);
  assert.equal(page.uri,'recalloom://help/'+topic);
  assert.ok(page.content.startsWith('# '));
  if(topic!=='rmd_reference'){
   assert.ok(page.content.length<1000,topic);
   assert.doesNotMatch(page.content,/\p{Script=Han}/u);
  }
  assert.ok(page.summary.length>5);
  assert.ok(resources.some(r=>r.uri===page.uri&&r.content===page.content));
  assert.ok(parser.parse(page.content).children.length>=2,'invalid document: '+topic);
 }
});
test('published math help uses RMD Mark block and preserves a KaTeX formula',()=>{
 const math=HELP_PAGES.math.content;
 const blocks=examples(math);
 assert.ok(blocks.length>=3,'inline, display, and highlighted formula examples expected');
 const marked=blocks.find(x=>x.includes('::: mark\n')&&x.includes('$$'));
 assert.ok(marked,'missing canonical RMD block Mark example');
 const doc=parseRmdVisual(marked!);
 const mark=flattened(doc).find(x=>x.type==='richContainer'&&x.attrs?.kind==='mark');
 assert.ok(mark,JSON.stringify(doc));
 assert.ok(flattened(mark!).some(x=>x.type==='blockMath'),'display formula should remain a rich math node');
 const saved=serializeRmdVisual(doc);
 assert.ok(saved.includes('::: mark'),saved);
 assert.ok(saved.includes('$$'),saved);
 assert.equal(flattened(parseRmdVisual(saved)).filter(x=>x.type==='blockMath').length,1);
 const inline=blocks.find(x=>x.includes(':: mark $'));
 assert.ok(inline);
 const atom=flattened(parseRmdVisual(inline!)).find(x=>x.type==='inlineMath');
 assert.ok(atom?.marks?.some(m=>m.type==='rmdMark'),'inline math must be marked, not recolored');
});
test('Wiki help contains real canonical link and standalone embed syntax',()=>{
 const wiki=HELP_PAGES.wiki.content;
 const snippets=examples(wiki);
 assert.ok(snippets.length>=2);
 const all=snippets.flatMap(extractWikiReferences);
 assert.ok(all.filter(x=>x.kind==='link').length>=3,JSON.stringify(all));
 assert.ok(all.filter(x=>x.kind==='embed').length>=3,JSON.stringify(all));
 assert.ok(all.some(x=>x.kind==='embed'&&x.anchor==='important-block'),JSON.stringify(all));
 assert.equal(parseWikiTarget('只有名称'),null);
 assert.equal(extractWikiReferences('~~~md\n::: embed id:550e8400-e29b-41d4-a716-446655440000 :::\n~~~').length,0);
});
test('Markdown help documents complete RMD schema and visual constraints',()=>{
 const md=HELP_PAGES.markdown.content;
 for(const token of ['CommonMark/GFM','KaTeX',':: mark',':: highlight','::: embed','@ attrs','CriticMarkup','%%',':: badge'])
  assert.ok(md.includes(token),'missing RMD syntax: '+token);
 assert.ok(md.includes('文稿名称、路径和标签在文稿信息中设置'));
 assert.ok(md.includes('未识别或格式无效的片段会保留为原文'));
 assert.ok(parser.parse(md).children.some(x=>x.type==='code'),'no fenced examples');
});
test('help metadata exposes deterministic version/hash across tool and resources',()=>{
 const index=getHelp();
 assert.equal(index.schemaVersion,1);
 assert.match(index.helpVersion,/^1\.[a-f0-9]{12}$/);
 assert.match(index.contentHash,/^[a-f0-9]{64}$/);
 assert.ok(index.helpVersion.endsWith(index.contentHash.slice(0,12)));
 assert.ok(!index.content.includes(index.contentHash));
 for(const topic of HELP_TOPICS){
  const page=getHelp(topic);
  assert.equal(page.helpVersion,index.helpVersion);
  assert.equal(page.contentHash,index.contentHash);
  assert.equal(page.schemaVersion,index.schemaVersion);
 }
});
test('all published Mark/Highlight examples use one schema and preserve exact semantics',()=>{
 const blocks=examples(HELP_PAGES.markdown.content);
 const relevant=blocks.filter(x=>x.includes(':: mark')||x.includes(':: highlight'));
 assert.ok(relevant.length>0);
 for(const source of relevant){
  const lexical=lexRmd(source);
  assert.ok(lexical.some(x=>x.name==='mark'||x.name==='highlight'),'example has no valid mark token: '+source);
  const first=parseRmdVisual(source);
  const saved=serializeRmdVisual(first);
  const second=parseRmdVisual(saved);
  const types=(root:JSONContent)=>flattened(root).filter(x=>x.type==='richContainer')
   .map(x=>[x.attrs?.kind,x.attrs?.color]);
  assert.deepEqual(types(second),types(first),'container semantic drift in '+source);
  const markCount=(root:JSONContent)=>flattened(root).flatMap(x=>(x.marks??[]).map(m=>m.type));
  assert.deepEqual(markCount(second),markCount(first),'inline mark semantic drift in '+source);
 }
});
test('published Wiki document snippets use shared graph and visual RMD semantics',()=>{
 const snippets=examples(HELP_PAGES.wiki.content);
 const contents=snippets.filter(x=>x.includes('::: embed'));
 assert.ok(contents.length>=1);
 for(const source of contents){
  const serverEdges=extractWikiReferences(source).filter(x=>x.kind==='embed').length;
  const visual=flattened(parseRmdVisual(source)).filter(x=>x.type==='wikiEmbed').length;
  assert.equal(visual,serverEdges,'preview/editor/server disagree on embed counts');
 }
});
