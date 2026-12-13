"""Live check of the Hermes provider against an isolated local Recalloom Worker.
Started by scripts/memory-provider-e2e.mjs with RECALLOOM_* set to a fresh Provider grant.
Real provider code and real Provider REST; only the curator model is scripted."""
from __future__ import annotations

import json
import uuid
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recalloom import RecalloomMemoryProvider  # noqa: E402


def scripted_model(prompt):
    """Creates one fact per user message that asks to remember something; ignores the rest."""
    payload = json.loads(prompt[1]['content'])
    ops = [{'op': 'create', 'type': 'preference', 'title': m['text'][:40], 'content': m['text'].replace('请记住：', ''), 'sourceIds': [m['id']]}
           for m in payload['messages'] if m['role'] == 'user' and m['text'].startswith('请记住：')]
    return json.dumps({'ops': ops}, ensure_ascii=False)


def main():
    with tempfile.TemporaryDirectory() as home:
        provider = RecalloomMemoryProvider(llm=scripted_model, autostart=False)
        assert provider.is_available(), 'configured from RECALLOOM_* environment'
        provider.initialize('live-session', hermes_home=home, platform='cli', agent_context='primary')
        worker = provider._worker
        turns = ['请记住：用户在 Recalloom 项目里用 pnpm 而不是 npm', '今天先看一下索引日志', '请记住：部署前必须先跑完整测试', '好的继续', '没别的了']
        for text in turns:
            provider.on_turn_start(1, text, previous_message='')
            provider.prefetch(text, session_id='live-session')
            provider.sync_turn(text, '收到。', session_id='live-session')
        result = worker.run_once()
        assert result == {'uploaded': 10, 'curated': 1}, result
        provider.on_turn_start(1, '项目里用哪个包管理器？', previous_message='')
        recalled = provider.prefetch('项目里用哪个包管理器？', session_id='live-session')
        assert 'pnpm' in recalled, recalled
        assert provider.recall_status() is None, "recall indicator must be silent by default"
        again = provider.prefetch('项目里用哪个包管理器？', session_id='live-session')
        assert 'pnpm' not in again, 'already-injected memory is not repeated in the same context'
        provider.on_session_switch('live-session-2', parent_session_id='live-session', reason='compression')
        assert 'pnpm' in provider.prefetch('项目里用哪个包管理器？', session_id='live-session-2'), 'after compression it is injected again'
        search = json.loads(provider.handle_tool_call('recalloom_memory_search', {'query': '部署前测试'}))
        assert '完整测试' in search['rendered'], search
        assert worker.run_once() == {'uploaded': 0, 'curated': 0}
        stats = provider.diagnostics()
        assert stats.get('batches') == 1 and stats.get('model_calls') == 1, stats
        provider.shutdown()
        token_file = Path(home) / 'recalloom' / 'token.json'
        assert token_file.exists(), 'refresh token persisted per profile'
        assert 'notes:write' in json.loads(token_file.read_text(encoding='utf8')).get('scope', ''), 'granted scope persisted'
        knowledge_flow(home)
        experience_flow(home)
        management_flow(home)
    print('PASS Hermes provider live E2E: local outbox, upload, server-built prompt, commit, recall, in-context dedupe, '
          'compression reset, search tool, token persistence, knowledge proxy (scope prompt, short IDs, create/read/edit, '
          'conflict, search, help), agent-reported experience (unverified label, laundering deferred)')


def experience_model(prompt):
    """V1.2: records the agent's report as an episode, and also tries to launder it into a fact."""
    payload = json.loads(prompt[1]['content'])
    user = [m['id'] for m in payload['messages'] if m['role'] == 'user']
    ops = []
    for m in payload['messages']:
        if m['role'] == 'assistant' and m['text'].startswith('已'):
            ops.append({'op': 'create', 'type': 'episode', 'title': 'Zephyr 索引迁移', 'content': '此前 Agent 报告：' + m['text'],
                        'reason': '后续继续迁移时需要', 'sourceIds': user + [m['id']]})
            ops.append({'op': 'create', 'type': 'fact', 'title': '分批迁移', 'content': '分批迁移在所有环境都有效', 'sourceIds': user + [m['id']]})
    return json.dumps({'ops': ops}, ensure_ascii=False)


def experience_flow(home: str) -> None:
    """A short "continue" plus a detailed report becomes an unverified episode that a later
    session recalls with its label; the laundered fact is deferred, not stored."""
    provider = RecalloomMemoryProvider(llm=experience_model, autostart=False)
    provider.initialize('live-exp', hermes_home=home, platform='cli', agent_context='primary')
    worker = provider._worker
    provider.on_turn_start(1, '继续', previous_message='')
    provider.prefetch('继续', session_id='live-exp')
    provider.sync_turn('继续', '已把 Zephyr 索引改为每 50 条分批迁移，原来的整表迁移超时失败；分批后 41 个分片全部完成。', session_id='live-exp')
    provider.on_session_end([])
    ran = worker.run_once()
    assert ran == {'uploaded': 2, 'curated': 1}, ran
    provider.on_session_switch('live-exp-2', parent_session_id='live-exp', reason='new')
    recalled = provider.prefetch('Zephyr 索引迁移进展怎么样？', session_id='live-exp-2')
    assert '[Agent-reported; unverified]' in recalled and '41 个分片' in recalled, recalled
    assert '所有环境都有效' not in recalled, 'a report next to "continue" never becomes a fact'
    search = json.loads(provider.handle_tool_call('recalloom_memory_search', {'query': '分批迁移 所有环境'}))
    assert '所有环境都有效' not in search['rendered'], search
    provider.shutdown()


