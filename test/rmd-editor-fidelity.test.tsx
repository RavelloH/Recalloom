import assert from 'node:assert/strict';
import {describe,it} from 'node:test';
import {getSchema} from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import {QueryClient} from '@tanstack/react-query';
import {parseRmdVisual} from '../web/src/rmd-visual';
import {serializeRmdVisual} from '../web/src/rmd-serialize';
import {RichImage} from '../web/src/tiptap/rich-image';
import {MarkdownCode} from '../web/src/tiptap/markdown-code';
import {InlineImage} from '../web/src/tiptap/inline-image';
import {TableWithMarkdown,TableCellWithMarkdown,TableHeaderWithMarkdown,TableRowWithMarkdown} from '../web/src/tiptap/table-with-markdown';
import {loadRecord,recordQuery} from '../web/src/queries';

const schema=getSchema([StarterKit.configure({code:false}),MarkdownCode,RichImage,InlineImage,TableWithMarkdown,TableRowWithMarkdown,TableHeaderWithMarkdown,TableCellWithMarkdown]);
const save=(source:string)=>serializeRmdVisual(parseRmdVisual(source));
/** Saving must preserve the source, and the parsed document must fit the editor schema. */
const exact=(source:string)=>{
 schema.nodeFromJSON(parseRmdVisual(source)).check();
 assert.equal(save(source),source);
};

describe('visual editor save fidelity',()=>{
 it('keeps images that share a block with other content',()=>{
  exact('前文 ![a](a.png) 后文');
  exact('![a](a.png)\n![b](b.png "标题")');
  exact('- 项 ![a](a.png)');
  exact('| 图 |\n| --- |\n| ![a](a.png) |');
  exact('[![badge](b.png)](https://example.com)');
  exact('**粗 ![a](a.png)**');
 });
 it('keeps a lone or captioned image inside a list item',()=>{
  exact('- ![a](a.png)');
  exact('- ![a](a.png) @ attrs fig-a | caption=图 @');
 });
 it('wraps a mark once around several inline nodes',()=>{
  exact('**用 `npm` 安装**');
  exact('**a *b* c**');
  exact('**看[链接](https://example.com)这里**');
  exact('[a **b** c](https://example.com)');
  exact('~~**a** b~~');
 });
 it('writes a line break inside a table cell or heading as <br>',()=>{
  exact('| A | B |\n| --- | --- |\n| x<br>y | z |');
  exact('## x<br>y');
 });
 it('does not turn escaped text into HTML or cut code spans',()=>{
  exact('&lt;div> 与 a < b');
  exact('&amp;lt; 与 A & B');
  exact('``a ` b``');
  exact('`` `x` ``');
 });
});

describe('record loader',()=>{
 it('refreshes a cached record before the editor pins its base',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:15_000}}});
  const original=globalThis.fetch;
  client.setQueryData(recordQuery('r1').queryKey,{id:'r1',revision:1} as never);
  try{
   globalThis.fetch=async()=>Response.json({id:'r1',revision:2});
   assert.equal((await loadRecord(client,'r1'))?.revision,2);
   globalThis.fetch=async()=>{throw new TypeError('offline');};
   assert.equal((await loadRecord(client,'r1'))?.revision,2);
  }finally{globalThis.fetch=original;client.clear();}
 });
});
