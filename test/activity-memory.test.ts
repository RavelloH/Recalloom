import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture} from './memory-fixture.js';
import {commitMemoryMutation} from '../src/memory/store.js';
import {forgetMemoryEntry,withdrawMemoryEntry} from '../src/memory/manage.js';
import {createScene} from '../src/memory/scenes.js';
import {oauthMemoryAccess} from '../src/memory/auth.js';
import {recentActivity,activityDetail} from '../src/web-activity.js';
import {activitySummary} from '../src/activity-analytics.js';
import {runGroupedOperation} from '../src/mcp.js';
import {indexHealth} from '../src/index-observability.js';
import {groupActivity,type ActivityEvent} from '../web/src/activity/data.js';

const memory={categories:['memory' as const]};
const today=new Date().toISOString().slice(0,10);
function folderEvent(f:ReturnType<typeof memoryFixture>,createdAt:string){
 f.sql.prepare("INSERT INTO change_events(event_type,actor,created_at,entity_type,entity_id,details_json) VALUES('create','web:owner:x',?,'folder','folder-1','{\"name\":\"Work\"}')").run(createdAt);
}

test('memory activity is opt-in, titles only, and counts one mutation once',async(t)=>{
 const f=memoryFixture();t.after(()=>f.sql.close());
 await f.source('s1','Secret statement body');
 const entry=(title:string)=>({op:'create' as const,type:'fact' as const,title,content:'Secret statement body',subjectId:title,attributeKey:'detail',cardinality:'single' as const,sourceIds:['s1']});
 await commitMemoryMutation(f.env,f.owner,{mutationId:'two',operations:[entry('alpha'),entry('beta')]});
 await createScene(f.env,f.owner,{requestId:'scene-activity-1',kind:'persistent',name:'Project'});

 assert.equal((await recentActivity(f.env)).items.length,0);
 const {items}=await recentActivity(f.env,undefined,50,memory);
 assert.deepEqual(items.map(item=>item.operation).sort(),['memory_create','memory_create','memory_scene_create']);
 assert.ok(!JSON.stringify(items).includes('Secret statement'));
 assert.ok(items.every(item=>item.seq<0&&item.category==='memory'));
 assert.equal((await activityDetail(f.env,items[0]!.seq)).item.seq,items[0]!.seq);
 const summary=await activitySummary(f.env,{from:today,to:today,...memory});
 assert.equal(summary.totals.changes,2);
 const groups=groupActivity(items as unknown as ActivityEvent[],'UTC');
 assert.deepEqual(groups.map(group=>group.events.length).sort(),[1,2]);
});

test('archived entries need management access and forgetting removes their history',async(t)=>{
 const f=memoryFixture();t.after(()=>f.sql.close());
 await f.source('s1','statement');
 const id=(await f.create('m1','s1','statement',{title:'Private title'})).items[0]!.id;
 await withdrawMemoryEntry(f.env,f.owner,id,{expectedStateRevision:1,reason:'unused'});
 assert.equal((await recentActivity(f.env,undefined,50,memory)).items.length,1);
 assert.equal((await recentActivity(f.env,undefined,50,{...memory,excludeArchivedMemory:true})).items.length,0);
 await forgetMemoryEntry(f.env,f.owner,id,{expectedStateRevision:2,confirm:'FORGET',dryRun:false});
 const {items}=await recentActivity(f.env,undefined,50,memory);
 assert.deepEqual(items.map(item=>[item.operation,item.resourceExists]),[['memory_forget',false]]);
 assert.ok(!JSON.stringify(items).includes('Private title'));
});

test('time cursor pages through knowledge and memory rows without loss',async(t)=>{
 const f=memoryFixture();t.after(()=>f.sql.close());
 folderEvent(f,'2000-01-01T00:00:00.000Z');folderEvent(f,'2999-01-01T00:00:00.000Z');folderEvent(f,'2999-01-01T00:00:00.000Z');
 await f.source('s1','statement');await f.create('m1','s1');
 const filter={categories:['organization' as const,'memory' as const]};
 const seen:number[]=[];let cursor:string|undefined;
 do{const page=await recentActivity(f.env,cursor,1,filter);seen.push(...page.items.map(item=>item.seq));cursor=page.page.nextCursor??undefined;}while(cursor);
 assert.equal(seen.length,4);assert.ok(seen[2]!<0);assert.ok(seen[0]!>seen[1]!);
 await assert.rejects(recentActivity(f.env,'12'),{code:'INVALID_ARGUMENT'});
});

test('MCP activity requires memory scope only for the memory category',async(t)=>{
 const f=memoryFixture();t.after(()=>f.sql.close());
 folderEvent(f,'2026-01-01T00:00:00.000Z');
 await f.source('s1','statement');await f.create('m1','s1');
 const actor='grant:test';
 const call=(scope:string[],args:Record<string,unknown>)=>runGroupedOperation(f.env,scope,actor,'knowledge_query',{operation:'activity',args},
  {memory:write=>oauthMemoryAccess(f.env,{userId:'owner',token:'owner:new:test',scope},actor,write,2)});
 const plain=await call(['notes:read'],{});
 assert.equal(plain.ok,true);if(plain.ok)assert.deepEqual((plain.value as {items:{category:string}[]}).items.map(item=>item.category),['organization']);
 const denied=await call(['notes:read'],{categories:['memory']});
 assert.equal(denied.ok,false);if(!denied.ok)assert.equal(denied.error.code,'INSUFFICIENT_SCOPE');
 const allowed=await call(['notes:read','memory:read'],{categories:['memory']});
 assert.equal(allowed.ok,true);if(allowed.ok)assert.equal((allowed.value as {items:unknown[]}).items.length,1);
});

test('index health keeps the first queued time until the job finishes',async(t)=>{
 const f=memoryFixture();t.after(()=>f.sql.close());
 f.sql.prepare("INSERT INTO records(id,name,kind,created_at,updated_at) VALUES('r1','Doc','document','t','t')").run();
 f.sql.exec("DELETE FROM index_jobs");
 f.sql.exec("INSERT INTO index_jobs(id,record_id,revision,created_at) VALUES('j1','r1',1,'2026-01-01T00:00:00.000Z')");
 const now=Date.parse('2026-01-01T01:00:00.000Z');
 f.sql.exec("UPDATE index_jobs SET state='retry',updated_at='2026-01-01T00:30:00.000Z'");
 assert.deepEqual((await indexHealth(f.env,now)).retry,{count:1,oldestQueuedAt:'2026-01-01T00:00:00.000Z',oldestAgeSeconds:3600});
 f.sql.exec("UPDATE index_jobs SET state='done'");
 assert.equal((await indexHealth(f.env,now)).retry.count,0);
 f.sql.exec("UPDATE index_jobs SET state='pending',stage='tagging',updated_at='2026-01-01T00:45:00.000Z'");
 assert.equal((await indexHealth(f.env,now)).tagging.oldestAgeSeconds,900);
});
