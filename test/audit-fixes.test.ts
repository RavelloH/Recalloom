import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tag-fixture.js';
import { createFolder, manageFolder } from '../src/storage/folders.js';
import { updateMeta } from '../src/storage/record-metadata.js';
import { mutateTasks } from '../src/storage/task-mutations.js';
import { exportSnapshot, importSnapshot } from '../src/backup.js';
import { createTag, updateTag } from '../src/tags/mutations.js';
import { CLEF_MODEL } from '../src/tags/engine.js';
import { deleteArchivedRecord } from '../src/lifecycle.js';
import { processIndexJobs } from '../src/indexing.js';
import { scheduleIndexWork, consumeIndexWake } from '../src/index-scheduler.js';
import { retryIndex } from '../src/index-observability.js';
import { setIndexQueuePaused } from '../src/background-controls.js';
import { webApi } from '../src/web-api.js';
import { webHmacHex } from '../src/web-keys.js';
import { WEB_COOKIE } from '../src/web-auth.js';
import type { Env } from '../src/types.js';

type F = ReturnType<typeof fixture>;
const vector = () => Array(512).fill(0.125) as number[];
const past = '2020-01-01T00:00:00.000Z';

function fakes(f: F, options: { visible?: () => boolean; onClef?: () => void; neighbour?: string } = {}) {
  let upserts = 0;
  f.env.AI = {
    run: async (name: string, input: any) => {
      if (name !== CLEF_MODEL) return { data: input.input.map(() => ({ embedding: vector() })) };
      options.onClef?.();
      return { answers: Object.fromEntries(Object.keys(input.questions).map(key => [key, { noul: 0.99 }])) };
    }
  } as unknown as Env['AI'];
  f.env.VECTORIZE = {
    upsert: async () => { upserts++; return { mutationId: crypto.randomUUID() }; },
    query: async () => ({ matches: options.neighbour
      ? [{ id: 'chunk-n', score: 0.9, metadata: { record_id: options.neighbour, revision: 1 } }] : [] }),
    getByIds: async (ids: string[]) => options.visible?.() === false ? [] : ids.map(id => ({ id, values: vector() })),
    deleteByIds: async () => ({})
  } as unknown as Env['VECTORIZE'];
  return { upserts: () => upserts };
}

const job = (f: F, recordId: string, extra = '') => {
  f.db.prepare('INSERT INTO index_jobs(id,record_id,revision,created_at) VALUES(?,?,1,?)')
    .run(crypto.randomUUID(), recordId, new Date().toISOString());
  if (extra) f.db.prepare('UPDATE index_jobs SET ' + extra + ' WHERE record_id=?').run(recordId);
};
const jobRow = (f: F, recordId: string) =>
  f.db.prepare('SELECT * FROM index_jobs WHERE record_id=?').get(recordId) as Record<string, unknown>;

/** Runs `effect` right before the next D1 batch, to interleave a competing writer. */
function beforeNextBatch(f: F, effect: () => void) {
  const batch = f.env.DB.batch.bind(f.env.DB);
  f.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
    f.env.DB.batch = batch;
    effect();
    return batch(statements);
  }) as typeof f.env.DB.batch;
}

