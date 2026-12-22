import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tag-fixture.js';
import { assignTag, createTag, mergeTag, tagImpact, updateTag } from '../src/tags/mutations.js';
import { CLEF_MODEL, prepareDocumentTags } from '../src/tags/engine.js';
import { setAutoTagging, setIndexQueuePaused } from '../src/background-controls.js';
import { tagBatch } from '../src/tags/catalog.js';
import { processIndexJobs } from '../src/indexing.js';
import { runGroupedOperation } from '../src/mcp.js';
import { webApi } from '../src/web-api.js';
import { webHmacHex } from '../src/web-keys.js';
import { WEB_COOKIE } from '../src/web-auth.js';
import type { Env } from '../src/types.js';

const vector = () => Array(512).fill(0.125) as number[];
type F = ReturnType<typeof fixture>;

function indexed(f: F, recordId: string) {
  const chunkId = 'chunk-' + recordId;
  f.db.prepare('INSERT OR IGNORE INTO index_jobs(id,record_id,revision,created_at) VALUES(?,?,1,?)')
    .run(crypto.randomUUID(), recordId, new Date().toISOString());
  f.db.prepare("INSERT OR IGNORE INTO search_chunks(chunk_id,record_id,revision,chunk_index,content) VALUES(?,?,1,0,'内容')")
    .run(chunkId, recordId);
  f.db.prepare("UPDATE index_jobs SET state='done',indexed_revision=1 WHERE record_id=?").run(recordId);
  return chunkId;
}

/** Fake models plus a single semantic neighbour. */
function fakes(f: F, neighbourId: string, chunkId: string, onClef: () => void = () => {}) {
  let clefCalls = 0;
  f.env.AI = {
    run: async (name: string, input: any) => {
      if (name !== CLEF_MODEL) return { data: input.input.map(() => ({ embedding: vector() })) };
      clefCalls++;
      onClef();
      return { answers: Object.fromEntries(Object.keys(input.questions).map(key => [key, { noul: 0.99 }])) };
    }
  } as unknown as Env['AI'];
  f.env.VECTORIZE = {
    upsert: async () => ({ mutationId: crypto.randomUUID() }),
    query: async () => ({ matches: [{ id: chunkId, score: 0.9, metadata: { record_id: neighbourId, revision: 1 } }] }),
    getByIds: async (ids: string[]) => ids.map(id => ({ id, values: vector() }))
  } as unknown as Env['VECTORIZE'];
  return { clefCalls: () => clefCalls };
}

async function pair(f: F) {
  const source = await f.record('源.md', '正文'), other = await f.record('邻.md', '正文');
  indexed(f, source);
  return { source, other, chunk: indexed(f, other) };
}

const link = (f: F, recordId: string, tagId: string, source: 'manual' | 'auto', confidence: number | null = null) =>
  f.db.prepare('INSERT INTO record_tags(record_id,tag_id,source,source_revision,confidence) VALUES(?,?,?,1,?)')
    .run(recordId, tagId, source, confidence);

const linked = (f: F, recordId: string, tagId: string) =>
  f.db.prepare('SELECT source,confidence FROM record_tags WHERE record_id=? AND tag_id=?').get(recordId, tagId);

const revision = (f: F, recordId: string) =>
  Number(f.db.prepare('SELECT metadata_revision AS n FROM records WHERE id=?').get(recordId)!.n);

test('removing a tag from one document keeps a neighbour tag the model still supports', async () => {
  const f = fixture();
  try {
    const tag = (await createTag(f.env, { name: '主题' })).item;
    const { source, other, chunk } = await pair(f);
    link(f, source, tag.id, 'manual');
    link(f, other, tag.id, 'auto', 0.9);
    const ai = fakes(f, other, chunk);
    await assignTag(f.env, source, { tagId: tag.id, action: 'remove', expectedMetadataRevision: revision(f, source) });
    assert.ok(ai.clefCalls() > 0);
    assert.equal(linked(f, other, tag.id)?.source, 'auto');
  } finally { f.db.close(); }
});

test('unrelated tag edits during classification do not discard the plan', async () => {
  const f = fixture();
  try {
    const tag = (await createTag(f.env, { name: '主题' })).item;
    const { source, other, chunk } = await pair(f);
    link(f, other, tag.id, 'manual');
    fakes(f, other, chunk, () => {
      f.db.prepare("INSERT INTO tags(id,name,normalized_name,created_at,updated_at) VALUES(?,?,?,'','')")
        .run(crypto.randomUUID(), '无关', '无关');
    });
    const plan = await prepareDocumentTags(f.env, source, [vector()]);
    await tagBatch(f.env, [...plan.guards, ...plan.statements]);
    assert.equal(linked(f, source, tag.id)?.source, 'auto');
  } finally { f.db.close(); }
});

test('merging into a fixed tag keeps automatic links as manual ones', async () => {
  const f = fixture();
  try {
    const smart = (await createTag(f.env, { name: '旧' })).item;
    const fixed = (await createTag(f.env, { name: '新', kind: 'fixed' })).item;
    const record = await f.record('笔记.md', '正文');
    link(f, record, smart.id, 'auto', 0.8);
    const preview = await tagImpact(f.env, smart.id, fixed.id);
    await mergeTag(f.env, smart.id, {
      targetId: fixed.id, expectedCatalogVersion: preview.catalogVersion,
      expectedMetadataRevision: preview.source.metadataRevision,
      expectedTargetRevision: preview.target!.metadataRevision
    });
    assert.equal(linked(f, record, fixed.id)?.source, 'manual');
    assert.equal(linked(f, record, fixed.id)?.confidence, null);
  } finally { f.db.close(); }
});

