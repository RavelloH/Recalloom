import assert from 'node:assert/strict';
import {launchTestBrowser,testOrigin} from './local-browser.mjs';

const secret=process.env.RECALLOOM_TEST_SECRET;
assert.ok(secret,'Run with the ephemeral-auth test harness');
const browser=await launchTestBrowser();
try{
  const page=await browser.newPage({viewport:{width:1100,height:850}});
  await page.goto(testOrigin+'/login');
  await page.getByPlaceholder('输入授权密钥').fill(secret);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.waitForURL(testOrigin+'/',{timeout:90000});
  const content=['# Equipment', '', '## First station','Relay marker uses the orange lever.',
    '', ...Array.from({length:55},(_,i)=>'Box '+i+' was placed in the triangular cabinet.\n'),
    '## Second station','Relay marker uses the blue lever.'].join('\n');
  const record=await page.evaluate(async body=>{
    const response=await fetch('/api/records',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({name:'Passage test.md',content:body})});
    if(!response.ok)throw Error('fixture write '+response.status);
    return await response.json();
  },content);
  const searchResponse=()=>page.waitForResponse(response=>new URL(response.url()).pathname==='/api/search');
  const initialSearch=searchResponse();
  await page.goto(testOrigin+'/search?q=Relay+marker&mode=literal');
  const initial=await initialSearch;
  const initialParams=new URL(initial.url()).searchParams;
  assert.equal(initialParams.has('limit'),false,'full Web search omits the limit');
  assert.equal(initialParams.get('granularity'),'grouped');
  assert.equal((await initial.json()).appliedLimit,10);
  const firstGroup=page.getByRole('region',{name:'Passage test.md'});
  await firstGroup.getByText('First station',{exact:true}).first().waitFor();
  assert.equal(await firstGroup.locator('a.search-result').count(),2);
  await firstGroup.locator('.search-highlight').first().waitFor({state:'visible'});
  const granularity=page.getByRole('radiogroup',{name:'结果视图'});
  await granularity.getByRole('radio',{name:'片段',exact:true}).click();
  await page.waitForURL(url=>url.searchParams.get('granularity')==='passage');
  await page.getByText('2 个片段',{exact:true}).waitFor();
  assert.equal(await page.locator('a.search-result').count(),2);
  await granularity.getByRole('radio',{name:'文档',exact:true}).click();
  await page.getByText('1 篇文档',{exact:true}).waitFor();
  assert.equal(await page.locator('a.search-result').count(),1);
  await granularity.getByRole('radio',{name:'按文档分组',exact:true}).click();
  await firstGroup.locator('a.search-result').last().click();
  await page.waitForURL(url=>url.pathname==='/records/'+record.id && url.searchParams.has('evidence'));
  const pinned=page.getByRole('region',{name:'搜索命中的原文'});
  await pinned.getByText(/Relay marker uses the blue lever/).waitFor();
  assert.match(await pinned.innerText(),/修订 1/);
  assert.doesNotMatch(await pinned.innerText(),/orange lever/);
  await page.goto(testOrigin+'/settings/indexing');
  const defaultLimit=page.getByRole('textbox',{name:'默认结果数量'});
  const maxLimit=page.getByRole('textbox',{name:'单次最大结果数量'});
  const save=page.getByRole('button',{name:'保存搜索设置'});
  await defaultLimit.waitFor();
  assert.equal(await defaultLimit.inputValue(),'10');
  assert.equal(await maxLimit.inputValue(),'10');
  await defaultLimit.fill('15');
  assert.equal(await save.isDisabled(),true);
  await maxLimit.fill('30');
  await save.click();
  await page.getByText('已保存。默认 15 条，最多 30 条。',{exact:true}).waitFor();
  await page.reload();
  await defaultLimit.waitFor();
  assert.equal(await defaultLimit.inputValue(),'15');
  assert.equal(await maxLimit.inputValue(),'30');
  const changedSearch=searchResponse();
  await page.goto(testOrigin+'/search?q=Relay+marker&mode=literal');
  assert.equal((await (await changedSearch).json()).appliedLimit,15);
  await page.goto(testOrigin+'/settings/indexing');
  await defaultLimit.fill('10');
  await maxLimit.fill('10');
  await save.click();
  await page.getByText('已保存。默认 10 条，最多 10 条。',{exact:true}).waitFor();
  console.log('PASS: grouped, passages, document compatibility, highlights and revision-pinned source navigation');
}finally{await browser.close();}
