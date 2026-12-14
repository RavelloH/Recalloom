import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readdirSync,copyFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {memoryFixture} from '../test/memory-fixture.js';
import {commitMemoryMutation} from '../src/memory/store.js';

// Local-only D1 upgrade drill; no cloud bindings, credentials or user data.
const root=resolve('.'),tmp=mkdtempSync(join(tmpdir(),'recalloom-memory-v2-upgrade-'));
const state=join(tmp,'state'),legacy=join(tmp,'legacy'),config=join(tmp,'wrangler.json');
const migrations=join(root,'migrations');
const fixture=memoryFixture('0037_memory_index_read_efficiency.sql');
const f=fixture,ts='2026-01-01T00:00:00.000Z';
const quote=(v:unknown)=>v===null?'NULL':typeof v==='number'?String(v):"'"+String(v).replaceAll("'","''")+"'";
function configure(dir:string){writeFileSync(config,JSON.stringify({name:'memory-v2-upgrade-test',compatibility_date:'2026-10-26',d1_databases:[{binding:'DB',database_name:'memory-v2-upgrade-test',database_id:'00000000-0000-0000-0000-000000000000',migrations_dir:dir}]}));}
function wr(...cmd:string[]){
 const args=[join(root,'node_modules','wrangler','bin','wrangler.js'),'d1',...cmd,'--local','--persist-to',state,'--config',config];
 assert.ok(!args.includes('--remote'));
 const r=spawnSync(process.execPath,args,{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024});
 if(r.error)throw r.error;
 assert.equal(r.status,0,String(r.stdout)+String(r.stderr));
 return r.stdout;
}
function query(sql:string){const result=JSON.parse(wr('execute','DB','--json','--command',sql));return result.map((x:any)=>{assert.ok(x.success);return x.results;});}
const range={start:{kind:'known',at:'2025-01-01T00:00:00.000Z'},end:{kind:'known',at:'2025-02-01T00:00:00.000Z'},precision:'day'};
async function create(name:string,options:Record<string,unknown>={}){
 await f.source('s-'+name,name+' body');
 return (await f.create('m-'+name,'s-'+name,name+' body',{title:name,subjectId:name,...options})).items[0]!.id;
}
try{
 mkdirSync(legacy);
 for(const name of readdirSync(migrations).filter(n=>n.endsWith('.sql')&&n.slice(0,4)<='0037'))copyFileSync(join(migrations,name),join(legacy,name));
 const active=await create('Active'),retired=await create('Retired',{historical:true,time:range}),disputed=await create('Disputed'),unknown=await create('Unknown'),timeline=await create('Timeline',{time:range});
 await f.source('s-next','Timeline new value');
 await commitMemoryMutation(f.env,f.owner,{mutationId:'m-next',operations:[{op:'supersede',targetId:timeline,expectedStateRevision:1,content:'Timeline new value',reason:'Changed',sourceIds:['s-next'],time:{start:{kind:'known',at:'2025-02-01T00:00:00.000Z'},end:{kind:'unbounded'},precision:'day'}}]});
 f.sql.prepare("UPDATE memory_assertions SET disposition='disputed' WHERE entry_id=?").run(disputed);
 f.sql.prepare("UPDATE memory_assertions SET disposition='withdrawn' WHERE entry_id=?").run(unknown);
 for(const id of [active,retired,disputed,unknown]){
  f.sql.prepare("UPDATE memory_entries SET status='withdrawn',state_revision=2 WHERE id=?").run(id);
  f.sql.prepare("INSERT INTO memory_events(scope_id,entry_id,kind,actor_id,reason,recorded_at) VALUES('owner',?,'withdraw','legacy-owner','Archive fixture',?)").run(id,ts);
 }
 f.sql.prepare("UPDATE memory_index_jobs SET state='done',published_generation=generation,published_hash='test-hash',vector_ids=? WHERE entry_id=?").run(JSON.stringify(['legacy-vector']),timeline);
 const scene='aaaaaaaa-1111-4111-8111-111111111111',archived='bbbbbbbb-1111-4111-8111-111111111111';
 f.sql.prepare("INSERT INTO memory_scenes(scope_id,id,kind,name,status,state_revision,created_at,updated_at) VALUES('owner',?,'persistent','Legacy project','dormant',5,?,?)").run(scene,ts,ts);
 f.sql.prepare("INSERT INTO memory_scenes(scope_id,id,kind,name,status,state_revision,created_at,updated_at) VALUES('owner',?,'persistent','Archived project','archived',2,?,?)").run(archived,ts,ts);
 f.sql.prepare("INSERT INTO memory_scene_members VALUES('owner',?,?,?)").run(scene,timeline,ts);
 f.sql.prepare("INSERT INTO memory_checkpoints(scope_id,scene_id,verified_json,source_ids,state_revision,updated_at) VALUES('owner',?,?,?,?,?)").run(scene,JSON.stringify([{text:'Verified synthetic result',sourceIds:['s-next']}]),JSON.stringify(['s-next']),4,ts);
 f.sql.prepare("INSERT INTO memory_grants(scope_id,grant_id,actor_id,capabilities,created_at,last_seen_at,revoked_at) VALUES('owner','legacy-grant','legacy-agent',?,?,?,NULL)").run('["memory:read","memory:write"]',ts,ts);
 f.sql.prepare("INSERT INTO memory_tombstones VALUES('owner','source','old-forgotten-source',?)").run(ts);
 const tables=['memory_entries','memory_sources','memory_revisions','memory_assertions','memory_evidence','memory_mutations','memory_events','memory_grants','memory_tombstones','memory_scenes','memory_scene_members','memory_checkpoints','memory_index_jobs'];
 const snapshots=new Map(tables.map(t=>[t,f.sql.prepare('SELECT * FROM '+t+' WHERE scope_id=\'owner\' ORDER BY 1,2,3').all().map(x=>({...x}))]));
 const inserts=tables.flatMap(t=>snapshots.get(t)!.map(row=>'INSERT INTO '+t+'('+Object.keys(row).join(',')+') VALUES('+Object.values(row).map(quote).join(',')+');'));
 const seed=join(tmp,'fixture.sql');writeFileSync(seed,inserts.join('\n'));
 configure(legacy);wr('migrations','apply','DB');wr('execute','DB','--file',seed);
 configure(migrations);wr('migrations','apply','DB');
 // Compare every original column of every seeded row, not only counts.
 const after=query(tables.map(t=>'SELECT '+Object.keys(snapshots.get(t)![0]??{}).join(',')+' FROM '+t+" WHERE scope_id='owner' ORDER BY 1,2,3").join(';'));
 for(let i=0;i<tables.length;i++)assert.deepEqual(after[i],snapshots.get(tables[i]!),tables[i]);
 const [states,scenes,terms,history,cp,foreign,applied]=query("SELECT id,archived_from FROM memory_entries WHERE status='withdrawn';SELECT id,archived_from,aliases_json FROM memory_scenes ORDER BY id;SELECT term,scene_id FROM memory_scene_terms;SELECT scene_id,stream,revision FROM memory_scene_history ORDER BY scene_id,stream;SELECT reported_json FROM memory_checkpoints;PRAGMA foreign_key_check;SELECT count(*) AS n FROM d1_migrations");
 assert.deepEqual(Object.fromEntries(states.map((x:any)=>[x.id,x.archived_from])),{[active]:'active',[retired]:'retired',[disputed]:'disputed',[unknown]:null});
 assert.ok(scenes.every((x:any)=>x.archived_from===null&&x.aliases_json==='[]'));
 assert.deepEqual(terms,[{term:'legacy project',scene_id:scene}]);
 assert.deepEqual(history,[{scene_id:scene,stream:'checkpoint',revision:4},{scene_id:scene,stream:'scene',revision:5},{scene_id:archived,stream:'scene',revision:2}]);
 assert.deepEqual(cp,[{reported_json:'[]'}]);assert.deepEqual(foreign,[]);assert.equal(applied[0].n,42);
 wr('migrations','apply','DB');
 assert.equal(query('SELECT count(*) AS n FROM d1_migrations')[0][0].n,42);
 console.log('PASS local Wrangler D1 0037 → 0042: '+tables.length+' original tables preserved, 4 legacy archive states, 2 scenes, checkpoint baselines, grant, tombstone, vector manifest, no-op reapply, foreign keys intact');
}finally{f.sql.close();rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
