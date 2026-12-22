"""Unit tests for the Recalloom Hermes provider with a fake server (stdlib unittest).
Run: python -m unittest discover -s integrations/hermes/tests -t integrations/hermes"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import sqlite3
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recalloom import RecalloomMemoryProvider  # noqa: E402
from recalloom.client import RecalloomClient, RecalloomError, TokenStore, cached_scope  # noqa: E402
from recalloom.store import Outbox
from recalloom.worker import CurationWorker, defer_all  # noqa: E402


class FakeServer:
    """Records Provider REST calls; scripted responses per path."""

    def __init__(self):
        self.calls: list[tuple[str, str, dict]] = []
        self.fail: dict[str, list[RecalloomError]] = {}
        self.candidate_sets = 0
        self.pending: list[dict] = []

    def call(self, method, path, body=None, timeout=10.0):
        self.calls.append((method, path, body or {}))
        if self.fail.get(path):
            raise self.fail[path].pop(0)
        if path == 'context/search':
            return {'items': [{'id': '11111111-1111-4111-8111-111111111111', 'semanticRevision': 2}],
                    'rendered': '<recalloom-memory>\n- Atlas: 16GB\n</recalloom-memory>'}
        if path == 'interactions/append':
            self.pending.extend(body['messages'])
            return {'accepted': len(body['messages'])}
        if path == 'mutations/candidates':
            if not self.pending:
                return {'candidateSetId': None}
            self.candidate_sets += 1
            ids = [f'm{i + 1}' for i in range(len(self.pending))]
            return {'candidateSetId': f'00000000-0000-4000-8000-{self.candidate_sets:012d}',
                    'prompt': [{'role': 'system', 'content': 'x'}, {'role': 'user', 'content': json.dumps({'messages': [{'id': i} for i in ids]})}]}
        if path == 'mutations/commit':
            self.pending = []
            return {'mutationId': 'cs:x', 'items': []}
        raise AssertionError(path)

    def paths(self):
        return [p for _, p, _ in self.calls]

    def last_commit(self):
        return [b for _, p, b in self.calls if p == 'mutations/commit'][-1]


class UploadLimitTests(unittest.TestCase):
    """The server rejects a message over 16 KiB and a request body over 64000 bytes."""

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.outbox = Outbox(Path(self.home.name) / 'outbox.db')
        self.bodies: list[dict] = []
        test = self

        class Strict:
            def call(self, method, path, body=None, timeout=10.0):
                if path != 'interactions/append':
                    return {'candidateSetId': None}
                if len(json.dumps(body, ensure_ascii=False).encode()) > 64000:
                    raise RecalloomError(413, 'PAYLOAD_TOO_LARGE')
                if len(body['messages']) > 50 or any(len(m['text'].encode()) > 16384 for m in body['messages']):
                    raise RecalloomError(422, 'INVALID_ARGUMENT')
                test.bodies.append(body)
                return {'accepted': len(body['messages'])}

        self.worker = CurationWorker(self.outbox, Strict(), lambda p: '', lambda target, name: threading.Thread(target=target))

    def tearDown(self):
        self.outbox.close()
        self.home.cleanup()

    def sent(self, session):
        return [m for b in self.bodies if b['sessionId'] == session for m in b['messages']]

    def test_oversized_message_is_split_without_losing_content(self):
        big = ''.join(f'第{i}行 内容 "引号"\n' for i in range(3000))  # ~70 KiB
        self.outbox.append_turn('a', [('user', big), ('assistant', '好的')], '2026-12-05T02:00:00.000Z', 'UTC')
        self.outbox.append_turn('b', [('user', '后续消息')], '2026-12-05T02:00:00.000Z', 'UTC')
        self.assertGreater(self.worker.upload(), 3)
        parts = self.sent('a')[:-1]
        self.assertEqual(''.join(m['text'] for m in parts), big)
        self.assertEqual(len({m['hostId'] for m in parts}), len(parts))
        self.assertEqual([m['seq'] for m in self.sent('a')], list(range(1, len(parts) + 2)))
        self.assertEqual(self.sent('b')[0]['hostId'], 'b:1', 'normal messages keep their host ID')
        self.assertEqual([m['text'] for m in self.sent('b')], ['后续消息'])
        self.assertEqual(self.outbox.pending_uploads(), [])

    def test_large_pending_batch_is_sent_within_the_body_budget(self):
        for i in range(12):
            self.outbox.append_turn('a', [('user', 'x' * 15000)], '2026-12-05T02:00:00.000Z', 'UTC')
        self.assertEqual(self.worker.upload(), 12)
        self.assertEqual([m['seq'] for m in self.sent('a')], list(range(1, 13)))

    def test_control_characters_that_inflate_json_are_split_too(self):
        text = '\x01' * 16000
        self.outbox.append_turn('a', [('user', text)], '2026-12-05T02:00:00.000Z', 'UTC')
        self.assertGreater(self.worker.upload(), 1)
        self.assertEqual(''.join(m['text'] for m in self.sent('a')), text)


class ProviderTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('RECALLOOM_PREFETCH_TIMEOUT', None)
        os.environ.pop('RECALLOOM_RECALL_INDICATOR', None)
        os.environ.update({'RECALLOOM_BASE_URL': 'https://recalloom.test', 'RECALLOOM_CLIENT_ID': 'client', 'RECALLOOM_REFRESH_TOKEN': 'seed'})
        self.server = FakeServer()
        self.replies: list[str] = []
        self.model_calls = 0

        def llm(prompt):
            self.model_calls += 1
            if not self.replies:
                raise TimeoutError('model down')
            return self.replies.pop(0)
        self.provider = RecalloomMemoryProvider(llm=llm, client=self.server, autostart=False)

    def tearDown(self):
        self.provider.shutdown()
        self.home.cleanup()

    def init(self, context='primary'):
        self.provider.initialize('session-1', hermes_home=self.home.name, platform='cli', agent_context=context)
        return self.provider._worker

    def turn(self, user='Atlas 升级到了 16GB', reply='好的', **author):
        self.provider.on_turn_start(1, user, previous_message='', **author)
        injected = self.provider.prefetch(user, session_id='session-1')
        self.provider.sync_turn(user, reply, session_id='session-1', turn_author=author.get('turn_author'))
        return injected

    def test_turn_flow_persists_locally_then_uploads_and_curates_once(self):
        worker = self.init()
        injected = self.turn()
        self.assertIn('<recalloom-memory>', injected)
        self.assertIsNone(self.provider.recall_status(), 'recall is silent by default')
        self.assertEqual(self.server.paths(), ['context/search'], 'hooks never upload synchronously')
        self.replies = ['{"ops":[]}']
        for _ in range(4):
            self.turn()
        self.assertEqual(worker.run_once(), {'uploaded': 10, 'curated': 1})
        self.assertEqual(self.server.paths().count('mutations/commit'), 1)
        self.assertEqual(self.model_calls, 1)
        self.assertEqual(self.server.last_commit()['reply'], '{"ops":[]}')

    def test_injected_entries_are_excluded_until_the_context_is_replaced(self):
        self.init()
        self.turn()
        self.turn()
        second = [b for _, p, b in self.server.calls if p == 'context/search'][1]
        self.assertEqual(second['exclude'], ['11111111-1111-4111-8111-111111111111@2'])
        self.provider.on_session_switch('session-2', parent_session_id='session-1', reason='compression')
        self.provider.prefetch('again', session_id='session-2')
        third = [b for _, p, b in self.server.calls if p == 'context/search'][2]
        self.assertEqual(third['exclude'], [])

    def test_v12_trust_labels_pass_through_and_a_trust_change_reinjects(self):
        # A V1.2 server adds `trust` per item and labels unverified reports in `rendered`.
        # This provider predates both: it must inject the labelled text unchanged and keep
        # deduplicating by id@semanticRevision, so a trust change (new revision) reinjects.
        revision = {'n': 3}
        original = self.server.call

        def call(method, path, body=None, timeout=10.0):
            if path == 'context/search':
                self.server.calls.append((method, path, body or {}))
                return {'items': [{'id': '22222222-2222-4222-8222-222222222222', 'semanticRevision': revision['n'],
                                   'trust': {'freshness': 'unverified', 'reportedBy': 'another-client'}}],
                        'rendered': '<recalloom-memory>\n- [Reported by another agent; unverified] 迁移: 此前 Agent 报告：完成。\n</recalloom-memory>'}
            return original(method, path, body, timeout)
        self.server.call = call
        self.init()
        injected = self.turn()
        self.assertIn('[Reported by another agent; unverified]', injected)
        self.turn()
        second = [b for _, p, b in self.server.calls if p == 'context/search'][1]
        self.assertEqual(second['exclude'], ['22222222-2222-4222-8222-222222222222@3'])
        revision['n'] = 4
        self.turn()
        third = [b for _, p, b in self.server.calls if p == 'context/search'][2]
        self.assertEqual(third['exclude'], ['22222222-2222-4222-8222-222222222222@3'], 'the new revision is not excluded')

    def test_prefetch_timeout_defaults_to_three_seconds(self):
        self.init()
        self.assertEqual(self.provider._prefetch_timeout, 3.0)
        self.assertIn('<recalloom-memory>', self.turn())
        self.assertEqual(self.server.calls[0][2]['deadlineMs'], 2700)

    def test_prefetch_timeout_env_fallback_caps_server_deadline(self):
        with patch.dict(os.environ, {'RECALLOOM_PREFETCH_TIMEOUT': '6.5'}):
            self.init()
        self.assertEqual(self.provider._prefetch_timeout, 6.5)
        self.assertIn('<recalloom-memory>', self.turn())
        self.assertEqual(self.server.calls[0][2]['deadlineMs'], 5000)

    def test_panel_config_overrides_legacy_env_and_preserves_false(self):
        self.provider.save_config({'prefetch_timeout': '2.5', 'recall_indicator': False}, self.home.name)
        with patch.dict(os.environ, {'RECALLOOM_PREFETCH_TIMEOUT': '6.5', 'RECALLOOM_RECALL_INDICATOR': 'true'}):
            self.init()
        self.assertEqual(self.provider._prefetch_timeout, 2.5)
        self.assertIn('<recalloom-memory>', self.turn())
        self.assertIsNone(self.provider.recall_status())
        self.assertEqual(self.server.calls[0][2]['deadlineMs'], 2200)

    def test_recall_indicator_opt_in_and_no_stale_status(self):
        self.provider.save_config({'recall_indicator': True}, self.home.name)
        self.init()
        self.assertIn('<recalloom-memory>', self.turn())
        self.assertEqual(self.provider.recall_status().count, 1)
        self.server.fail['context/search'] = [RecalloomError(0, 'NETWORK')]
        self.assertEqual(self.turn(), '')
        self.assertIsNone(self.provider.recall_status())

    def test_indicator_env_fallback_and_boolean_parsing(self):
        from recalloom import _recall_indicator
        for value in (False, 'false', '0', 'off', 'no'):
            self.assertFalse(_recall_indicator(value))
        for value in (True, 'true', '1', 'on', 'yes'):
            self.assertTrue(_recall_indicator(value))
        with self.assertLogs('recalloom.provider', level='WARNING'):
            self.assertFalse(_recall_indicator('invalid'))
        with patch.dict(os.environ, {'RECALLOOM_RECALL_INDICATOR': 'true'}):
            self.init()
        self.turn()
        self.assertEqual(self.provider.recall_status().count, 1)

    def test_config_schema_and_partial_save(self):
        schema = {f['key']: f for f in self.provider.get_config_schema()}
        self.assertEqual(schema['recall_indicator']['type'], 'boolean')
        self.assertFalse(schema['recall_indicator']['default'])
        self.assertEqual(schema['prefetch_timeout']['type'], 'number')
        self.assertEqual(schema['prefetch_timeout']['minimum'], 0.5)
        self.assertEqual(schema['prefetch_timeout']['maximum'], 8.0)
        self.provider.save_config({'prefetch_timeout': 4.0, 'curator_model': 'test-model'}, self.home.name)
        self.provider.save_config({'recall_indicator': 'false', 'refresh_token': 'fixture-secret'}, self.home.name)
        config = json.loads((Path(self.home.name) / 'recalloom.json').read_text())
        self.assertEqual(config, {'prefetch_timeout': 4.0, 'curator_model': 'test-model', 'recall_indicator': False})
        self.init()
        self.assertEqual(self.provider._config['refresh_token'], 'seed')
        self.assertEqual(self.provider._prefetch_timeout, 4.0)

    def test_non_object_config_uses_defaults(self):
        (Path(self.home.name) / 'recalloom.json').write_text('[]')
        self.init()
        self.assertEqual(self.provider._prefetch_timeout, 3.0)
        self.assertFalse(self.provider._recall_indicator)

    def test_prefetch_timeout_invalid_values_use_default(self):
        from recalloom import _prefetch_timeout
        for value in ('0', '-1', 'nan', 'inf', 'abc', '9', '0.2'):
            with self.subTest(value=value), self.assertLogs('recalloom.provider', level='WARNING'):
                self.assertEqual(_prefetch_timeout(value), 3.0)
        self.assertEqual(_prefetch_timeout('2.5'), 2.5)
        self.assertEqual(_prefetch_timeout('0.5'), 0.5)
        self.assertEqual(_prefetch_timeout('8'), 8.0)

    def test_prefetch_timeout_reads_profile_scope(self):
        with patch('recalloom._hermes_secret', side_effect=lambda name: {
                'RECALLOOM_PREFETCH_TIMEOUT': '4.2'}.get(name)):
            self.init()
        self.assertEqual(self.provider._prefetch_timeout, 4.2)
        self.assertIn('<recalloom-memory>', self.turn())
        self.assertEqual(self.server.calls[0][2]['deadlineMs'], 3900)

    def test_late_prefetch_cannot_inject_or_block_next_turn(self):
        import threading
        from unittest.mock import patch
        worker = self.init()
        entered, release, finished = threading.Event(), threading.Event(), threading.Event()
        original = self.server.call

        def slow(*args, **kwargs):
            entered.set()
            try:
                release.wait(2)
                return original(*args, **kwargs)
            finally:
                finished.set()

        self.server.call = slow
        try:
            with patch.object(self.provider, '_prefetch_timeout', 0.1):
                self.provider.on_turn_start(1, 'Atlas')
                started = time.monotonic()
                self.assertEqual(self.provider.prefetch('Atlas'), '')
                self.assertLess(time.monotonic() - started, 0.5)
                self.assertTrue(entered.is_set())
                self.provider.on_turn_start(2, 'Orion')
                self.assertEqual(self.provider.prefetch('Orion'), '')
                release.set()
                self.assertTrue(finished.wait(1))
                self.assertTrue(self.provider._prefetch_inflight.acquire(timeout=1))
                self.provider._prefetch_inflight.release()
                self.assertIsNone(self.provider.recall_status())
                self.assertEqual(self.provider._outbox.injected('session-1'), [])
        finally:
            release.set()
        self.server.call = original
        self.provider.on_turn_start(3, 'Atlas')
        self.assertIn('<recalloom-memory>', self.provider.prefetch('Atlas'))

    def test_recall_failure_injects_nothing_and_never_raises(self):
        self.init()
        self.server.fail['context/search'] = [RecalloomError(0, 'NETWORK')]
        self.assertEqual(self.turn(), '')
        self.assertIsNone(self.provider.recall_status())
        self.turn()
        exclude = [b for _, p, b in self.server.calls if p == 'context/search'][1]['exclude']
        self.assertEqual(exclude, [], 'a timed-out recall is never recorded as injected')

    def test_non_primary_contexts_and_bots_neither_read_nor_write(self):
        worker = self.init('cron')
        self.assertEqual(self.turn(), '')
        self.assertEqual(worker.run_once(), {'uploaded': 0, 'curated': 0})
        self.assertEqual(self.server.calls, [])
        # Schemas are collected before initialize(), so they are always listed; calls are refused.
        # Unknown scope (no token yet) lists memory tools plus the knowledge read surface.
        self.assertEqual(len(self.provider.get_tool_schemas()), 5)
        self.assertIn('MEMORY_DISABLED_IN_THIS_CONTEXT', self.provider.handle_tool_call('recalloom_memory_search', {'query': 'x'}))
        self.assertIn('MEMORY_DISABLED_IN_THIS_CONTEXT', self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'read_record', 'args': {}}))
        self.assertIn('MEMORY_DISABLED_IN_THIS_CONTEXT', self.provider.handle_tool_call('recalloom_remember', {}))

    def test_bot_author_turns_are_not_captured(self):
        worker = self.init()
        self.provider.on_turn_start(1, 'hi', author_is_bot=True)
        self.assertEqual(self.provider.prefetch('hi'), '')
        self.provider.sync_turn('hi', 'hello', session_id='session-1', turn_author={'id': 'b', 'name': 'bot', 'is_bot': True})
        self.assertEqual(worker.run_once()['uploaded'], 0)

    def test_outage_keeps_the_outbox_and_a_saved_reply_is_never_regenerated(self):
        worker = self.init()
        for _ in range(5):
            self.turn()
        self.server.fail['interactions/append'] = [RecalloomError(503, 'TRANSIENT')]
        with self.assertRaises(RecalloomError):
            worker.run_once()
        self.replies = ['{"ops":[]}']
        self.server.fail['mutations/commit'] = [RecalloomError(0, 'NETWORK')]
        with self.assertRaises(RecalloomError):
            worker.run_once()
        self.assertEqual(self.model_calls, 1)
        self.provider._outbox._q('UPDATE batches SET next_at=0')
        worker.run_once()
        self.assertEqual(self.model_calls, 1, 'commit retried with the persisted reply')
        self.assertEqual(self.server.paths().count('mutations/commit'), 2)

    def test_stale_candidates_rebuild_and_invalid_output_ends_as_explicit_defer(self):
        worker = self.init()
        for _ in range(5):
            self.turn()
        self.replies = ['{"ops":[]}', '{"ops":[]}']
        self.server.fail['mutations/commit'] = [RecalloomError(409, 'STALE_CANDIDATES')]
        worker.run_once()
        self.assertEqual(self.server.candidate_sets, 2)
        self.assertEqual(self.model_calls, 2)
        for _ in range(5):
            self.turn()
        self.replies = ['not json', 'still not json']
        self.server.fail['mutations/commit'] = [RecalloomError(422, 'CURATOR_OUTPUT_INVALID'), RecalloomError(422, 'CURATOR_OUTPUT_INVALID')]
        worker.run_once()
        final = json.loads(self.server.last_commit()['reply'])
        self.assertEqual(final['ops'][0]['op'], 'defer')
        self.assertEqual(len(final['ops'][0]['sourceIds']), 10)

    def test_model_outage_backs_off_without_committing(self):
        worker = self.init()
        for _ in range(5):
            self.turn()
        worker.run_once()
        self.assertNotIn('mutations/commit', self.server.paths())
        self.assertGreater(self.provider._outbox.batch('session-1')['next_at'], time.time())

    def test_undo_withdraws_turns_not_yet_uploaded(self):
        worker = self.init()
        self.turn()
        self.provider.on_session_switch('session-1', rewound=True)
        self.assertEqual(worker.run_once()['uploaded'], 0)

    def test_remember_tool_and_builtin_memory_writes_only_signal(self):
        worker = self.init()
        self.turn('请记住我用 pnpm')
        self.assertIn('queued', self.provider.handle_tool_call('recalloom_remember', {}))
        self.replies = ['{"ops":[]}']
        self.assertEqual(worker.run_once()['curated'], 1, 'urgent session curated before the turn threshold')

    def test_defer_all_covers_every_message(self):
        prompt = [{}, {'content': json.dumps({'messages': [{'id': f'm{i}'} for i in range(45)]})}]
        ops = json.loads(defer_all(prompt, 'x'))['ops']
        self.assertEqual([len(o['sourceIds']) for o in ops], [20, 20, 5])


class TokenTests(unittest.TestCase):
    def test_connection_and_refresh_locks_obey_remaining_deadline(self):
        with tempfile.TemporaryDirectory() as home:
            tokens = TokenStore(Path(home) / 'token.json', 'seed', 'client')
            tokens._access, tokens._expires = 'access', time.time() + 600
            client = RecalloomClient('https://recalloom.test', tokens)
            for lock in (tokens._lock, client._conn_lock):
                lock.acquire()
                try:
                    started = time.monotonic()
                    with self.assertRaises(RecalloomError) as error:
                        client.call('POST', 'context/search', {}, timeout=0.05)
                    self.assertEqual(error.exception.code, 'DEADLINE_EXCEEDED')
                    self.assertLess(time.monotonic() - started, 0.5)
                finally:
                    lock.release()

    def test_token_refresh_and_retry_share_one_deadline(self):
        class SlowTokens:
            def __init__(self):
                self.timeouts = []

            def access_token(self, base_url, timeout, force=False):
                self.timeouts.append(timeout)
                time.sleep(0.04)
                return 'access'

        tokens = SlowTokens()
        client = RecalloomClient('https://recalloom.test', tokens)
        deadlines = []

        def send(method, path, data, headers, deadline):
            deadlines.append(deadline)
            return (401, b'{}') if len(deadlines) == 1 else (200, b'{}')

        client._send = send
        self.assertEqual(client.call('GET', 'memory/status', timeout=0.5), {})
        self.assertEqual(deadlines[0], deadlines[1])
        self.assertLess(tokens.timeouts[1], tokens.timeouts[0] - 0.02)

    def test_rotated_refresh_token_is_persisted_per_profile(self):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['content-length'])).decode()
                assert 'refresh_token=' in body
                data = json.dumps({'access_token': 'a1', 'expires_in': 3600, 'refresh_token': 'rotated'}).encode()
                self.send_response(200); self.send_header('content-type', 'application/json'); self.end_headers(); self.wfile.write(data)

            def log_message(self, *args):
                pass
        server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory() as home:
            path = Path(home) / 'token.json'
            store = TokenStore(path, 'seed', 'client')
            self.assertEqual(store.access_token(f'http://127.0.0.1:{server.server_port}', 5), 'a1')
            self.assertEqual(json.loads(path.read_text())['refresh_token'], 'rotated')
            self.assertEqual(TokenStore(path, 'seed', 'client')._refresh, 'rotated', 'a restart uses the rotated token, not the env seed')
            self.assertEqual(TokenStore(path, 'seed', 'other-client')._refresh, 'seed')
        server.shutdown()
        server.server_close()


class KnowledgeServer(FakeServer):
    """Adds the Provider knowledge endpoints and records idempotency per call."""

    def __init__(self):
        super().__init__()
        self.idempotent: list[tuple[str, bool]] = []
        self.knowledge = []

    def call(self, method, path, body=None, timeout=10.0, idempotent=True):
        self.idempotent.append((path, idempotent))
        if path == 'context/search':
            self.calls.append((method, path, body or {}))
            if self.fail.get(path):
                raise self.fail[path].pop(0)
            return {'items': [{'id': '11111111-1111-4111-8111-111111111111', 'semanticRevision': 2}], 'knowledge': self.knowledge,
                    'rendered': '<recalloom-memory>\n- Atlas: 16GB\n</recalloom-memory>'}
        if path.startswith('memory/'):
            self.calls.append((method, path, body or {}))
            if self.fail.get(path):
                raise self.fail[path].pop(0)
            if path == 'memory/help':
                return {'operations': [{'name': 'memory_read', 'write': False}, {'name': 'memory_record', 'write': True}]}
            return {'result': {'ok': body['operation']}}
        if path.startswith('knowledge/'):
            self.calls.append((method, path, body or {}))
            if self.fail.get(path):
                raise self.fail[path].pop(0)
            if path == 'knowledge/help':
                return {'operations': [{'name': 'read_record', 'write': False}, {'name': 'create_record', 'write': True}]}
            if path == 'knowledge/search':
                return {'items': [{'id': 'ac96d8c5', 'path': '/P/a.md', 'revision': 2}]}
            return {'result': {'ok': body['operation']}}
        return super().call(method, path, body, timeout)


def write_scope(home: str, scope: str) -> None:
    path = Path(home) / 'recalloom' / 'token.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({'client_id': 'client', 'refresh_token': 'r', 'scope': scope}), encoding='utf8')


class KnowledgeTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.update({'RECALLOOM_BASE_URL': 'https://recalloom.test', 'RECALLOOM_CLIENT_ID': 'client', 'RECALLOOM_REFRESH_TOKEN': 'seed',
                           'HERMES_HOME': self.home.name})
        self.server = KnowledgeServer()
        self.provider = RecalloomMemoryProvider(llm=lambda p: '{"ops":[]}', client=self.server, autostart=False)

    def tearDown(self):
        self.provider.shutdown()
        self.home.cleanup()

    def init(self, scope=None):
        if scope is not None:
            write_scope(self.home.name, scope)
        self.provider.initialize('session-1', hermes_home=self.home.name, platform='cli', agent_context='primary')

    def test_cached_scope_selects_prompt_and_tools(self):
        self.init('notes:read notes:write memory:read memory:write')
        block = self.provider.system_prompt_block()
        for part in ('MEMORY —', 'KNOWLEDGE —', 'ORGANIZATION —', 'IDS —', 'RECALL —', 'recalloom_remember', 'Permanent deletion'):
            self.assertIn(part, block)
        self.assertEqual(len(self.provider.get_tool_schemas()), 5)

    def test_read_only_and_memory_only_scopes_trim_the_prompt(self):
        self.init('notes:read memory:read')
        block = self.provider.system_prompt_block()
        self.assertIn('but not modify it', block)
        self.assertNotIn('ORGANIZATION', block)
        self.assertNotIn('recalloom_remember', block, 'no memory:write, no remember instruction')
        self.provider.shutdown()
        self.provider = RecalloomMemoryProvider(llm=lambda p: '', client=self.server, autostart=False)
        self.init('memory:read memory:write')
        self.assertNotIn('KNOWLEDGE', self.provider.system_prompt_block())
        self.assertEqual([t['name'] for t in self.provider.get_tool_schemas()], ['recalloom_memory_search', 'recalloom_memory'])

    def test_active_memory_tool_uses_help_and_never_retries_possible_writes(self):
        self.init('notes:read notes:write memory:read memory:write')
        tools = [t['name'] for t in self.provider.get_tool_schemas()]
        self.assertIn('recalloom_memory', tools)
        self.assertNotIn('recalloom_remember', tools)
        help_result = json.loads(self.provider.handle_tool_call('recalloom_memory', {'operation': 'help'}))
        self.assertIn('operations', help_result)
        self.server.fail['memory/call'] = [RecalloomError(0, 'NETWORK')]
        out = json.loads(self.provider.handle_tool_call('recalloom_memory', {'operation': 'memory_record', 'args': {}}))
        self.assertEqual(out['error'], 'OUTCOME_UNKNOWN')
        self.assertEqual(self.server.paths().count('memory/call'), 1)
        self.assertEqual(self.server.idempotent[-1], ('memory/call', False))
        out = json.loads(self.provider.handle_tool_call('recalloom_memory', {'operation': 'memory_read', 'args': {'id': 'ac96d8c5'}}))
        self.assertEqual(out, {'result': {'ok': 'memory_read'}})
        self.assertEqual(self.server.idempotent[-1], ('memory/call', True))
        self.assertEqual(self.server.paths().count('memory/help'), 1)

    def test_lost_write_reply_is_outcome_unknown_and_never_resent(self):
        self.init('notes:read notes:write memory:read memory:write')
        self.server.fail['knowledge/call'] = [RecalloomError(0, 'NETWORK')]
        out = json.loads(self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'create_record', 'args': {'name': 'a.md'}}))
        self.assertEqual(out['error'], 'OUTCOME_UNKNOWN')
        self.assertEqual([p for p in self.server.paths() if p == 'knowledge/call'], ['knowledge/call'])
        self.assertIn(('knowledge/call', False), self.server.idempotent, 'writes are sent once on a fresh connection')
        self.server.fail['knowledge/call'] = [RecalloomError(0, 'NETWORK')]
        out = json.loads(self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'read_record', 'args': {'id': 'ac96d8c5'}}))
        self.assertEqual(out['error'], 'NETWORK', 'a failed read is just a failure')
        self.assertEqual(self.server.idempotent[-1], ('knowledge/call', True))
        ok = json.loads(self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'read_record', 'args': {'id': 'ac96d8c5'}}))
        self.assertEqual(ok, {'result': {'ok': 'read_record'}})
        self.assertEqual(self.server.paths().count('knowledge/help'), 1, 'operation catalogue fetched once')

    def test_unknown_operation_catalogue_treats_calls_as_writes(self):
        self.init('notes:read notes:write memory:read memory:write')
        self.server.fail['knowledge/help'] = [RecalloomError(0, 'NETWORK')]
        self.server.fail['knowledge/call'] = [RecalloomError(408, 'DEADLINE_EXCEEDED')]
        out = json.loads(self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'read_record', 'args': {}}))
        self.assertEqual(out['error'], 'OUTCOME_UNKNOWN')

    def test_search_and_help_pass_through(self):
        self.init('notes:read memory:read')
        out = json.loads(self.provider.handle_tool_call('recalloom_knowledge_search', {'query': 'x', 'limit': 3}))
        self.assertEqual(out['items'][0]['id'], 'ac96d8c5')
        self.assertEqual(self.server.calls[-1][2], {'query': 'x', 'limit': 3})
        self.assertIn('operations', json.loads(self.provider.handle_tool_call('recalloom_knowledge_help', {})))
        self.assertIn('INVALID_ARGUMENT', self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'read_record', 'args': 'x'}))

    def test_knowledge_pointers_are_deduplicated_until_the_context_is_replaced(self):
        self.init('notes:read memory:read memory:write')
        doc = 'ac96d8c5-b1d5-4e79-9aec-cdccccc27de7'
        self.server.knowledge = [{'id': doc, 'name': 'a.md', 'path': '/P/a.md', 'revision': 3, 'score': 0.8}]
        self.provider.on_turn_start(1, 'q', previous_message='')
        self.provider.prefetch('q', session_id='session-1')
        self.provider.on_turn_start(2, 'q2', previous_message='q')
        self.provider.prefetch('q2', session_id='session-1')
        second = [b for _, p, b in self.server.calls if p == 'context/search'][1]
        self.assertEqual(second['knowledgeExclude'], [doc + '@3'])
        self.assertNotIn(doc + '@3', second['exclude'], 'memory and knowledge ledgers stay separate')
        self.provider.on_session_switch('session-2', parent_session_id='session-1', reset=True)
        self.provider.on_turn_start(1, 'q3', previous_message='')
        self.provider.prefetch('q3', session_id='session-2')
        third = [b for _, p, b in self.server.calls if p == 'context/search'][2]
        self.assertNotIn('knowledgeExclude', third, 'a replaced context may see the pointer again')

    def test_knowledge_exclusion_window_keeps_latest_300_and_refreshes_reinjected_refs(self):
        self.init('notes:read memory:read')
        outbox = self.provider._outbox
        refs = [f'00000000-0000-4000-8000-{i:012d}@1' for i in range(301)]
        outbox.add_injected('session-1', refs, knowledge=True)
        self.assertEqual(outbox.injected('session-1', knowledge=True), refs[:0:-1])
        outbox.add_injected('session-1', [refs[0]], knowledge=True)
        newest = outbox.injected('session-1', knowledge=True)
        self.assertEqual(len(newest), 300)
        self.assertEqual(newest[0], refs[0])
        self.assertNotIn(refs[1], newest)
        self.assertEqual(outbox.injected('session-1'), [])
        outbox.clear_injected('session-1')
        self.assertEqual(outbox.injected('session-1', knowledge=True), [])

    def test_old_servers_without_revisions_never_receive_knowledge_exclude(self):
        self.init('notes:read memory:read')
        self.server.knowledge = [{'id': 'doc', 'name': 'a.md', 'folder': None, 'score': 0.8}]
        for n in (1, 2):
            self.provider.on_turn_start(n, 'q', previous_message='')
            self.provider.prefetch('q', session_id='session-1')
        self.assertNotIn('knowledgeExclude', [b for _, p, b in self.server.calls if p == 'context/search'][1])


class TransportTests(unittest.TestCase):
    def test_scope_from_token_response_is_persisted(self):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['content-length']))
                data = json.dumps({'access_token': 'a1', 'expires_in': 3600, 'scope': 'notes:read memory:read notes:write'}).encode()
                self.send_response(200); self.send_header('content-type', 'application/json'); self.end_headers(); self.wfile.write(data)

            def log_message(self, *args):
                pass
        server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as home:
                path = Path(home) / 'token.json'
                store = TokenStore(path, 'seed', 'client')
                store.access_token(f'http://127.0.0.1:{server.server_port}', 5)
                self.assertEqual(cached_scope(path, 'client'), ['memory:read', 'notes:read', 'notes:write'])
                self.assertEqual(TokenStore(path, 'seed', 'client').scope, ['memory:read', 'notes:read', 'notes:write'])
                self.assertIsNone(cached_scope(path, 'other-client'))
        finally:
            server.shutdown()
            server.server_close()

    def test_dropped_write_is_sent_once_but_reads_retry_a_stale_connection(self):
        import http.server
        import threading
        posts = []

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_POST(self):
                self.rfile.read(int(self.headers['content-length']))
                posts.append(self.path)
                self.close_connection = True  # drop without replying

            def log_message(self, *args):
                pass
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as home:
                tokens = TokenStore(Path(home) / 'token.json', 'seed', 'client')
                tokens._access, tokens._expires = 'access', time.time() + 600
                client = RecalloomClient(f'http://127.0.0.1:{server.server_port}', tokens)
                with self.assertRaises(RecalloomError):
                    client.call('POST', 'knowledge/call', {'operation': 'create_record'}, timeout=3, idempotent=False)
                self.assertEqual(len(posts), 1, 'a possibly applied write is never re-sent')
                posts.clear()
                with self.assertRaises(RecalloomError):
                    client.call('POST', 'knowledge/search', {'query': 'x'}, timeout=3)
                self.assertEqual(len(posts), 2, 'idempotent requests keep the single stale-connection retry')
                client.close()
        finally:
            server.shutdown()
            server.server_close()


class ReviewFixTests(unittest.TestCase):
    """Regressions from the independent V1.1 review."""

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.update({'RECALLOOM_BASE_URL': 'https://recalloom.test', 'RECALLOOM_CLIENT_ID': 'client', 'RECALLOOM_REFRESH_TOKEN': 'seed',
                           'HERMES_HOME': self.home.name})
        self.server = KnowledgeServer()
        self.provider = RecalloomMemoryProvider(llm=lambda p: '{"ops":[]}', client=self.server, autostart=False)
        write_scope(self.home.name, 'notes:read notes:write memory:read memory:write')

    def tearDown(self):
        self.provider.shutdown()
        self.home.cleanup()

    def init(self, context='primary'):
        self.provider.initialize('session-1', hermes_home=self.home.name, platform='cli', agent_context=context)

    def test_bot_turns_cannot_use_knowledge_tools(self):
        self.init()
        self.provider.on_turn_start(1, 'hi', author_is_bot=True)
        out = json.loads(self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'create_record', 'args': {'name': 'x.md'}}))
        self.assertEqual(out['error'], 'KNOWLEDGE_DISABLED_FOR_BOT_TURNS')
        self.assertNotIn('knowledge/call', self.server.paths())

    def test_non_primary_contexts_get_no_system_instructions(self):
        self.init('cron')
        self.assertEqual(self.provider.system_prompt_block(), '')

    def test_missing_catalogue_on_old_server_is_not_requested_again(self):
        self.init()
        self.server.fail['knowledge/help'] = [RecalloomError(404, 'NOT_FOUND')]
        self.server.fail['knowledge/call'] = [RecalloomError(404, 'NOT_FOUND'), RecalloomError(404, 'NOT_FOUND')]
        for _ in range(2):
            out = json.loads(self.provider.handle_tool_call('recalloom_knowledge', {'operation': 'read_record', 'args': {}}))
            self.assertEqual(out['error'], 'NOT_FOUND')
        self.assertEqual(self.server.paths().count('knowledge/help'), 1)

    def test_error_message_and_details_reach_the_model(self):
        self.init()
        self.server.fail['knowledge/search'] = [RecalloomError(422, 'AMBIGUOUS_ID', 'ID prefix ac96d8c5 matches several objects', {'candidates': ['a', 'b']})]
        out = json.loads(self.provider.handle_tool_call('recalloom_knowledge_search', {'query': 'x', 'folderId': 'ac96d8c5'}))
        self.assertEqual(out, {'error': 'AMBIGUOUS_ID', 'message': 'ID prefix ac96d8c5 matches several objects', 'details': {'candidates': ['a', 'b']}})

    def test_writes_do_not_wait_for_the_shared_recall_connection(self):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['content-length']))
                data = b'{"result":{"ok":true}}'
                self.send_response(200); self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(data))); self.end_headers(); self.wfile.write(data)

            def log_message(self, *args):
                pass
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            tokens = TokenStore(Path(self.home.name) / 'token.json', 'seed', 'client')
            tokens._access, tokens._expires = 'access', time.time() + 600
            client = RecalloomClient(f'http://127.0.0.1:{server.server_port}', tokens)
            client._conn_lock.acquire()  # a slow recall holds the pooled connection
            try:
                self.assertEqual(client.call('POST', 'knowledge/call', {}, timeout=2, idempotent=False), {'result': {'ok': True}})
            finally:
                client._conn_lock.release()
            client.close()
        finally:
            server.shutdown()
            server.server_close()


class FirstSessionScopeTests(unittest.TestCase):
    def test_first_session_after_authorization_learns_scope_once(self):
        import http.server
        import threading
        hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['content-length']))
                hits.append(self.path)
                data = json.dumps({'access_token': 'a1', 'expires_in': 3600, 'refresh_token': 'r2',
                                   'scope': 'notes:read notes:write memory:read memory:write'}).encode()
                self.send_response(200); self.send_header('content-type', 'application/json'); self.end_headers(); self.wfile.write(data)

            def log_message(self, *args):
                pass
        server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        home = tempfile.TemporaryDirectory()
        env = patch.dict(os.environ, {'RECALLOOM_BASE_URL': f'http://127.0.0.1:{server.server_port}', 'RECALLOOM_CLIENT_ID': 'client',
                                      'RECALLOOM_REFRESH_TOKEN': 'seed', 'HERMES_HOME': home.name})
        env.start()
        try:
            provider = RecalloomMemoryProvider(llm=lambda p: '', autostart=False)
            provider.initialize('s1', hermes_home=home.name, platform='cli', agent_context='primary')
            self.assertIn('ORGANIZATION —', provider.system_prompt_block(), 'write guidance in the very first session')
            provider.shutdown()
            again = RecalloomMemoryProvider(llm=lambda p: '', autostart=False)
            again.initialize('s2', hermes_home=home.name, platform='cli', agent_context='primary')
            self.assertIn('ORGANIZATION —', again.system_prompt_block())
            again.shutdown()
            self.assertEqual(len(hits), 1, 'later sessions use the cached scope without a startup request')
            cron = RecalloomMemoryProvider(llm=lambda p: '', autostart=False)
            cron.initialize('s3', hermes_home=home.name, platform='cli', agent_context='cron')
            cron.shutdown()
            self.assertEqual(len(hits), 1)
        finally:
            env.stop()
            server.shutdown()
            server.server_close()
            home.cleanup()


class TokenPersistenceTests(unittest.TestCase):
    def _server(self, state):
        import http.server
        import threading
        import urllib.parse

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = urllib.parse.parse_qs(self.rfile.read(int(self.headers['content-length'])).decode())
                state['requests'] += 1
                if body['refresh_token'][0] != state['valid']:
                    self.send_response(400); self.end_headers(); self.wfile.write(b'{"error":"invalid_grant"}'); return
                state['n'] += 1
                state['valid'] = f"r{state['n']}"
                data = json.dumps({'access_token': f"a{state['n']}", 'expires_in': 3600, 'refresh_token': state['valid'], 'scope': 'notes:read'}).encode()
                self.send_response(200); self.send_header('content-type', 'application/json'); self.end_headers(); self.wfile.write(data)

            def log_message(self, *args):
                pass
        server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f'http://127.0.0.1:{server.server_port}'

    def test_new_processes_reuse_the_persisted_access_token(self):
        state = {'valid': 'seed', 'n': 0, 'requests': 0}
        base = self._server(state)
        with tempfile.TemporaryDirectory() as home:
            path = Path(home) / 'token.json'
            self.assertEqual(TokenStore(path, 'seed', 'client').access_token(base, 5), 'a1')
            self.assertEqual(TokenStore(path, 'seed', 'client').access_token(base, 5), 'a1', 'no refresh in a new process')
            self.assertEqual(state['requests'], 1)

    def test_lost_rotation_race_adopts_the_other_process_token(self):
        state = {'valid': 'seed', 'n': 0, 'requests': 0}
        base = self._server(state)
        with tempfile.TemporaryDirectory() as home:
            path = Path(home) / 'token.json'
            gateway, cli = TokenStore(path, 'seed', 'client'), TokenStore(path, 'seed', 'client')
            self.assertEqual(gateway.access_token(base, 5), 'a1')  # rotates seed -> r1
            self.assertEqual(cli.access_token(base, 5), 'a1', 'adopts the persisted fresh access token')
            self.assertEqual(cli.access_token(base, 5, force=True), 'a2', 'forced refresh uses the rotated refresh token')
            self.assertEqual(gateway.access_token(base, 5, force=True), 'a3', 'stale holder recovers after a 400 by reloading')


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        env = patch.dict(os.environ, {'RECALLOOM_BASE_URL': 'http://127.0.0.1:9', 'RECALLOOM_CLIENT_ID': 'client',
                                      'RECALLOOM_REFRESH_TOKEN': 'seed', 'HERMES_HOME': self.home.name})
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(self.home.cleanup)

    def test_curation_has_its_own_connection_sharing_the_token_store(self):
        provider = RecalloomMemoryProvider(llm=lambda p: '', autostart=False)
        provider.initialize('s', hermes_home=self.home.name, platform='cli', agent_context='primary')
        self.assertIsNot(provider._worker.client, provider._client, 'recall never waits behind curation requests')
        self.assertIs(provider._worker.client.tokens, provider._client.tokens)
        provider.shutdown()

    def test_shutdown_keeps_reply_and_releases_resources_after_slow_model_exits(self):
        entered, release = threading.Event(), threading.Event()
        server = FakeServer()
        closed = threading.Event()
        server.close = closed.set
        reply = '{"ops":[]}'

        def llm(prompt):
            entered.set()
            if not release.wait(5):
                raise TimeoutError('fixture timeout')
            return reply

        provider = RecalloomMemoryProvider(llm=llm, client=server, autostart=True)
        provider.initialize('s', hermes_home=self.home.name, platform='cli', agent_context='primary')
        worker, outbox = provider._worker, provider._outbox
        original_stop = worker.stop
        worker.stop = lambda timeout=3.0: original_stop(timeout=0.01)
        try:
            server.fail['mutations/commit'] = [RecalloomError(0, 'NETWORK')]
            outbox.append_turn('s', [('user', 'synthetic statement')], '2026-12-07T00:00:00Z', 'UTC')
            outbox.mark_urgent('s')
            worker.wake()
            self.assertTrue(entered.wait(3), 'curator fixture reached the paid call')
            provider.shutdown()
            self.assertFalse(closed.is_set())
            outbox.ensure_session('s')  # still open for the pending reply
            release.set()
            worker._thread.join(3)
            self.assertFalse(worker._thread.is_alive())
            self.assertTrue(closed.is_set(), 'worker releases its client on actual exit')
            with self.assertRaises(sqlite3.ProgrammingError):
                outbox.ensure_session('s')
            saved = Outbox(Path(self.home.name) / 'recalloom' / 'outbox.sqlite3')
            try:
                self.assertEqual(saved.batch('s')['reply'], reply, 'lost commit keeps reply for recovery without a new model call')
            finally:
                saved.close()
            provider.shutdown()  # idempotent
        finally:
            release.set()
            original_stop(timeout=3)


if __name__ == '__main__':
    unittest.main()
