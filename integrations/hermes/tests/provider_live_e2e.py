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
    print('PASS Hermes provider live E2E: local outbox, upload, server-built prompt, commit, recall, in-context dedupe, '
          'compression reset, search tool, token persistence, knowledge proxy (scope prompt, short IDs, create/read/edit, '
          'conflict, search, help)')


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


if __name__ == '__main__':
    main()