async function webRequest(f: F, method: string, path: string, body: unknown) {
  f.env.MCP_AUTH_SECRET = 's'.repeat(64);
  const token = 't'.repeat(43), now = Date.now();
  f.db.prepare('INSERT OR IGNORE INTO web_sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
    .run('session', await webHmacHex(f.env.MCP_AUTH_SECRET, 'session', token), now, now, now + 60000);
  const background: Promise<unknown>[] = [];
  const response = await webApi.fetch(new Request('https://x.test/api' + path, {
    method, body: JSON.stringify(body),
    headers: { cookie: WEB_COOKIE + '=' + token, origin: 'https://x.test', 'content-type': 'application/json' }
  }), f.env, { waitUntil: (work: Promise<unknown>) => background.push(work), passThroughOnException() {} } as unknown as ExecutionContext);
  await Promise.all(background);
  return response;
}

test('concurrent folder moves cannot create a cycle', async () => {
  const f = fixture();
  try {
    const a = await createFolder(f.env, 'a', null), b = await createFolder(f.env, 'b', null);
    const results = await Promise.allSettled([
      manageFolder(f.env, a.id, { parentId: b.id }), manageFolder(f.env, b.id, { parentId: a.id })
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM folders WHERE parent_id IS NULL').get()?.n, 1);
  } finally { f.db.close(); }
});

test('a rename racing a content edit queues the newest revision', async () => {
  const f = fixture();
  try {
    const id = await f.record('旧.md', '正文');
    beforeNextBatch(f, () => f.db.prepare('UPDATE record_contents SET revision=2 WHERE record_id=?').run(id));
    await updateMeta(f.env, id, { name: '新.md' });
    assert.equal(jobRow(f, id).revision, 2);
  } finally { f.db.close(); }
});

test('transferring and deleting a task in one batch leaves an importable backup', async () => {
  const f = fixture(), target = fixture();
  try {
    const from = await f.list('甲.tasks', ['一', '二']), to = await f.list('乙.tasks', ['三']);
    const taskId = from.tasks[0]!.id;
    await mutateTasks(f.env, { requestId: 'r1', expectedRevisions: { [from.id]: 1, [to.id]: 1 }, operations: [
      { op: 'transfer', taskId, targetRecordId: to.id }, { op: 'delete', taskId }
    ] });
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM task_board_order WHERE task_id=?').get(taskId)?.n, 0);
    // Libraries already carrying an orphan rank must still export a valid backup.
    f.db.prepare('INSERT INTO task_board_order(task_id,record_id,position) VALUES(?,?,?)').run(taskId, to.id, 9999);
    const page = await exportSnapshot(f.env, null, 5);
    await importSnapshot(target.env, { pages: [page] }, false);
  } finally { f.db.close(); target.db.close(); }
});

test('restoring an automatic tag into a fixed tag keeps it as a manual one', async () => {
  const source = fixture(), target = fixture();
  try {
    const tag = (await createTag(source.env, { name: '主题' })).item;
    const record = await source.record('笔记.md', '正文');
    source.db.prepare("INSERT INTO record_tags(record_id,tag_id,source,source_revision,confidence) VALUES(?,?,'auto',1,0.9)")
      .run(record, tag.id);
    await createTag(target.env, { name: '主题', kind: 'fixed' });
    const page = await exportSnapshot(source.env, null, 5);
    await importSnapshot(target.env, { pages: [page] }, false);
    assert.deepEqual({ ...target.db.prepare('SELECT source,confidence FROM record_tags WHERE record_id=?').get(record) },
      { source: 'manual', confidence: null });
  } finally { source.db.close(); target.db.close(); }
});

test('an archived record does not block importing a folder with its name', async () => {
  const source = fixture(), target = fixture();
  try {
    await createFolder(source.env, '资料', null);
    await target.record('资料', '正文', 'document', 'archived');
    const page = await exportSnapshot(source.env, null, 5);
    await importSnapshot(target.env, { pages: [page] }, false);
  } finally { source.db.close(); target.db.close(); }
});

test('a record can be deleted again while its old vector cleanup is pending', async () => {
  const f = fixture();
  try {
    const id = await f.record('旧.md', '正文', 'document', 'archived');
    f.db.prepare("INSERT INTO vector_delete_jobs(record_id,chunk_ids,state,attempts,created_at) VALUES(?,?,'failed',10,?)")
      .run(id, JSON.stringify(['old-chunk']), past);
    await deleteArchivedRecord(f.env, id, 1, 1, false);
    const row = f.db.prepare('SELECT * FROM vector_delete_jobs WHERE record_id=?').get(id)!;
    assert.equal(row.state, 'pending');
    assert.equal(row.attempts, 0);
    assert.ok(JSON.parse(String(row.chunk_ids)).includes('old-chunk'));
    assert.ok(JSON.parse(String(row.chunk_ids)).includes(id + ':0'));
  } finally { f.db.close(); }
});

test('a manual retry continues through the queue while consumption is paused', async () => {
  const f = fixture();
  try {
    const record = await f.record('新.md', '正文'), other = await f.record('另.md', '正文');
    let visible = false;
    fakes(f, { visible: () => visible });
    job(f, record);
    job(f, other);
    const sent: { token: string }[] = [];
    f.env.INDEX_QUEUE = { send: async (message: { token: string }) => { sent.push(message); } } as unknown as Env['INDEX_QUEUE'];
    await setIndexQueuePaused(f.env, true);
    await webRequest(f, 'POST', '/index/tasks/' + record + '/retry', {});
    assert.equal(jobRow(f, record).state, 'retry');
    visible = true;
    f.db.prepare('UPDATE index_jobs SET next_retry_at=? WHERE record_id=?').run(past, record);
    f.db.exec("UPDATE index_wake SET state='idle',token=NULL,expires_at=NULL");
    await scheduleIndexWork(f.env);
    await consumeIndexWake(f.env, sent.at(-1));
    assert.equal(jobRow(f, record).state, 'done');
    assert.equal(jobRow(f, other).state, 'pending');
  } finally { f.db.close(); }
});

test('an expired lease is recovered and retryable while the queue is paused', async () => {
  const f = fixture();
  try {
    const record = await f.record('新.md', '正文'), other = await f.record('另.md', '正文');
    fakes(f);
    const stuck = `state='running',lease_token='x',lease_expires_at='${past}'`;
    job(f, record, stuck);
    job(f, other, stuck);
    await setIndexQueuePaused(f.env, true);
    await retryIndex(f.env, record);
    assert.equal(jobRow(f, record).state, 'pending');
    const sent: { token: string }[] = [];
    f.env.INDEX_QUEUE = { send: async (message: { token: string }) => { sent.push(message); } } as unknown as Env['INDEX_QUEUE'];
    await scheduleIndexWork(f.env);
    assert.equal(sent.length, 1);
    await consumeIndexWake(f.env, sent[0]);
    assert.equal(jobRow(f, other).state, 'retry');
    assert.equal(sent.length, 1);
  } finally { f.db.close(); }
});

test('retrying a failed visibility check uploads the vectors again', async () => {
  const f = fixture();
  try {
    const record = await f.record('新.md', '正文');
    let visible = false;
    const vectors = fakes(f, { visible: () => visible });
    job(f, record);
    await processIndexJobs(f.env, 1, record);
    f.db.prepare("UPDATE index_jobs SET state='failed' WHERE record_id=?").run(record);
    visible = true;
    const before = vectors.upserts();
    await retryIndex(f.env, record);
    await processIndexJobs(f.env, 1, record);
    assert.ok(vectors.upserts() > before);
    assert.equal(jobRow(f, record).state, 'done');
  } finally { f.db.close(); }
});

test('a tag conflict during a description edit is a metadata conflict', async () => {
  const f = fixture();
  try {
    const tag = (await createTag(f.env, { name: '主题' })).item;
    const source = await f.record('源.md', '正文'), other = await f.record('邻.md', '正文');
    for (const [id, chunk] of [[source, 'chunk-s'], [other, 'chunk-n']] as const) {
      job(f, id, "state='done',indexed_revision=1");
      f.db.prepare("INSERT INTO search_chunks(chunk_id,record_id,revision,chunk_index,content) VALUES(?,?,1,0,'内容')").run(chunk, id);
    }
    f.db.prepare("INSERT INTO record_tags(record_id,tag_id,source,source_revision) VALUES(?,?,'manual',1)").run(other, tag.id);
    fakes(f, { neighbour: other, onClef: () => f.db.exec('UPDATE background_controls SET auto_tagging=0') });
    await assert.rejects(updateMeta(f.env, source, { description: '新描述' }), { code: 'METADATA_CONFLICT' });
  } finally { f.db.close(); }
});

test('the web API accepts the longest allowed CJK document', async () => {
  const f = fixture();
  try {
    const response = await webRequest(f, 'POST', '/records', { name: '长.md', content: '长'.repeat(500000) });
    assert.equal(response.status, 201);
  } finally { f.db.close(); }
});

test('task mutations accept short task IDs', async () => {
  const f = fixture();
  try {
    const list = await f.list('甲.tasks', ['一', '二']);
    const [first, second] = list.tasks.map(task => task.id);
    const result = await mutateTasks(f.env, { requestId: 'r1', expectedRevisions: { [list.id]: 1 }, expectedOrderVersion:
      Number(f.db.prepare('SELECT version FROM task_order_state').get()!.version), operations: [
      { op: 'update', taskId: first!.slice(0, 8), changes: { title: '改' } },
      { op: 'place', taskId: second!.slice(0, 8), beforeTaskId: first!.slice(0, 8) }
    ] });
    assert.deepEqual(result.items.map(item => item.id), [second, first]);
  } finally { f.db.close(); }
});
