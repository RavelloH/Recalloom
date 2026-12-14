"""Recalloom memory provider for Hermes.

Install: copy this directory to ``$HERMES_HOME/plugins/recalloom/`` and set
``memory.provider: recalloom``. See docs/memory.md in the Recalloom repository.

Hook contract (verified against Hermes agent/memory_provider.py and memory_manager.py):
hooks only persist locally and signal; network recall happens once per real user turn in
``prefetch`` with a hard deadline; curation runs on this provider's own thread.
"""
from __future__ import annotations

import json
import logging
import math
import os
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

try:  # Inside Hermes.
    from agent.memory_provider import MemoryProvider, RecallStatus, spawn_context_thread
except ImportError:  # Tests outside Hermes use a minimal stand-in.
    from ._compat import MemoryProvider, RecallStatus, spawn_context_thread  # type: ignore

try:  # Profile-scoped secrets and home: a profile's .env is not in os.environ under Hermes.
    from agent.secret_scope import get_secret as _hermes_secret
    from hermes_constants import get_hermes_home as _hermes_home
except ImportError:
    _hermes_secret = None
    _hermes_home = None


def _secret(name: str) -> Optional[str]:
    if _hermes_secret is None:
        return os.environ.get(name)
    try:
        return _hermes_secret(name)
    except Exception:  # no profile scope while multiplexing: fail closed, treat as unset
        return None


def _home() -> Path:
    if _hermes_home is not None:
        return Path(_hermes_home())
    return Path(os.environ.get('HERMES_HOME', str(Path.home() / '.hermes')))

from .client import RecalloomClient, RecalloomError, TokenStore, cached_scope
from .prompts import KNOWLEDGE_TOOLS, MEMORY_ONLY_BLOCK, knowledge_access, system_block
from .store import Outbox
from .worker import CurationWorker, strip_recall

logger = logging.getLogger('recalloom.provider')
PLUGIN_BUILD = "v1.1.1"
PREFETCH_TIMEOUT = 3.0
PREFETCH_TIMEOUT_MIN = 0.5
PREFETCH_TIMEOUT_MAX = 8.0
PREFETCH_TRANSPORT_RESERVE = 0.3
PREFETCH_SERVER_MAX_MS = 5000
CONFIG_FILE = 'recalloom.json'
RECALL_INDICATOR = False
SYSTEM_BLOCK = MEMORY_ONLY_BLOCK  # kept for compatibility; the active block depends on scope
KNOWLEDGE_READ_TIMEOUT = 10.0
SCOPE_PROBE_TIMEOUT = 2.5
KNOWLEDGE_WRITE_TIMEOUT = 20.0
OUTCOME_UNKNOWN = {'error': 'OUTCOME_UNKNOWN',
                   'message': 'The request may or may not have been applied. Read the target back before retrying.'}


def _read_config(home: Path) -> dict[str, Any]:
    try:
        config = json.loads((home / CONFIG_FILE).read_text(encoding='utf8'))
        return config if isinstance(config, dict) else {}
    except (OSError, ValueError):
        return {}


def _load_config(home: Path) -> dict[str, Any]:
    config = _read_config(home)
    env = {
        'base_url': _secret('RECALLOOM_BASE_URL'), 'client_id': _secret('RECALLOOM_CLIENT_ID'),
        'refresh_token': _secret('RECALLOOM_REFRESH_TOKEN'), 'time_zone': _secret('RECALLOOM_TIME_ZONE'),
        'prefetch_timeout': _secret('RECALLOOM_PREFETCH_TIMEOUT'),
        'recall_indicator': _secret('RECALLOOM_RECALL_INDICATOR'),
        'curator_provider': _secret('RECALLOOM_CURATOR_PROVIDER'), 'curator_model': _secret('RECALLOOM_CURATOR_MODEL'),
    }
    # Panel-saved non-secret values take precedence over legacy environment
    # defaults, including an explicit False. Secrets remain profile scoped.
    for key, value in env.items():
        if value and (key == 'refresh_token' or config.get(key) in (None, '')):
            config[key] = value
    return config