test('merging smart tags keeps the confidence of automatic links', async () => {
  const f = fixture();
  try {
    const from = (await createTag(f.env, { name: '旧' })).item;
    const into = (await createTag(f.env, { name: '新' })).item;
    const record = await f.record('笔记.md', '正文');
    link(f, record, from.id, 'auto', 0.8);
    const preview = await tagImpact(f.env, from.id, into.id);
    await mergeTag(f.env, from.id, {
      targetId: into.id, expectedCatalogVersion: preview.catalogVersion,
      expectedMetadataRevision: preview.source.metadataRevision,
      expectedTargetRevision: preview.target!.metadataRevision
    });
    assert.equal(linked(f, record, into.id)?.confidence, 0.8);
  } finally { f.db.close(); }
});

test('paused auto tagging never calls the classifier and keeps existing tags', async () => {
  const f = fixture();
  try {
    const tag = (await createTag(f.env, { name: '主题' })).item;
    const { source, other, chunk } = await pair(f);
    link(f, other, tag.id, 'auto', 0.9);
    const ai = fakes(f, other, chunk);
    await setAutoTagging(f.env, false);
    await assignTag(f.env, source, { tagId: tag.id, action: 'add', expectedMetadataRevision: revision(f, source) });
    await assignTag(f.env, source, { tagId: tag.id, action: 'remove', expectedMetadataRevision: revision(f, source) });
    await updateTag(f.env, tag.id, { name: '主题', description: '新定义', expectedMetadataRevision: 1 });
    const fresh = await f.record('新.md', '正文');
    f.db.prepare('INSERT INTO index_jobs(id,record_id,revision,created_at) VALUES(?,?,1,?)')
      .run(crypto.randomUUID(), fresh, new Date().toISOString());
    await processIndexJobs(f.env, 1, fresh);
    assert.equal(f.db.prepare('SELECT state FROM index_jobs WHERE record_id=?').get(fresh)?.state, 'done');
    assert.equal(ai.clefCalls(), 0);
    assert.equal(linked(f, other, tag.id)?.source, 'auto');
  } finally { f.db.close(); }
});

test('index diagnostics report whether auto tagging is enabled', async () => {
  const f = fixture();
  try {
    const read = async () => (await runGroupedOperation(f.env, ['notes:read'], 'agent', 'maintenance',
      { operation: 'index_diagnostics' }, {} as never));
    await setAutoTagging(f.env, false);
    assert.match(JSON.stringify(await read()), /"autoTagging":{"enabled":false}/);
  } finally { f.db.close(); }
});

test('pausing while a classification runs discards its result', async () => {
  const f = fixture();
  try {
    const tag = (await createTag(f.env, { name: '主题' })).item;
    const { source, other, chunk } = await pair(f);
    link(f, other, tag.id, 'manual');
    fakes(f, other, chunk, () => f.db.exec('UPDATE background_controls SET auto_tagging=0'));
    const plan = await prepareDocumentTags(f.env, source, [vector()]);
    await assert.rejects(tagBatch(f.env, [...plan.guards, ...plan.statements]), { code: 'METADATA_CONFLICT' });
    assert.equal(linked(f, source, tag.id), undefined);
  } finally { f.db.close(); }
});

test('a paused index queue keeps jobs until it is resumed', async () => {
  const f = fixture();
  try {
    const record = await f.record('新.md', '正文');
    fakes(f, record, 'none');
    f.db.prepare('INSERT INTO index_jobs(id,record_id,revision,created_at) VALUES(?,?,1,?)')
      .run(crypto.randomUUID(), record, new Date().toISOString());
    const state = () => f.db.prepare('SELECT state FROM index_jobs WHERE record_id=?').get(record)?.state;
    const call = async (operation: string) => JSON.stringify(await runGroupedOperation(
      f.env, ['notes:read', 'notes:write'], 'agent', 'maintenance', { operation }, {} as never));
    await setIndexQueuePaused(f.env, true);
    await processIndexJobs(f.env, 3);
    assert.match(await call('index_diagnostics'), /"paused":true/);
    assert.match(await call('index_pending'), /"paused":true/);
    assert.equal(state(), 'pending');
    await setIndexQueuePaused(f.env, false);
    await processIndexJobs(f.env, 3);
    assert.equal(state(), 'done');
  } finally { f.db.close(); }
});

test('a manual web retry still runs while the queue is paused', async () => {
  const f = fixture();
  try {
    const record = await f.record('新.md', '正文');
    fakes(f, record, 'none');
    f.db.prepare('INSERT INTO index_jobs(id,record_id,revision,created_at) VALUES(?,?,1,?)')
      .run(crypto.randomUUID(), record, new Date().toISOString());
    await setIndexQueuePaused(f.env, true);
    f.env.MCP_AUTH_SECRET = 's'.repeat(64);
    const token = 't'.repeat(43), now = Date.now();
    f.db.prepare('INSERT INTO web_sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
      .run('session', await webHmacHex(f.env.MCP_AUTH_SECRET, 'session', token), now, now, now + 60000);
    const background: Promise<unknown>[] = [];
    const response = await webApi.fetch(new Request('https://x.test/api/index/tasks/' + record + '/retry', {
      method: 'POST', body: '{}',
      headers: { cookie: WEB_COOKIE + '=' + token, origin: 'https://x.test', 'content-type': 'application/json' }
    }), f.env, { waitUntil: (work: Promise<unknown>) => background.push(work), passThroughOnException() {} } as unknown as ExecutionContext);
    assert.equal(response.status, 200);
    await Promise.all(background);
    assert.equal(f.db.prepare('SELECT state FROM index_jobs WHERE record_id=?').get(record)?.state, 'done');
  } finally { f.db.close(); }
});
