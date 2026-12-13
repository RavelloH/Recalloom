/** Memory page: isolated local Worker + real browser, synthetic data only. Covers listing,
 * filters, detail with history, correction, withdrawal/restore, permanent forgetting with
 * preview, scenes view, status counters and backup controls, desktop and mobile. */
import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
import {readLocalAuthVars} from './local-auth-config.mjs';

const base=process.env.RECALLOOM_TEST_BASE;
assert.match(base??'',/^http:\/\/127\.0\.0\.1:\d+$/,'Use isolated E2E runner');
const secret=readLocalAuthVars().match(/^\s*MCP_AUTH_SECRET\s*=\s*(.+)$/m)?.[1].trim().replace(/^["']|["']$/g,'');
const executablePath=[process.env.RECALLOOM_BROWSER_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].find(p=>p&&existsSync(p));
const browser=await chromium.launch({headless:true,executablePath});
const context=await browser.newContext({viewport:{width:1365,height:900},timezoneId:'Asia/Shanghai'});
const page=await context.newPage();page.setDefaultTimeout(20000);
const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.status()>=500)errors.push('HTTP '+r.status()+' '+r.url());});
const out='output/playwright/memory-ui';mkdirSync(out,{recursive:true});
const post=(path,body)=>page.evaluate(async([path,body])=>{const r=await fetch('/api'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 if(!r.ok)throw Error(path+' '+r.status+' '+await r.text());return r.json();},[path,body]);
try{
 await page.goto(base+'/login');
 await page.getByPlaceholder('输入授权密钥').fill(secret);
 await page.getByRole('button',{name:'登录',exact:true}).click();await page.waitForURL(base+'/');
 const id=()=>'ui'+Math.random().toString(36).slice(2,14);
 const atlas=(await post('/memory/entries',{requestId:id(),type:'fact',title:'Atlas 内存',content:'Atlas 主机内存为 8GB',subjectId:'atlas-ui-'+id(),attributeKey:'ram',cardinality:'single'})).items[0].id;
 await post('/memory/entries',{requestId:id(),type:'preference',title:'部署习惯',content:'不要在周五部署生产环境'});
 await post('/memory/entries',{requestId:id(),type:'episode',title:'临时记录',content:'一条会被永久遗忘的合成记录'});
 await page.getByRole('navigation',{name:'主导航'}).getByRole('link',{name:'记忆',exact:true}).click();
 await page.waitForURL(base+'/memory');
 await page.getByRole('heading',{name:'记忆',level:1}).waitFor();
 for(const title of ['Atlas 内存','部署习惯','临时记录'])await page.getByText(title,{exact:true}).first().waitFor();
 assert.equal(await page.getByText('应当',{exact:true}).count()>0,true,'prohibition shows its normative force');
 await page.screenshot({path:out+'/list.png',fullPage:true});
 // Detail + correction keeps an audit trail.
 await page.getByText('Atlas 内存',{exact:true}).first().click();
 const drawer=page.getByRole('dialog',{name:'记忆详情'});await drawer.waitFor();
 await drawer.getByRole('heading',{name:'形成依据'}).waitFor();
 await drawer.getByText('首次归纳时未记录形成原因。',{exact:true}).waitFor();
 assert.equal(await drawer.locator('.memory-evidence-text').count(),0);
 await drawer.getByRole('button',{name:/展开原始证据/}).first().click();
 await drawer.locator('.memory-evidence-text').filter({hasText:'Atlas 主机内存为 8GB'}).waitFor();
 await drawer.getByRole('button',{name:/收起原始证据/}).first().click();
 assert.equal(await drawer.locator('.memory-evidence-text').count(),0);

 await drawer.getByRole('button',{name:'已变化'}).click();
 await drawer.getByLabel('新的内容').fill('Atlas 主机内存为 16GB');
 await drawer.getByLabel('原因').fill('升级');
 await drawer.getByRole('button',{name:'保存'}).click();
 await drawer.getByText('Atlas 主机内存为 16GB',{exact:true}).first().waitFor();
 // Supersede without a stated time: the old value is closed as ended (time unknown), never invented as dated history.
 await drawer.getByText('已结束',{exact:true}).waitFor();
 await page.screenshot({path:out+'/detail.png'});
 // Withdraw, then find and restore it under "已撤回".
 await drawer.getByRole('button',{name:'归档'}).click();
 await drawer.waitFor({state:'detached'});
 assert.equal(await page.getByText('Atlas 内存',{exact:true}).count(),0,'withdrawn memory leaves the current list');
 await page.getByRole('combobox',{name:/^状态/}).click();await page.getByRole('option',{name:'已归档'}).click();
 await page.getByText('Atlas 内存',{exact:true}).first().click();
 await page.getByRole('dialog',{name:'记忆详情'}).getByRole('button',{name:'恢复'}).click();
 await page.getByRole('combobox',{name:/^状态/}).click();await page.getByRole('option',{name:'当前有效'}).click();
 await page.getByText('Atlas 内存',{exact:true}).first().waitFor();
 // Permanent forgetting shows the preview and requires confirmation.
 await page.getByText('临时记录',{exact:true}).first().click();
 await page.getByRole('dialog',{name:'记忆详情'}).getByRole('button',{name:'永久遗忘'}).click();
 const alert=page.getByRole('alertdialog');await alert.waitFor();
 assert.match(await alert.innerText(),/无法撤回/);
 await alert.getByRole('button',{name:'永久遗忘'}).click();
 await page.getByRole('dialog',{name:'记忆详情'}).waitFor({state:'detached'});
 await page.waitForFunction(()=>![...document.querySelectorAll('.memory-row strong')].some(e=>e.textContent==='临时记录'));
 // V1.2: an agent-reported (unverified) experience, restored from a synthetic snapshot because
 // owner writes are user evidence by definition. Badge, banner, per-revision trust, confirm.
 {
  const sha=t=>createHash('sha256').update(t).digest('hex'),now=new Date().toISOString(),eid=randomUUID();
  const body='此前 Agent 报告：Zephyr 索引改为分批迁移后，41 个分片全部完成。',said='已把 Zephyr 索引改为分批迁移，41 个分片全部完成。';
  const time={start:{kind:'unknown'},end:{kind:'unknown'},precision:'unknown'};
  const data={entries:[{id:eid,type:'episode',title:'Zephyr 迁移',subject_id:null,attribute_key:null,qualifier_key:null,identity_key:null,cardinality:'none',origin:'source',
    status:'active',freshness:'unverified',core_policy:'none',normative_force:'none',applies_scope:'global',body_revision:1,semantic_revision:1,state_revision:1,created_at:now,updated_at:now,last_verified_at:null}],
   revisions:[{entry_id:eid,semantic_revision:1,body_revision:1,content:body,content_sha256:sha(body),change_kind:'create',
    snapshot_json:JSON.stringify({type:'episode',title:'Zephyr 迁移',subjectId:null,attributeKey:null,qualifierKey:null,cardinality:'none',normativeForce:'none',status:'active',time,freshness:'unverified',evidence:'report'}),
    actor_id:'grant:ui-e2e',reason:'后续继续迁移时需要',mutation_id:'cs:ui-e2e',recorded_at:now}],
   assertions:[{entry_id:eid,semantic_revision:1,disposition:'current',start_kind:'unknown',valid_from:null,end_kind:'unknown',valid_until:null,time_json:JSON.stringify(time)}],
   sources:[{id:'h:ui-e2e-report',actor_id:'grant:ui-e2e',source_kind:'interaction',basis:'assistant-reported',content:said,content_sha256:sha(said),observed_at:now,recorded_at:now,session_id:null,seq:null,time_zone:'UTC',processed_at:now}],
   sessions:[],deferred:[],scenes:[],sceneMembers:[],checkpoints:[],evidence:[{entry_id:eid,semantic_revision:1,source_id:'h:ui-e2e-report',recorded_at:now}],
   aliases:[],tombstones:[],events:[],mutations:[]};
  await post('/memory/snapshot/import',{bundle:{format:'recalloom-memory-snapshot-v1',exportedAt:now,scopeId:'ui-e2e',watermark:{entries:1,latestUpdate:now},sha256:sha(JSON.stringify(data)),data},dryRun:false});
  await page.goto(base+'/memory');
  const row=page.locator('.memory-row',{hasText:'Zephyr 迁移'});
  await row.getByText('未验证',{exact:true}).waitFor();
  await page.screenshot({path:out+'/unverified-list.png'});
  await row.click();
  const drawer=page.getByRole('dialog',{name:'记忆详情'});
  await drawer.getByText(/^未经确认：/).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true,'no horizontal overflow');
  await drawer.locator('.memory-history').getByText('未验证',{exact:true}).waitFor();
  await page.waitForTimeout(600);await page.screenshot({path:out+'/unverified.png'});
  await drawer.getByRole('button',{name:'确认属实'}).click();
  const confirmBox=page.getByRole('alertdialog');await confirmBox.waitFor();
  assert.match(await confirmBox.innerText(),/当前的写法/);
  await confirmBox.getByRole('button',{name:'确认',exact:true}).click();
  await drawer.getByText(/可信度：已确认/).waitFor();
  await drawer.getByText('R2 · 所有者确认').waitFor();
  assert.equal(await drawer.getByRole('button',{name:'确认属实'}).count(),0);
  await page.keyboard.press('Escape');await drawer.waitFor({state:'detached'});
  await page.waitForFunction(()=>![...document.querySelectorAll('.memory-row')].some(e=>e.textContent?.includes('Zephyr 迁移')&&e.textContent.includes('未验证')));
 }
 // Scenes and status views.
 await page.getByRole('radio',{name:'场景与目标'}).click();
 await page.getByRole('button',{name:'创建场景'}).click();
 const create=page.getByRole('dialog',{name:'创建场景'});
 await create.getByLabel('名称',{exact:true}).fill('UI 验收项目');
 await create.getByLabel('描述',{exact:true}).fill('隔离环境中的场景管理验收');
 await create.getByLabel('别名（用顿号或逗号分隔）').fill('UI验收, 浏览器验收');
 await create.getByRole('button',{name:'创建',exact:true}).click();
 const scene=page.getByRole('dialog',{name:'场景管理'});
 await scene.getByLabel('名称',{exact:true}).waitFor();
 await scene.getByLabel('添加成员（完整记忆 ID）').fill(atlas);
 await scene.getByRole('button',{name:'添加',exact:true}).click();
 await scene.getByText(/Atlas 内存/).waitFor();
 await scene.getByLabel('Agent 报告的进展（未验证，每行一项）').fill('隔离环境验证了场景编辑');
 await scene.getByRole('button',{name:'保存报告进展'}).click();
 await scene.getByRole('button',{name:'保存报告进展'}).waitFor();
 await scene.getByRole('button',{name:'查看历史'}).click();
 await scene.getByText('版本 3',{exact:true}).waitFor();
 await scene.getByRole('button',{name:'关闭',exact:true}).click();
 await page.getByText('UI 验收项目',{exact:true}).waitFor();
 await page.getByText('别名：UI验收、浏览器验收',{exact:true}).waitFor();
 await page.getByRole('radio',{name:'状态与备份'}).click();
 await page.getByText('当前记忆').waitFor();
 await page.getByRole('button',{name:'下载记忆备份'}).waitFor();
 await page.getByText('未配置记忆向量索引').waitFor();
 await page.screenshot({path:out+'/status.png',fullPage:true});
 // Mobile dark layout does not overflow.
 await page.evaluate(()=>localStorage.setItem('recalloom:mode','dark'));
 await page.setViewportSize({width:390,height:844});await page.goto(base+'/');
 await page.getByRole('button',{name:'打开导航'}).click();
 await page.getByRole('navigation',{name:'主导航'}).getByRole('link',{name:'记忆',exact:true}).click();
 await page.waitForURL(base+'/memory');
 await page.getByText('Atlas 内存',{exact:true}).first().waitFor();
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
 assert.ok(overflow<=1,'no horizontal overflow on mobile: '+overflow);
 await page.screenshot({path:out+'/mobile-dark.png',fullPage:true});
 await page.getByText('Atlas 内存',{exact:true}).first().click();
 const mobile=page.getByRole('dialog',{name:'记忆详情'});
 await mobile.getByRole('button',{name:/展开原始证据/}).first().click();
 await mobile.locator('.memory-evidence-text').waitFor();
 const detailOverflow=await mobile.evaluate(e=>e.scrollWidth-e.clientWidth);
 assert.ok(detailOverflow<=1,'no detail overflow on mobile: '+detailOverflow);
 await page.screenshot({path:out+'/mobile-evidence.png',fullPage:true});
 assert.deepEqual(errors,[]);
 void atlas;
 console.log('PASS Memory UI E2E: list, force badge, unverified badge/banner/confirm, detail history, supersede, withdraw/restore, forget with preview, scenes, status, backup controls, mobile dark');
}catch(error){
 await page.screenshot({path:out+'/failure.png',fullPage:true}).catch(()=>{});
 console.error('DEBUG combobox:',JSON.stringify(await page.evaluate(()=>[...document.querySelectorAll('[role=combobox]')].map(e=>({name:e.getAttribute('aria-label')??e.textContent,
  visible:!!(e.getBoundingClientRect().width&&e.getBoundingClientRect().height),hiddenAncestor:!!e.closest('[aria-hidden=true],[inert]')}))).catch(()=>null)));
 throw error;
}finally{await context.close();await browser.close();}
