import {readLocalAuthVars} from './local-auth-config.mjs';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {existsSync} from 'node:fs';
const url=process.env.RECALLOOM_TEST_BASE||'http://127.0.0.1:8897';
const secretLine=existsSync('.dev.vars')?readLocalAuthVars().split(/\r?\n/).find(line=>/^\s*MCP_AUTH_SECRET\s*=/.test(line)):undefined;
const localSecret=secretLine?.slice(secretLine.indexOf('=')+1).trim().replace(/^["']|["']$/g,'')??'';
const secret=process.env.RECALLOOM_TEST_SECRET||localSecret;
if(!secret)throw Error('Set RECALLOOM_TEST_SECRET or provide MCP_AUTH_SECRET in local .dev.vars');
const browserPath=[process.env.RECALLOOM_BROWSER_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(path=>path&&existsSync(path));
if(!browserPath)throw Error('Install Edge/Chrome or set RECALLOOM_BROWSER_PATH for browser E2E tests.');
async function chooseOption(page,label,value){
 await page.getByRole('combobox',{name:label}).click();
 await page.getByRole('option',{name:value,exact:true}).click();
}
const browser=await chromium.launch({executablePath:browserPath,headless:true,args:['--no-first-run','--disable-extensions']});
const context=await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:1});
const page=await context.newPage();const faults=[];
page.on('pageerror',e=>faults.push('pageerror:'+e.message));
// Isolated local Workers do not provide Workers AI; smart search deliberately
// retries with keyword search. Record HTTP failures separately from console
// resource messages so only that known optional backend is excluded.
page.on('console',m=>{if(m.type()==='error'&&!/401 \(Unauthorized\)|Failed to load resource/.test(m.text()))faults.push('console:'+m.text());});
page.on('response',response=>{
 const requestUrl=new URL(response.url());
 const localAiUnavailable=requestUrl.pathname==='/api/search'&&requestUrl.searchParams.get('mode')==='auto';
 if(response.status()>=500&&!localAiUnavailable)faults.push('response:'+response.status()+' '+requestUrl.pathname);
});
try{
 await page.goto(url+'/library',{waitUntil:'networkidle'});
 await page.waitForURL('**/login',{timeout:15000});
 await page.getByPlaceholder('输入授权密钥').fill(secret);
 await page.getByRole('button',{name:'登录',exact:true}).click();
 await page.waitForURL(url+'/',{timeout:120000});
 await page.getByRole('heading',{name:'概览'}).waitFor({timeout:18000});
 // Routing is immediate; only the new page receives a short enter animation.
 // Observe route phases *before* Playwright click(): the click action can
 // resolve after the short enter animation has already finished.
 await page.evaluate(()=>{
  const phases=[document.querySelector('.page-transition')?.getAttribute('data-phase')];
  const watch=new MutationObserver(records=>{
   for(const item of records)if(item.type==='attributes'&&item.attributeName==='data-phase'){
    phases.push(item.target.getAttribute('data-phase'));
   }
  });
  watch.observe(document.body,{subtree:true,attributes:true,attributeFilter:['data-phase']});
  window.__routePhaseProbe={phases,watch};
 });
 const legacyEntrance=await page.evaluate(()=>typeof document.startViewTransition!=='function'&&!matchMedia('(prefers-reduced-motion: reduce)').matches);
 await page.locator('.sidebar .nav-link',{hasText:'任务'}).click();
 const phases=new Set(await page.evaluate(()=>{
  const probe=window.__routePhaseProbe;
  probe?.watch.disconnect();
  delete window.__routePhaseProbe;
  return probe?.phases??[];
 }));
 assert.ok(phases.has(legacyEntrance?'enter':'idle')&&!phases.has('exit'),
  'route uses native/reduced-motion idle or legacy entrance without exit animation: '+[...phases]);
 await page.getByRole('heading',{name:'任务',level:1}).waitFor();
 await page.locator('.sidebar .nav-link',{hasText:'概览'}).click();
 await page.getByRole('heading',{name:'概览'}).waitFor();
 await page.waitForFunction(()=>document.querySelector('.page-transition')?.dataset.phase==='idle');
 const recentModes=page.getByRole('region',{name:'最近访问与更新'}).getByRole('radiogroup',{name:'最近记录分类'});
 assert.equal(await recentModes.count(),1,'home leads with recent pages and their shared mode selector');
 assert.equal(await recentModes.getByRole('radio',{name:'最近访问',exact:true}).getAttribute('aria-checked'),'true','recent visits are selected initially');
 assert.equal(await page.locator('.stat-card').count(),0,'no large nested navigation cards');
 assert.equal(await page.locator('.page-transition').evaluate(el=>getComputedStyle(el).transform),'none','settled page has no transform');
 await page.keyboard.press('Control+k');
 await page.getByRole('dialog',{name:'快速导航'}).waitFor();
 await page.getByRole('dialog',{name:'快速导航'}).getByRole('option',{name:'搜索',exact:true}).click();
 await page.getByRole('heading',{name:'搜索',level:1}).waitFor();
 await page.keyboard.press('Control+k');
 const palette=page.getByRole('dialog',{name:'快速导航'});
 await palette.waitFor();
 const paletteQuery='UI controls '+Date.now();
 await page.keyboard.type(paletteQuery);
 await palette.getByRole('button',{name:'在搜索页查看全部结果',exact:true}).click();
 await page.waitForURL(next=>next.pathname==='/search'&&next.searchParams.get('q')===paletteQuery);
 await page.waitForFunction(query=>document.querySelector('.search-form input')?.value===query,paletteQuery);
 assert.equal(await page.getByRole('textbox',{name:'搜索关键字'}).inputValue(),paletteQuery,'palette footer carries its current query into full search');
 await page.goto(url+'/');
 await page.getByRole('heading',{name:'概览'}).waitFor();
 // Mobile grids must not widen to min-content when activity names or tasks are long.
 for(const width of [320,390,414,430]){
   const probe=await browser.newContext({viewport:{width,height:844},isMobile:true,deviceScaleFactor:2,hasTouch:true});
   await probe.addCookies(await context.cookies());
   const screen=await probe.newPage();
   await screen.goto(url+'/',{waitUntil:'networkidle'});
   await screen.getByRole('heading',{name:'概览'}).waitFor();
   // A fixed off-canvas sidebar must never consume layout width when closed.
   // Scroll width alone cannot catch a 290px sidebar occupying flex space.
   const shellLayout=await screen.evaluate(()=>{
     const sidebar=document.querySelector('.rk-mobile-nav');
     const workspace=document.querySelector('.workspace');
     const main=document.querySelector('.main-content');
     const box=workspace?.getBoundingClientRect();
     return {sidePosition:sidebar&&getComputedStyle(sidebar).position,
       left:box?.left,width:box?.width,mainWidth:main?.getBoundingClientRect().width,viewport:innerWidth};
   });
   assert.equal(shellLayout.sidePosition,'fixed','mobile sidebar must be out of normal layout');
   assert.ok(Math.abs(shellLayout.left??99)<=1,'mobile workspace starts at left edge: '+JSON.stringify(shellLayout));
   assert.ok(Math.abs((shellLayout.width??0)-width)<=1,'mobile workspace occupies whole viewport: '+JSON.stringify(shellLayout));
   assert.ok((shellLayout.mainWidth??0)>=width-1,'main content remains readable: '+JSON.stringify(shellLayout));
   if(width===390){
     await screen.getByRole('button',{name:'打开导航'}).click();
     await screen.locator('.rk-mobile-nav[open]').waitFor();
     assert.ok(await screen.locator('.workspace').evaluate(el=>Math.abs(el.getBoundingClientRect().left)<2),'opening navigation must not shift main workspace');
     const visible=await screen.locator('.rk-mobile-nav').evaluate(el=>({
       opacity:getComputedStyle(el,'::backdrop').opacity,
       transition:getComputedStyle(el,'::backdrop').transitionDuration,
       modal:el.matches(':modal')
     }));
     assert.equal(visible.modal,true,'native modal intercepts background interactions');
     assert.ok(parseFloat(visible.transition)>0,'mobile scrim fades in');
     await screen.locator('.rk-mobile-nav').click({position:{x:width-8,y:200}});
     await screen.waitForFunction(()=>!document.querySelector('.rk-mobile-nav')?.open);
     assert.equal(await screen.locator('.rk-mobile-nav').evaluate(el=>el.matches(':modal')),false,'dismissed navigation releases the page');
   }
   const result=await screen.evaluate(()=>{
     const longName='LongUnbrokenFileName'.repeat(30);
     const activity=document.querySelector('.recent-entry .activity-resource');
     const task=document.querySelector('.compact-row a');
     if(activity)activity.textContent=longName;
     if(task)task.textContent=longName;
     const panel=document.querySelector('.dashboard-grid>.home-card');
     if(!panel)throw Error('dashboard panel missing');
     const box=panel.getBoundingClientRect();
     return {left:box.left,right:innerWidth-box.right,viewport:innerWidth,scroll:document.documentElement.scrollWidth};
   });
   assert.ok(Math.abs(result.left-result.right)<=1,'symmetric dashboard gutters: '+JSON.stringify(result));
   assert.ok(result.left>=14,'mobile gutters: '+JSON.stringify(result));
   assert.ok(result.scroll<=result.viewport,'no horizontal overflow: '+JSON.stringify(result));
   for(const path of ['/search','/library','/settings','/settings/oauth']){
     await screen.goto(url+path,{waitUntil:'networkidle'});
     const fit=await screen.evaluate(()=>({viewport:innerWidth,scroll:document.documentElement.scrollWidth}));
     assert.ok(fit.scroll<=fit.viewport,'no horizontal overflow '+path+'@'+width+': '+JSON.stringify(fit));
   }
   await probe.close();
 }
 // Create a real file row fixture so skeleton geometry tests work on empty D1.
 await page.evaluate(async()=>{
  const res=await fetch('/api/records',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({name:'UI file skeleton fixture '+Date.now(),kind:'document'})});
  if(!res.ok)throw new Error('File layout fixture failed: '+res.status+' '+(await res.text()));
 });
 // Route loaders keep the destination out of the snapshot until its file
 // data is ready; a cold library must not commit an empty/skeleton page.
 const skeletonContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
 await skeletonContext.addCookies(await context.cookies());
 const skeletonPage=await skeletonContext.newPage();
 let releaseFolderResponses;
 const heldFolderResponses=new Promise(resolve=>{releaseFolderResponses=resolve;});
 await skeletonPage.route('**/api/folders*',async route=>{await heldFolderResponses;await route.continue();});
 const folderRequested=skeletonPage.waitForRequest(request=>new URL(request.url()).pathname==='/api/folders');
 await skeletonPage.goto(url+'/library',{waitUntil:'domcontentloaded'});
 await folderRequested;
 assert.equal(await skeletonPage.getByRole('heading',{name:'知识库',exact:true}).count(),0,'library waits for its initial folder data before mounting');
 releaseFolderResponses();
 await skeletonPage.locator('a.file-row').first().waitFor({timeout:15000});
 const fileBox=await skeletonPage.locator('a.file-row').first().boundingBox();
 assert.ok(fileBox,'real file row is rendered');
 assert.equal(await skeletonPage.locator('.skeleton-files').count(),0,'loaded route shows real file data');
 assert.ok(fileBox.x>=0&&fileBox.x+fileBox.width<=390,'file rows stay within the mobile viewport');
  // A deterministic fixture avoids dependence on leftovers in local D1.
  const taskFixture=await skeletonPage.evaluate(async()=>{
    const post=async(path,body)=>{
      const response=await fetch('/api'+path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      if(!response.ok)throw new Error('Fixture '+path+': '+response.status+' '+(await response.text()));
      return response.json();
    };
    const list=await post('/records',{name:'UI layout task fixture '+Date.now(),kind:'task_list'});
    const title='UI layout task '+('Long title '.repeat(20));
    const result=await post('/tasks/mutate',{recordId:list.id,action:'add',expectedRevision:1,changes:{title,details:'Long task detail '.repeat(20),status:'todo',priority:0}});
    return {recordId:list.id,id:result.tasks.at(-1).id,title:title.trim()};
  });
 await skeletonPage.goto(url+'/tasks',{waitUntil:'networkidle'});
 // A first visit on a phone starts in the list view; the board stays one tap away.
 const taskViews=skeletonPage.getByRole('group',{name:'任务视图'});
 assert.equal(await taskViews.getByRole('button',{name:'列表',exact:true}).getAttribute('aria-pressed'),'true','phones default to the task list view');
 await taskViews.getByRole('button',{name:'看板',exact:true}).click();
 await skeletonPage.waitForFunction(()=>document.querySelectorAll('[data-task-column]').length===5);
 const taskCard=skeletonPage.locator('[data-task-id="'+taskFixture.id+'"]');
 await taskCard.waitFor();
 assert.equal(await skeletonPage.locator('[data-task-column]').count(),5,'global task board displays all five states');
 assert.equal(await taskCard.locator('.tasks-status-control').count(),1,'each task has a single status control');
 assert.equal(await taskCard.locator('input[type="checkbox"]').count(),0,'task cards have no duplicate completion checkbox');
 assert.equal(await taskCard.locator('[data-task-source]').getAttribute('href'),'/records/'+taskFixture.recordId,'card preserves its source list link');
 const taskGeometry=await taskCard.evaluate(el=>{
   const a=el.getBoundingClientRect(),b=el.querySelector('.tasks-card-details').getBoundingClientRect(),heading=el.querySelector('.tasks-card-heading').getBoundingClientRect();
   const board=document.querySelector('.tasks-board-viewport');
   return {itemWidth:a.width,detailsWidth:b.width,headingWidth:heading.width,scrollWidth:document.documentElement.scrollWidth,viewport:innerWidth,boardWidth:board.clientWidth,boardScrollWidth:board.scrollWidth};
 });
 assert.ok(taskGeometry.detailsWidth>taskGeometry.itemWidth*.70,'task description uses available width: '+JSON.stringify(taskGeometry));
 assert.ok(taskGeometry.headingWidth<=taskGeometry.itemWidth,'long task title stays within its compact card');
 assert.ok(taskGeometry.boardScrollWidth>taskGeometry.boardWidth,'five columns scroll inside the task board');
 assert.ok(taskGeometry.scrollWidth<=taskGeometry.viewport,'task layout does not overflow mobile viewport');
 await taskCard.locator('[data-task-edit]').click();
 const taskDrawer=skeletonPage.locator('[data-task-editor]:visible');await taskDrawer.waitFor();
 assert.equal(await taskDrawer.getByRole('textbox',{name:'任务标题',exact:true}).inputValue(),taskFixture.title,'task title opens the exact detail drawer');
 assert.ok(await skeletonPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'task drawer retains mobile viewport width');
 await skeletonContext.close();
 // OS accessibility preference must disable all custom entry and navigation motion.
 const quiet=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
 await quiet.addCookies(await context.cookies());
 const quietPage=await quiet.newPage();
 await quietPage.goto(url+'/library',{waitUntil:'networkidle'});
 await quietPage.getByRole('heading',{name:'知识库'}).waitFor();
 const quietStyles=await quietPage.evaluate(()=>({
  route:getComputedStyle(document.querySelector('.page-transition')).animationName,
  sidebar:getComputedStyle(document.querySelector('.sidebar')).transitionDuration,
  row:getComputedStyle(document.querySelector('.file-row')||document.querySelector('.file-table')).transitionDuration
 }));
 assert.equal(quietStyles.route,'none','reduced motion disables route entrance');
 assert.equal(quietStyles.sidebar.split(',')[0].trim(),'0s','reduced motion disables sidebar transitions');
 await quiet.close();
 assert.equal((await context.cookies()).some(c=>c.name==='__Host-recalloom_session'),true,'session should use secure cookie');
 await page.goto(url+'/library');
 await page.getByRole('heading',{name:'知识库'}).waitFor();
 const folderName='UI test '+Date.now();
 await page.getByRole('button',{name:'新建',exact:true}).click();
 await page.getByRole('menuitem',{name:'新建文件夹',exact:true}).click();
 const field=page.getByRole('textbox',{name:'名称'});
 const inputStyle=await field.evaluate(el=>({border:getComputedStyle(el).borderStyle,padding:getComputedStyle(el).padding}));
 assert.equal(inputStyle.border,'none','Astryx TextInput must not receive a duplicate native border');
 await page.getByRole('textbox',{name:'名称'}).fill(folderName);
 await page.getByRole('button',{name:'创建',exact:true}).click();
 await page.locator('.file-row').getByText(folderName,{exact:true}).first().waitFor();
 await page.locator('.file-row').getByText(folderName,{exact:true}).first().click();
 await page.getByRole('heading',{name:folderName,level:1}).waitFor();
 const folderUrl=page.url();
 await page.getByRole('button',{name:'新建',exact:true}).click();
 await page.getByRole('menuitem',{name:'新建页面',exact:true}).click();
 await page.waitForURL(next=>next.pathname.startsWith('/records/'));
 await page.locator('.record-page h1.page-title').waitFor();
 const quickRecordUrl=new URL(page.url());
 const childLink=page.locator('.sidebar .tree-link[href="'+quickRecordUrl.pathname+'"]');
 await childLink.waitFor();
 const collapse=page.getByRole('button',{name:'收起 '+folderName,exact:true});
 assert.equal(await collapse.getAttribute('aria-expanded'),'true','quick create reveals its parent folder');
 await collapse.click();
 await childLink.waitFor({state:'hidden'});
 const expand=page.getByRole('button',{name:'展开 '+folderName,exact:true});
 assert.equal(await expand.getAttribute('aria-expanded'),'false','folder disclosure reflects collapsed state');
 await expand.click();
 await childLink.waitFor();
 assert.equal(await page.getByRole('button',{name:'收起 '+folderName,exact:true}).getAttribute('aria-expanded'),'true');
 console.log('PASS Astryx palette full search, library quick create and folder disclosure');
 await page.goto(folderUrl);
 await page.getByRole('heading',{name:folderName,level:1}).waitFor();
 await page.getByRole('button',{name:'新建',exact:true}).click();
 await page.getByRole('menuitem',{name:'新建记录',exact:true}).click();
 await page.getByRole('textbox',{name:'名称'}).fill('First note');
 await page.getByRole('button',{name:'创建',exact:true}).click();
 await page.getByRole('heading',{name:'First note'}).waitFor();
 await page.getByRole('button',{name:'源码'}).click();
 await page.locator('.cm-content').fill('# UI e2e\n\nDocument updated from source editor.');
 await page.getByRole('button',{name:'保存'}).click();
 await page.locator('.workbench-header .workbench-revision').getByText('R2',{exact:true}).waitFor({timeout:15000});
 await page.getByRole('button',{name:'目录',exact:true}).click();
 const outlinePanel=page.locator('#document-panel-outline');
 await outlinePanel.waitFor();
 await page.locator('.outline-item').first().waitFor();
 assert.ok((await page.locator('.outline-item').first().innerText()).includes('UI e2e'),'outline has Markdown heading');
 await page.locator('.outline-item').first().click();
 await page.locator('.cm-content').waitFor();
 assert.equal(await outlinePanel.isVisible(),true,'desktop outline remains available after jumping');
 await outlinePanel.getByRole('button',{name:'关闭',exact:true}).click();
 await outlinePanel.waitFor({state:'hidden'});
 await page.getByRole('button',{name:'历史'}).click();
 await page.getByText('Revision 2').first().waitFor();
 await page.locator('#document-panel-history').getByRole('button',{name:'关闭'}).click();
 await page.getByRole('button',{name:'可视化'}).click();
 await page.locator('.tiptap[contenteditable="true"]').waitFor({timeout:14000});
 const visualLine=page.locator('.tiptap p').filter({hasText:'Document updated from source editor.'}).first();
 await visualLine.click();
 await page.keyboard.press('End');
 await page.keyboard.type(' Additional visual edit.');
 // Desktop formatting uses a contextual text toolbar shared with touch mode.
 const boldButton=page.getByRole('toolbar',{name:'文本格式'}).getByRole('button',{name:'粗体'});
 for(let attempt=0;attempt<4;attempt++){
  await visualLine.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Home');
  assert.ok(await page.evaluate(()=>Boolean(window.getSelection()?.toString().trim())),'formatting starts from an actual text selection');
  try{await boldButton.waitFor({state:'visible',timeout:1700});break;}
  catch{if(attempt===3)throw Error('Selected text did not expose its formatting toolbar');}
 }
 await boldButton.waitFor();
 await boldButton.click();
 assert.equal(await boldButton.getAttribute('aria-pressed'),'true','Astryx ToggleButton reflects formatting state');
 await boldButton.click();
 assert.equal(await boldButton.getAttribute('aria-pressed'),'false','formatting can be toggled off');
 await page.getByRole('button',{name:'保存'}).click();
 await page.getByText('R3').waitFor({timeout:15000});
 await page.getByRole('button',{name:'源码'}).click();
 const extended=['# UI e2e','','- [x] Completed','- [ ] Pending','','| Item | Value |','| --- | --- |','| Test | 42 |','','$$x^2+y^2=z^2$$','','~~removed~~ **bold** and `inline`'].join(String.fromCharCode(10));
 await page.locator('.cm-content').fill(extended);
 await page.getByRole('button',{name:'保存'}).click();
 await page.getByText('R4').waitFor({timeout:15000});
 await page.getByRole('button',{name:'可视化'}).click();
 await page.locator('.tiptap table').waitFor({timeout:15000});
 await page.locator('.tiptap .katex').first().waitFor({timeout:15000});
 assert.ok(await page.locator('.tiptap input[type=checkbox]').count()>=2,'GFM task lists render');
 await page.getByRole('button',{name:'源码'}).click();
 assert.ok((await page.locator('.cm-content').innerText()).includes('x^2+y^2=z^2'),'source retains math syntax');
 const recUrl=page.url();
 await page.goto(url+'/settings');
 await page.getByRole('heading',{name:'设置',level:1}).waitFor();
 const switchTheme=page.locator('.sidebar-footer').getByRole('button',{name:/主题：/});
 // Each press cycles system -> light -> dark -> system without a theme settings page.
 for(let i=0;i<3;i++)await switchTheme.click();
 assert.ok(['light','dark'].includes(String(await page.locator('html').getAttribute('data-effective-theme'))));
 await page.getByRole('link',{name:'Agent 授权'}).click();
 await page.getByRole('heading',{name:'Agent 授权',level:1}).waitFor();
 await page.getByText('已授权的 Agent').waitFor();
 for(const [path,title] of [['/tasks','任务'],['/search','搜索'],['/activity','活动'],['/settings/sessions','登录会话'],['/settings/oauth','Agent 授权'],['/settings/indexing','索引状态']]){
  await page.goto(url+path);
  await page.getByRole('heading',{name:title,level:1}).waitFor({timeout:16000});
 }
 await page.goto(url+'/');
 await page.getByRole('heading',{name:'概览'}).waitFor();
 await page.locator('.recent-entry[data-activity-seq]').first().waitFor();
 assert.ok((await page.locator('.recent-entry[data-activity-seq]').first().innerText()).includes('本人（Web）'),'activity displays owner');
 await page.goto(url+'/search');
 await page.getByRole('textbox',{name:'搜索关键字'}).fill('UI e2e');
 await page.getByRole('radiogroup',{name:'搜索方式'}).getByRole('radio',{name:'关键词'}).click();
 await page.getByRole('region',{name:'页面内容'}).getByRole('button',{name:'搜索',exact:true}).click();
 await page.locator('.search-highlight').first().waitFor({timeout:15000});
 await page.goto(recUrl);
 await page.getByRole('heading',{name:'First note'}).waitFor();
 console.log('DESKTOP_SHELL',await page.locator('.shell').evaluate(el=>({className:el.className,sidebarWidth:el.querySelector('.sidebar')?.getBoundingClientRect().width,shellWidth:el.getBoundingClientRect().width,viewportWidth:innerWidth})));
 await page.screenshot({path:'tmp/recalloom-desktop.png',fullPage:true});
 const mobile=await browser.newContext({viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:2,hasTouch:true});
 const mobilePage=await mobile.newPage();
 // Reuse the session cookie for an authenticated mobile render in the same isolated test environment.
 await mobile.addCookies(await context.cookies());
 await mobilePage.goto(recUrl,{waitUntil:'networkidle'});
 await mobilePage.getByRole('heading',{name:'First note'}).waitFor();
 await mobilePage.getByRole('button',{name:'打开导航'}).tap();
 await mobilePage.locator('.sidebar.mobile-open').waitFor();
 await mobilePage.getByRole('link',{name:'活动',exact:true}).first().tap();
 await mobilePage.getByRole('heading',{name:'活动',level:1}).waitFor();
 // The bottom tabs lead with the overview; settings live in the drawer.
 await mobilePage.locator('.bottom-nav').getByRole('link',{name:'概览',exact:true}).tap();
 await mobilePage.getByRole('heading',{name:'概览',level:1}).waitFor();
 // One theme control, in the navigation drawer (no duplicate in the top bar).
 assert.equal(await mobilePage.locator('.topbar').getByRole('button',{name:/主题/}).count(),0,'top bar has no duplicate theme toggle');
 await mobilePage.getByRole('button',{name:'打开导航'}).tap();
 await mobilePage.locator('.sidebar.mobile-open').waitFor();
 await mobilePage.locator('.sidebar-footer').getByRole('button',{name:/主题：/}).tap();
 assert.ok(['dark','light'].includes(String(await mobilePage.locator('html').getAttribute('data-effective-theme'))));
 await mobilePage.goto(url+'/settings/oauth');
 await mobilePage.getByRole('heading',{name:'Agent 授权',level:1}).waitFor();
 await mobilePage.goto(recUrl);
 await mobilePage.getByRole('heading',{name:'First note'}).waitFor();
 await mobilePage.screenshot({path:'tmp/recalloom-mobile.png',fullPage:true});
 assert.ok(await mobilePage.getByRole('link',{name:'任务'}).first().isVisible());
 await mobile.close();
 // A checkpoint is now an ordinary document template carrying regular tags.
 await page.goto(folderUrl);
 await page.getByRole('button',{name:'新建',exact:true}).click();
 await page.getByRole('menuitem',{name:'新建记录',exact:true}).click();
 await chooseOption(page,'类型','阶段总结（文档模板）');
 await page.getByRole('textbox',{name:'名称'}).fill('Phase summary');
 await page.getByRole('textbox',{name:'标签'}).fill('planning, retrospective');
 await page.getByRole('button',{name:'创建',exact:true}).click();
 await page.locator('.record-page .page-title').filter({hasText:'Phase summary'}).waitFor();
 await page.getByRole('button',{name:'信息',exact:true}).click();
 const workbench=page.locator('#document-panel-info');
 await workbench.locator('.page-properties .tag-editor').getByText('checkpoint',{exact:true}).waitFor();
 await workbench.getByRole('button',{name:'关闭'}).click();
 await page.getByRole('button',{name:'源码',exact:true}).click();
 await page.locator('.cm-content').waitFor();
 await page.getByRole('button',{name:'目录',exact:true}).click();
 await page.locator('.outline-item').first().waitFor();
 await page.locator('.outline-item').nth(1).click();
 await page.locator('.cm-content').waitFor();
 assert.ok(page.url().includes('mode=source'),'outline navigation preserves the current source mode');
 assert.equal(faults.length,0,'browser errors: '+faults.join('\n'));
 console.log('PASS browser UI: Cap PoW login, SPA routing, folder/document CRUD, Markdown editor, revision history, desktop+mobile rendering');
}catch(e){console.error('Browser UI E2E failed',e);console.error('page=',page.url());console.error('errors=',faults.slice(0,12));await page.screenshot({path:'tmp/recalloom-failed.png'}).catch(()=>{});process.exitCode=1;}
finally{await browser.close();}
