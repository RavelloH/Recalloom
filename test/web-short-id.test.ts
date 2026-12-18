import test from 'node:test';
import assert from 'node:assert/strict';
import {memoryFixture} from './memory-fixture.js';
import {createRecord} from '../src/storage.js';
import {webApi} from '../src/web-api.js';
import {WEB_COOKIE} from '../src/web-auth.js';
import {webHmacHex} from '../src/web-keys.js';

test('authenticated record reads accept unique short IDs without changing canonical IDs or read options',async()=>{
 const f=memoryFixture();
 try{
  const secret='web short ID test key',token='s'.repeat(43),now=Date.now();
  const env={...f.env,MAIN_SECRET:secret};
  f.sql.prepare('INSERT INTO web_sessions(id,token_hash,created_at,last_seen_at,expires_at,user_agent_hint) VALUES(?,?,?,?,?,?)')
   .run('short-id-session',await webHmacHex(secret,'session',token),now,now,now+86400000,'test');
  const record=await createRecord(env,{name:'Short link.md',content:'first\nsecond\nthird'});
  const id=record.id,prefix=id.slice(0,8);
  const get=(ref:string,authenticated=true)=>webApi.fetch(new Request('https://example.test/api/records/'+ref,{
   headers:authenticated?{cookie:WEB_COOKIE+'='+token}:{}
  }),env);
  const full=await get(id);
  assert.equal(full.status,200);
  const expected=await full.json();
  for(const ref of [prefix,prefix.toUpperCase(),id.slice(0,13)]){
   const result=await get(ref);
   assert.equal(result.status,200);
   assert.deepEqual(await result.json(),expected);
  }
  const partial=await get(prefix+'?revision=1&lineStart=2&maxLines=1');
  assert.equal(partial.status,200);
  const data=await partial.json() as any;
  assert.equal(data.id,id);
  assert.equal(data.content,'second');
  assert.equal(data.revision,1);
  const meta=await get(prefix+'?metadataOnly=true');
  assert.equal(meta.status,200);
  const metadata=await meta.json() as any;
  assert.equal(metadata.id,id);
  assert.ok(!('content' in metadata));
  assert.equal((await get(prefix,false)).status,401);
  const missing=await get('00000000');
  assert.equal(missing.status,404);
  assert.equal((await missing.json() as any).code,'ID_NOT_FOUND');
  assert.equal((await get(prefix.slice(0,7))).status,400);

  // Collisions are evaluated against the same knowledge family as MCP.
  const colliding=prefix+'-'+(id[9]==='a'?'bbbb':'aaaa')+'-4111-8111-111111111111';
  f.sql.prepare("INSERT INTO folders(id,parent_id,name,description,created_at,updated_at) VALUES(?,NULL,?,'','t','t')")
   .run(colliding,'Collision');
  const ambiguous=await get(prefix);
  assert.equal(ambiguous.status,409);
  assert.equal((await ambiguous.json() as any).code,'AMBIGUOUS_ID');
  assert.deepEqual(await (await get(id.slice(0,13))).json(),expected);
  assert.deepEqual(await (await get(id)).json(),expected);
  assert.equal((await get(colliding.slice(0,13))).status,404,'folder aliases cannot read records');
 }finally{f.sql.close();}
});