def _recall_indicator(value: Any = None) -> bool:
    if value is None:
        return RECALL_INDICATOR
    if isinstance(value, bool):
        return value
    if str(value).strip().lower() in ('1', 'true', 'yes', 'on'):
        return True
    if str(value).strip().lower() in ('0', 'false', 'no', 'off'):
        return False
    logger.warning('Invalid Recalloom recall_indicator; using default (off)')
    return RECALL_INDICATOR


def _prefetch_timeout(value: Any = None) -> float:
    if value is None:
        return PREFETCH_TIMEOUT
    try:
        if isinstance(value, bool):
            raise ValueError
        timeout = float(value)
        if math.isfinite(timeout) and PREFETCH_TIMEOUT_MIN <= timeout <= PREFETCH_TIMEOUT_MAX:
            return timeout
    except (TypeError, ValueError, OverflowError):
        pass
    logger.warning('Invalid Recalloom prefetch timeout; expected seconds between 0.5 and 8, using default')
    return PREFETCH_TIMEOUT


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


class RecalloomMemoryProvider(MemoryProvider):
    pre_compress_checkpoint_api_version = 1  # best effort; compression never waits on the network

    def __init__(self, llm=None, client: Optional[RecalloomClient] = None, autostart: bool = True):
        self._llm_override, self._client_override, self._autostart = llm, client, autostart
        self._config: dict[str, Any] = {}
        self._prefetch_timeout = PREFETCH_TIMEOUT
        self._recall_indicator = RECALL_INDICATOR
        self._outbox: Optional[Outbox] = None
        self._client: Optional[RecalloomClient] = None
        self._worker_client: Optional[RecalloomClient] = None
        self._worker: Optional[CurationWorker] = None
        self._session = ''
        self._read = self._write = False
        self._scope: Optional[list[str]] = None
        self._operations: Optional[dict[str, bool]] = None  # operation -> writes
        self._memory_operations: Optional[dict[str, bool]] = None
        self._turn: dict[str, Any] = {}
        self._last_recall: Optional[RecallStatus] = None
        self._lock = threading.Lock()
        self._prefetch_inflight = threading.Lock()
        self._shutdown = False

    @property
    def name(self) -> str:
        return 'recalloom'

    # --- lifecycle -----------------------------------------------------------
    def is_available(self) -> bool:
        home = _home()
        config = _load_config(home)
        return bool(config.get('base_url') and config.get('client_id') and (config.get('refresh_token') or (home / 'recalloom' / 'token.json').exists()))

    def unavailable_reason(self) -> str:
        return 'Set RECALLOOM_BASE_URL, RECALLOOM_CLIENT_ID and RECALLOOM_REFRESH_TOKEN (see docs/memory.md).'

    def initialize(self, session_id: str, **kwargs) -> None:
        home = Path(kwargs['hermes_home'])
        self._shutdown = False
        self._config = _load_config(home)
        self._prefetch_timeout = _prefetch_timeout(self._config.get('prefetch_timeout'))
        self._recall_indicator = _recall_indicator(self._config.get('recall_indicator'))
        context = kwargs.get('agent_context') or 'primary'
        logger.info('Recalloom provider %s initialized (pid %s, context %s)', PLUGIN_BUILD, os.getpid(), context)
        # Only the owner's primary conversations read or write private memory. Cron, flush,
        # subagent and other contexts stay out unless explicitly redesigned.
        self._read = self._write = context == 'primary'
        self._session = session_id
        self._outbox = Outbox(home / 'recalloom' / 'outbox.sqlite3')
        self._outbox.ensure_session(session_id, kwargs.get('parent_session_id') or None)
        self._client = self._client_override or RecalloomClient(
            self._config['base_url'], TokenStore(home / 'recalloom' / 'token.json', self._config.get('refresh_token', ''), self._config['client_id']))
        # Granted scope from the last token response (no network); fixed for the session so
        # the system prompt and tool list stay stable and cacheable.
        tokens = getattr(self._client, 'tokens', None)
        self._scope = getattr(tokens, 'scope', None) if tokens is not None else None
        if self._scope is None:
            self._scope = cached_scope(home / 'recalloom' / 'token.json', self._config.get('client_id', ''))
        if self._scope is None and self._read and tokens is not None and hasattr(tokens, 'access_token'):
            # First session after authorization: learn the granted scope once (bounded) so
            # this session already gets the matching prompt; later sessions read the cache.
            try:
                tokens.access_token(self._config['base_url'], SCOPE_PROBE_TIMEOUT)
                self._scope = getattr(tokens, 'scope', None)
            except Exception:  # offline or revoked: stay on the read-only default
                logger.info('Recalloom scope unknown at startup; using read-only knowledge guidance')
        # Curation gets its own connection (same token store): its uploads and candidate
        # requests must never hold the connection that the per-turn recall is waiting for.
        self._worker_client = None if self._client_override else RecalloomClient(self._client.base_url, self._client.tokens)
        outbox, worker_client = self._outbox, self._worker_client or self._client

        def release_worker_resources():
            try:
                outbox.close()
            finally:
                if hasattr(worker_client, 'close'):
                    worker_client.close()

        self._worker = CurationWorker(outbox, worker_client, self._llm_override or self._call_curator,
                                      spawn_context_thread, on_exit=release_worker_resources if self._autostart else None)
        if self._autostart:
            self._worker.start()
            self._worker.wake()  # recover anything left from a previous run

    def shutdown(self) -> None:
        if self._shutdown:
            return
        self._shutdown = True
        if self._worker and self._autostart:
            # The worker closes its own outbox and client after the current batch ends,
            # even if this bounded join times out. A separate recall client is ours.
            self._worker.stop(timeout=3.0)
            if self._worker_client is not None and self._client is not None:
                self._client.close()
            return
        if self._outbox is not None:
            self._outbox.close()
        for client in (self._client, self._worker_client):
            if client is not None and hasattr(client, 'close'):
                client.close()

    def system_prompt_block(self) -> str:
        # Contexts that may not use Recalloom (cron, subagents, flush) get no instructions
        # for tools that would only be refused.
        return system_block(self._scope) if self._read else ''


    # --- per turn ------------------------------------------------------------
    def on_turn_start(self, turn_number: int, message: str, **kwargs) -> None:
        # Local only: the prefetch that follows runs on the same thread.
        self._turn = {'previous': kwargs.get('previous_message') or '', 'bot': bool(kwargs.get('author_is_bot')),
                      'started': time.time()}

    def prefetch(self, query: str, *, session_id: str = '') -> str:
        self._last_recall = None
        if not self._read or self._turn.get('bot') or not self._client or not self._outbox:
            return ''
        session = session_id or self._session
        started = time.monotonic()
        timeout_s = self._prefetch_timeout
        deadline = started + timeout_s
        turn = self._turn
        client = self._client
        # A timed-out DNS/socket call cannot be interrupted portably. Keep at most
        # one in-flight recall and never let its late result mutate session state.
        if not self._prefetch_inflight.acquire(blocking=False):
            return ''
        outcome: dict[str, Any] = {}
        body = {'query': query[:4000], 'sessionId': session, 'exclude': self._outbox.injected(session),
                'deadlineMs': min(PREFETCH_SERVER_MAX_MS, max(200, round((timeout_s - PREFETCH_TRANSPORT_RESERVE) * 1000)))}
        knowledge_seen = self._outbox.injected(session, knowledge=True)
        if knowledge_seen:  # only ever non-empty against a server that returns revisions
            body['knowledgeExclude'] = knowledge_seen
        if turn.get('previous'):
            body['previousMessage'] = turn['previous'][:4000]

        def fetch():
            try:
                timeout = max(0.001, deadline - time.monotonic())
                outcome['result'] = client.call('POST', 'context/search', body, timeout=timeout)
            except Exception as error:
                outcome['error'] = error
            finally:
                self._prefetch_inflight.release()

        try:
            thread = spawn_context_thread(fetch, name='recalloom-prefetch', daemon=True)
            thread.start()
        except Exception:
            self._prefetch_inflight.release()
            return ''
        thread.join(max(0, deadline - time.monotonic()))
        self._outbox.bump('recall_ms', (time.monotonic() - started) * 1000)
        self._outbox.bump('recalls')
        if thread.is_alive() or time.monotonic() >= deadline or 'error' in outcome or self._turn is not turn or self._session != session:
            self._outbox.bump('recall_failures')
            return ''
        result = outcome.get('result') or {}
        items = result.get('items') or []
        rendered = result.get('rendered') or ''
        if rendered:
            # Only what actually reached the context counts as injected; a timeout injects nothing.
            self._outbox.add_injected(session, [f"{i['id']}@{i['semanticRevision']}" for i in items])
            pointers = [f"{k['id']}@{k['revision']}" for k in result.get('knowledge') or [] if k.get('id') and isinstance(k.get('revision'), int)]
            if pointers:
                self._outbox.add_injected(session, pointers, knowledge=True)
            self._last_recall = RecallStatus(provider_label='Recalloom', count=len(items))
        return rendered

    def queue_prefetch(self, query: str, *, session_id: str = '') -> None:
        return None  # no speculative remote recall

    def recall_status(self) -> Optional[RecallStatus]:
        return self._last_recall if self._recall_indicator else None

    def sync_turn(self, user_content: str, assistant_content: str, *, session_id: str = '', messages=None, turn_author=None) -> None:
        if not self._write or not self._outbox or (turn_author or {}).get('is_bot') or self._turn.get('bot'):
            return
        user, reply = strip_recall(user_content), strip_recall(assistant_content)
        items = [(role, text) for role, text in (('user', user), ('assistant', reply)) if text]
        if not items:
            return
        # Tool calls/outputs in `messages` are never uploaded.
        self._outbox.append_turn(session_id or self._session, items, _now(), self._config.get('time_zone') or 'UTC')
        if self._worker:
            self._worker.wake()

    # --- boundaries ------------------------------------------------------------
    def on_pre_compress(self, messages: list, **kwargs) -> str:
        if self._outbox and self._write:
            self._outbox.mark_urgent(self._session)
        if self._worker:
            self._worker.wake()
        return ''

    def on_session_end(self, messages: list) -> None:
        # Not terminal in Hermes (also fires on compression and soft eviction): flush only.
        if self._outbox and self._write:
            self._outbox.mark_urgent(self._session)
        if self._worker:
            self._worker.wake()

    def on_session_switch(self, new_session_id: str, *, parent_session_id: str = '', reset: bool = False, rewound: bool = False, **kwargs) -> None:
        if not self._outbox:
            return
        old = self._session
        if rewound:
            self._outbox.drop_pending(old)
        # Context was replaced (compression, reset, resume, branch): earlier injections are gone.
        self._outbox.clear_injected(old)
        self._session = new_session_id
        self._outbox.ensure_session(new_session_id, parent_session_id or old)
        self._outbox.clear_injected(new_session_id)

    def on_memory_write(self, action: str, target: str, content: str, metadata=None) -> None:
        # The built-in memory tool fired: something may be worth remembering. Signal only.
        if self._outbox and self._write:
            self._outbox.mark_urgent(self._session)
        if self._worker:
            self._worker.wake()

    # --- tools -------------------------------------------------------------------
    def get_tool_schemas(self) -> list[dict[str, Any]]:
        # Hermes collects schemas before initialize(); access is enforced per call instead.
        scope = self._scope
        if scope is None:
            home = _home()
            scope = cached_scope(home / 'recalloom' / 'token.json', _load_config(home).get('client_id', ''))
        tools = [{'name': 'recalloom_memory_search', 'description': 'Search the user\'s long-term Recalloom memory. Returns relevant memories as data.',
                  'parameters': {'type': 'object', 'properties': {'query': {'type': 'string'}}, 'required': ['query']}}]
        tools.append({'name': 'recalloom_memory', 'description': 'Manage and inspect long-term Memory. '
                      'Use operation help with args {} for available operations, or args {operation: name} for its schema. '
                      'If authorized, memory_record records durable agent observations, experiences or inferences; remember queues an explicit user request for the curator. '
                      'Unverified content is not user-confirmed. Read back before retrying OUTCOME_UNKNOWN.',
                      'parameters': {'type': 'object', 'properties': {'operation': {'type': 'string'}, 'args': {'type': 'object'}}, 'required': ['operation']}})
        if knowledge_access(scope) != 'none':
            tools.extend(KNOWLEDGE_TOOLS)
        return tools

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs) -> str:
        if not self._read:
            return json.dumps({'error': 'MEMORY_DISABLED_IN_THIS_CONTEXT'})
        if tool_name == 'recalloom_memory_search' and self._client:
            try:
                result = self._client.call('POST', 'context/search', {'query': str(args.get('query', ''))[:4000], 'deadlineMs': 5000, 'sessionId': self._session}, timeout=6)
                return json.dumps({'rendered': result.get('rendered', ''), 'degraded': result.get('degraded', [])}, ensure_ascii=False)
            except RecalloomError as error:
                return json.dumps({'error': error.code})
        if tool_name == 'recalloom_memory':
            if self._turn.get('bot'):
                return json.dumps({'error': 'MEMORY_DISABLED_FOR_BOT_TURNS'})
            if args.get('operation') == 'remember':
                return self.handle_tool_call('recalloom_remember', args.get('args') or {})
            return self._active_memory_tool(args)
        if tool_name in ('recalloom_knowledge_search', 'recalloom_knowledge', 'recalloom_knowledge_help'):
            return self._knowledge_tool(tool_name, args)
        if tool_name == 'recalloom_remember' and self._outbox and self._write:
            # Single write path: the Curator records it from the user's words, not this tool's text.
            self._outbox.mark_urgent(self._session)
            if self._worker:
                self._worker.wake()
            return json.dumps({'queued': True, 'saved': False,
                               'note': 'Queued for the curator; not saved yet. Do not tell the user it is saved or recorded.'})
        return json.dumps({'error': 'UNKNOWN_TOOL'})

    # --- deliberate Memory operations (separate from background curation) -----------
    def _active_memory_tool(self, args: dict[str, Any]) -> str:
        if not self._client:
            return json.dumps({'error': 'NOT_INITIALIZED'})
        if self._turn.get('bot'):
            return json.dumps({'error': 'MEMORY_DISABLED_FOR_BOT_TURNS'})
        operation = str(args.get('operation') or '')
        body = args.get('args', {})
        if not isinstance(body, dict) or not operation:
            return json.dumps({'error': 'INVALID_ARGUMENT', 'message': 'operation and object args are required'})
        if operation == 'help':
            try:
                result = self._client.call('POST', 'memory/help', body, timeout=KNOWLEDGE_READ_TIMEOUT)
                if not body:
                    self._memory_operations = {o['name']: bool(o.get('write')) for o in result.get('operations') or [] if isinstance(o, dict) and o.get('name')}
                return json.dumps(result, ensure_ascii=False)
            except RecalloomError as error:
                return self._error(error)
        if self._memory_operations is None:
            try:
                listing = self._client.call('POST', 'memory/help', {}, timeout=KNOWLEDGE_READ_TIMEOUT)
                self._memory_operations = {o['name']: bool(o.get('write')) for o in listing.get('operations') or [] if isinstance(o, dict) and o.get('name')}
            except RecalloomError as error:
                if error.status == 404:
                    return json.dumps({'error': 'MEMORY_MANAGEMENT_UNAVAILABLE', 'message': 'This server has no active Memory API. Use remember to queue user evidence.'})
            except (ValueError, KeyError, TypeError):
                pass
        writes = (self._memory_operations or {}).get(operation, True)
        if writes and not self._write:
            return json.dumps({'error': 'INSUFFICIENT_SCOPE'})
        try:
            result = self._client.call('POST', 'memory/call', {'operation': operation, 'args': body},
                                       timeout=KNOWLEDGE_WRITE_TIMEOUT if writes else KNOWLEDGE_READ_TIMEOUT, idempotent=not writes)
            return json.dumps(result, ensure_ascii=False)
        except RecalloomError as error:
            if writes and (error.transient or error.code in ('NETWORK', 'DEADLINE_EXCEEDED')):
                return json.dumps(OUTCOME_UNKNOWN)
            return self._error(error)

    # --- knowledge -----------------------------------------------------------------
    def _operation_writes(self, operation: str) -> bool:
        """Whether an operation may change state, from the server's own catalogue. Unknown
        means a possible write, so it is never re-sent and a lost reply is OUTCOME_UNKNOWN."""
        if self._operations is None and self._client:
            try:
                listing = self._client.call('POST', 'knowledge/help', {}, timeout=KNOWLEDGE_READ_TIMEOUT)
                self._operations = {o['name']: bool(o.get('write')) for o in listing.get('operations') or [] if isinstance(o, dict) and o.get('name')}
            except RecalloomError as error:
                if error.status == 404:
                    self._operations = {}  # older server: stop asking; every call is treated as a write
                return True
            except (ValueError, KeyError, TypeError):
                return True
        return (self._operations or {}).get(operation, True)

    @staticmethod
    def _error(error: RecalloomError) -> str:
        body: dict[str, Any] = {'error': error.code}
        if error.message:
            body['message'] = error.message
        if error.details is not None:
            body['details'] = error.details
        return json.dumps(body, ensure_ascii=False)

    def _knowledge_tool(self, tool_name: str, args: dict[str, Any]) -> str:
        if not self._client:
            return json.dumps({'error': 'NOT_INITIALIZED'})
        if self._turn.get('bot'):
            # Like recall and capture: a bot-authored turn never reaches the owner's library.
            return json.dumps({'error': 'KNOWLEDGE_DISABLED_FOR_BOT_TURNS'})
        try:
            if tool_name == 'recalloom_knowledge_search':
                body = {k: args[k] for k in ('query', 'limit', 'folderId', 'mode') if args.get(k) not in (None, '')}
                body['query'] = str(body.get('query', ''))[:4000]
                return json.dumps(self._client.call('POST', 'knowledge/search', body, timeout=KNOWLEDGE_READ_TIMEOUT), ensure_ascii=False)
            if tool_name == 'recalloom_knowledge_help':
                body = {'operation': str(args['operation'])} if args.get('operation') else {}
                return json.dumps(self._client.call('POST', 'knowledge/help', body, timeout=KNOWLEDGE_READ_TIMEOUT), ensure_ascii=False)
            operation = str(args.get('operation') or '')
            call_args = args.get('args') or {}
            if not isinstance(call_args, dict):
                return json.dumps({'error': 'INVALID_ARGUMENT', 'message': 'args must be an object'})
            writes = self._operation_writes(operation)
        except RecalloomError as error:
            return self._error(error)
        try:
            result = self._client.call('POST', 'knowledge/call', {'operation': operation, 'args': call_args},
                                       timeout=KNOWLEDGE_WRITE_TIMEOUT if writes else KNOWLEDGE_READ_TIMEOUT, idempotent=not writes)
        except RecalloomError as error:
            # No reply for a possible write: it may have been applied. Never re-send blindly.
            if writes and (error.transient or error.code in ('NETWORK', 'DEADLINE_EXCEEDED')):
                return json.dumps(OUTCOME_UNKNOWN)
            return self._error(error)
        return json.dumps(result, ensure_ascii=False)

    # --- configuration ----------------------------------------------------------
    def get_config_schema(self) -> list[dict[str, Any]]:
        return [
            {'key': 'base_url', 'description': 'Recalloom URL', 'required': True, 'env_var': 'RECALLOOM_BASE_URL'},
            {'key': 'client_id', 'description': 'OAuth client ID from the authorize helper', 'required': True, 'env_var': 'RECALLOOM_CLIENT_ID'},
            {'key': 'refresh_token', 'description': 'OAuth refresh token (seed; rotated tokens are stored per profile)', 'secret': True, 'required': True, 'env_var': 'RECALLOOM_REFRESH_TOKEN'},
            {'key': 'recall_indicator', 'label': 'Recall indicator', 'description': 'Show a status line in chat when memory is automatically recalled. Does not change recall itself.', 'type': 'boolean', 'default': RECALL_INDICATOR, 'env_var': 'RECALLOOM_RECALL_INDICATOR'},
            {'key': 'prefetch_timeout', 'label': 'Prefetch timeout (seconds)', 'description': 'Maximum automatic recall wall-clock budget, including network transport.', 'type': 'number', 'default': PREFETCH_TIMEOUT, 'minimum': PREFETCH_TIMEOUT_MIN, 'maximum': PREFETCH_TIMEOUT_MAX, 'step': 0.1, 'env_var': 'RECALLOOM_PREFETCH_TIMEOUT'},
            {'key': 'time_zone', 'description': 'IANA time zone of your conversations', 'default': 'UTC', 'env_var': 'RECALLOOM_TIME_ZONE'},
            {'key': 'curator_provider', 'description': 'Auxiliary provider for curation', 'default': 'gemini', 'env_var': 'RECALLOOM_CURATOR_PROVIDER'},
            {'key': 'curator_model', 'description': 'Curation model', 'default': 'gemini-3.8-flash', 'env_var': 'RECALLOOM_CURATOR_MODEL'},
        ]

    def save_config(self, values: dict[str, Any], hermes_home: str) -> None:
        home = Path(hermes_home)
        # Preserve unrelated/legacy keys on partial saves. Never persist a newly
        # supplied secret in the JSON file; Hermes owns secret storage.
        safe = _read_config(home)
        allowed = {f['key'] for f in self.get_config_schema() if not f.get('secret')}
        for key, value in values.items():
            if key not in allowed or value in (None, ''):
                continue
            if key == 'recall_indicator':
                value = _recall_indicator(value)
            elif key == 'prefetch_timeout':
                value = _prefetch_timeout(value)
            safe[key] = value
        path = home / CONFIG_FILE
        # Atomic replacement prevents readers seeing a half-written config.
        home.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix='.recalloom-config-', dir=home)
        try:
            with os.fdopen(fd, 'w', encoding='utf8') as out:
                json.dump(safe, out, ensure_ascii=False, indent=2)
                out.write('\n')
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def diagnostics(self) -> dict[str, Any]:
        """Local counters only (no content): batches, model calls and time, recalls."""
        return self._outbox.stats() if self._outbox else {}

    # --- curator model -----------------------------------------------------------
    def _call_curator(self, prompt: list) -> str:
        from agent.auxiliary_client import call_llm  # Hermes runtime only
        response = call_llm(task='recalloom_curator', provider=self._config.get('curator_provider') or 'gemini',
                            model=self._config.get('curator_model') or 'gemini-3.8-flash', messages=prompt, temperature=0,
                            max_tokens=2000, timeout=60, reasoning_config={'enabled': True, 'effort': 'low'})
        return response.choices[0].message.content or ''