def knowledge_flow(home: str) -> None:
    """A new session in the same profile: the cached scope selects the write prompt and the
    knowledge proxy runs the real MCP tool definitions. Synthetic data in a unique folder."""
    provider = RecalloomMemoryProvider(llm=scripted_model, autostart=False)
    provider.initialize('knowledge-session', hermes_home=home, platform='cli', agent_context='primary')
    block = provider.system_prompt_block()
    assert 'ORGANIZATION —' in block and 'KNOWLEDGE —' in block, block
    assert {'recalloom_knowledge', 'recalloom_knowledge_search', 'recalloom_knowledge_help'} <= {t['name'] for t in provider.get_tool_schemas()}

    def tool(name, **args):
        return json.loads(provider.handle_tool_call(name, args))

    ops = {o['name']: o for o in tool('recalloom_knowledge_help')['operations']}
    assert ops['create_record']['available'] and 'memory_create' not in ops, ops
    id_schema = tool('recalloom_knowledge_help', operation='edit_record')['arguments']['properties']['id']
    assert 'format' not in id_schema and '{8}' in id_schema['pattern'], id_schema
    name = 'E2E-' + uuid.uuid4().hex[:8]
    folder = tool('recalloom_knowledge', operation='create_folder', args={'name': name, 'description': 'Synthetic E2E data'})['result']
    body = '# Zephyr cache\n\n' + '\n'.join(f'- shard note {i}' for i in range(450)) + '\n\nZephyr warmup uses 37 shards.'
    created = tool('recalloom_knowledge', operation='create_record', args={'name': 'zephyr.md', 'folderId': folder['id'][:8], 'content': body})['result']
    short = created['id'][:8]
    read = tool('recalloom_knowledge', operation='read_record', args={'id': short})['result']
    assert read['id'] == created['id'] and read['path'] == f'/{name}/zephyr.md' and read['returnedLines'] == 400, {k: read[k] for k in ('path', 'returnedLines')}
    edited = tool('recalloom_knowledge', operation='edit_record', args={'id': short, 'expectedRevision': 1, 'mode': 'replace',
                                                                        'oldText': '37 shards', 'newText': '41 shards'})['result']
    assert edited['revision'] == 2, edited
    stale = tool('recalloom_knowledge', operation='edit_record', args={'id': short, 'expectedRevision': 1, 'mode': 'append', 'content': 'x'})
    assert stale['error']['code'] == 'VERSION_CONFLICT' and stale['error']['retryable'], stale
    duplicate = tool('recalloom_knowledge', operation='create_record', args={'name': 'zephyr.md', 'folderId': folder['id']})
    assert duplicate['error']['code'] == 'PATH_CONFLICT', duplicate
    found = tool('recalloom_knowledge_search', query='Zephyr warmup', mode='literal')
    assert any(i['path'] == f'/{name}/zephyr.md' and i['revision'] == 2 and len(i['id']) < 36 for i in found['items']), found
    tail = tool('recalloom_knowledge', operation='read_record', args={'id': short, 'lineStart': 440, 'maxLines': 20})['result']
    assert '41 shards' in tail['content'], tail
    missing = tool('recalloom_knowledge', operation='read_record', args={'id': '0000ffff'})
    assert missing['error']['code'] == 'ID_NOT_FOUND', missing
    provider.shutdown()



def management_flow(home: str) -> None:
    provider = RecalloomMemoryProvider(llm=scripted_model, autostart=False)
    provider.initialize('management-session', hermes_home=home, platform='cli', agent_context='primary')
    def call(operation, **args):
        return json.loads(provider.handle_tool_call('recalloom_memory', {'operation': operation, 'args': args}))
    assert 'recalloom_memory' in {t['name'] for t in provider.get_tool_schemas()}
    ops = {o['name'] for o in call('help')['operations']}
    assert {'memory_record', 'memory_archive', 'memory_restore', 'memory_scene_create'} <= ops, ops
    marker = uuid.uuid4().hex[:12]
    created = call('memory_record', requestId='record-'+marker, type='experience', title='Live agent record '+marker,
                   content='Synthetic agent observation '+marker, reason='Provider management integration')['result']['items'][0]
    eid = created['id']
    assert call('memory_read', id=eid[:8])['result']['freshness'] == 'unverified'
    call_result = call('memory_archive', id=eid[:8], expectedStateRevision=created['stateRevision'], reason='Test archive')
    assert 'result' in call_result, call_result
    archived = call('memory_read', id=eid[:8], includeArchived=True)['result']
    assert archived['lifecycle'] == 'archived', archived
    restored = call('memory_restore', id=eid[:8], expectedStateRevision=archived['state_revision'], reason='Test restore')
    assert 'result' in restored, restored
    scene = call('memory_scene_create', requestId='scene-'+marker, kind='persistent', name='Live scene '+marker)['result']
    cp = call('memory_scene_checkpoint', id=scene['id'][:8], expectedStateRevision=scene['stateRevision'],
              expectedCheckpointRevision=None, reported=[{'text': 'Synthetic report', 'sourceIds': []}])
    assert cp['result']['checkpoint']['reported'][0]['text'] == 'Synthetic report', cp
    provider.shutdown()
    print('PASS live active Memory management: help, record, read, archive, restore, scene and checkpoint')


if __name__ == '__main__':
    main()
