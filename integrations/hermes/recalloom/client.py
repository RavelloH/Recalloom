"""Recalloom Provider REST client (stdlib only).

OAuth: the owner authorizes once on a workstation (scripts/recalloom-provider-authorize.mjs),
which yields a public client ID and a refresh token. The provider exchanges it for access
tokens and persists rotated refresh tokens in its own profile state file (mode 0600).
Tokens and memory bodies are never logged.
"""
from __future__ import annotations

import http.client
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

PROVIDER_PATH = '/mcp/provider/v1/'
# Cloudflare rejects the default Python-urllib user agent (error 1010) before the Worker runs.
USER_AGENT = 'recalloom-hermes-provider/1'


class RecalloomError(Exception):
    def __init__(self, status: int, code: str, message: str = '', details: Any = None):
        super().__init__(f'{status} {code}')
        self.status = status
        self.code = code
        self.message = message
        self.details = details

    @property
    def transient(self) -> bool:
        return self.status in (0, 408, 429, 500, 502, 503, 504)


def remaining(deadline: float) -> float:
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise RecalloomError(408, 'DEADLINE_EXCEEDED')
    return seconds


def _scope_list(value: Any) -> Optional[list[str]]:
    if isinstance(value, str):
        return sorted(set(value.split()))
    if isinstance(value, list) and all(isinstance(v, str) for v in value):
        return sorted(set(value))
    return None


def cached_scope(path: Path, client_id: str = '') -> Optional[list[str]]:
    """Scope persisted from the last token response, or None when unknown. No network."""
    try:
        saved = json.loads(path.read_text(encoding='utf8'))
    except (OSError, ValueError):
        return None
    if client_id and saved.get('client_id') != client_id:
        return None
    return _scope_list(saved.get('scope'))


class TokenStore:
    """OAuth state persisted per profile (mode 0600); the environment value is only the seed.

    The short-lived access token is persisted with its expiry so new processes (CLI
    one-shot sessions, restarts) skip a refresh round trip. Several processes may share a
    profile (gateway and CLI): a refresh that fails re-reads the file once, because another
    process may have rotated the refresh token in the meantime."""

    def __init__(self, path: Path, seed_refresh: str, client_id: str):
        self.path = path
        self.client_id = client_id
        self._lock = threading.Lock()
        self._access: Optional[str] = None
        self._expires = 0.0
        self._refresh = seed_refresh
        self.scope: Optional[list[str]] = None
        self._load()

    def _load(self) -> bool:
        """Adopt the persisted state if it belongs to this client. True if anything changed."""
        try:
            saved = json.loads(self.path.read_text(encoding='utf8'))
        except (OSError, ValueError):
            return False
        if saved.get('client_id') != self.client_id or not saved.get('refresh_token'):
            return False
        changed = saved['refresh_token'] != self._refresh
        self._refresh = saved['refresh_token']
        self.scope = _scope_list(saved.get('scope')) or self.scope
        expires = saved.get('access_expires_at')
        if isinstance(saved.get('access_token'), str) and isinstance(expires, (int, float)) and expires > self._expires:
            self._access, self._expires = saved['access_token'], float(expires)
            changed = True
        return changed

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix('.tmp')
        state: dict[str, Any] = {'client_id': self.client_id, 'refresh_token': self._refresh}
        if self.scope is not None:
            state['scope'] = ' '.join(self.scope)
        if self._access:
            state['access_token'], state['access_expires_at'] = self._access, self._expires
        tmp.write_text(json.dumps(state), encoding='utf8')
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, self.path)

    def _refresh_once(self, base_url: str, deadline: float) -> dict:
        body = urllib.parse.urlencode({'grant_type': 'refresh_token', 'client_id': self.client_id,
                                       'refresh_token': self._refresh, 'resource': base_url.rstrip('/') + '/mcp'}).encode()
        request = urllib.request.Request(base_url.rstrip('/') + '/oauth/token', data=body, method='POST',
                                         headers={'content-type': 'application/x-www-form-urlencoded', 'user-agent': USER_AGENT})
        try:
            with urllib.request.urlopen(request, timeout=remaining(deadline)) as response:
                return json.loads(response.read().decode())
        except urllib.error.HTTPError as error:
            raise RecalloomError(error.code, 'TOKEN_REFRESH_FAILED') from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise RecalloomError(0, 'NETWORK') from None

    def access_token(self, base_url: str, timeout: float, force: bool = False) -> str:
        deadline = time.monotonic() + timeout
        if not self._lock.acquire(timeout=remaining(deadline)):
            raise RecalloomError(408, 'DEADLINE_EXCEEDED')
        try:
            if self._access and not force and time.time() < self._expires - 60:
                return self._access
            # Another process may already hold a fresh token.
            stale = self._access
            if self._load() and not force and self._access != stale and time.time() < self._expires - 60:
                return self._access
            if not self._refresh:
                raise RecalloomError(401, 'NOT_AUTHORIZED')
            try:
                data = self._refresh_once(base_url, deadline)
            except RecalloomError as error:
                # Lost a rotation race with another process: adopt its refresh token, retry once.
                if error.status in (400, 401) and self._load():
                    if not force and self._access and time.time() < self._expires - 60:
                        return self._access
                    data = self._refresh_once(base_url, deadline)
                else:
                    raise
            self._access = data['access_token']
            self._expires = time.time() + float(data.get('expires_in', 3600))
            scope = _scope_list(data.get('scope'))
            if scope is not None:
                self.scope = scope  # the granted scope, persisted so tools and prompt match it next session
            if data.get('refresh_token'):
                self._refresh = data['refresh_token']
            self._save()
            return self._access
        finally:
            self._lock.release()


class RecalloomClient:
    """Keeps one HTTPS connection alive per client: in a long-running gateway this saves a
    TCP+TLS handshake (hundreds of ms across regions) on every recall after the first."""

    def __init__(self, base_url: str, tokens: TokenStore):
        self.base_url = base_url.rstrip('/')
        self.tokens = tokens
        parsed = urllib.parse.urlsplit(self.base_url)
        self._https = parsed.scheme == 'https'
        self._host, self._port = parsed.hostname or '', parsed.port
        self._conn: Optional[http.client.HTTPConnection] = None
        self._conn_lock = threading.Lock()

    def _send_once(self, method: str, path: str, data: Optional[bytes], headers: dict, deadline: float) -> tuple[int, bytes]:
        """A request that may change state: sent exactly once on its own connection. A dropped
        pooled connection cannot tell whether the server applied it, and a private connection
        never waits behind (or blocks) recall on the shared one."""
        cls = http.client.HTTPSConnection if self._https else http.client.HTTPConnection
        conn = cls(self._host, self._port, timeout=remaining(deadline))
        try:
            conn.request(method, path, body=data, headers=headers)
            if conn.sock is not None:
                conn.sock.settimeout(remaining(deadline))
            response = conn.getresponse()
            payload = response.read()
            return response.status, payload
        finally:
            conn.close()

    def _send(self, method: str, path: str, data: Optional[bytes], headers: dict, deadline: float,
              idempotent: bool = True) -> tuple[int, bytes]:
        if not idempotent:
            return self._send_once(method, path, data, headers, deadline)
        if not self._conn_lock.acquire(timeout=remaining(deadline)):
            raise RecalloomError(408, 'DEADLINE_EXCEEDED')
        try:
            for fresh in (False, True):
                timeout = remaining(deadline)
                if fresh or self._conn is None:
                    if self._conn is not None:
                        self._conn.close()
                    cls = http.client.HTTPSConnection if self._https else http.client.HTTPConnection
                    self._conn = cls(self._host, self._port, timeout=timeout)
                self._conn.timeout = timeout
                if self._conn.sock is not None:
                    self._conn.sock.settimeout(timeout)
                try:
                    self._conn.request(method, path, body=data, headers=headers)
                    if self._conn.sock is not None:
                        self._conn.sock.settimeout(remaining(deadline))
                    response = self._conn.getresponse()
                    if self._conn.sock is not None:
                        self._conn.sock.settimeout(remaining(deadline))
                    payload = response.read()
                    remaining(deadline)
                    return response.status, payload
                except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError, http.client.CannotSendRequest):
                    if fresh:  # a stale pooled connection is retried once on a new one
                        self._conn.close()
                        self._conn = None
                        raise
                    continue
                except Exception:
                    self._conn.close()
                    self._conn = None
                    raise
        finally:
            self._conn_lock.release()
        raise ConnectionError('unreachable')

    def close(self) -> None:
        with self._conn_lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def call(self, method: str, path: str, body: Any = None, timeout: float = 10.0, idempotent: bool = True) -> Any:
        """One request with a single transparent token refresh on 401 (rejected before any
        processing, so safe even for writes). Non-idempotent requests are never re-sent."""
        deadline = time.monotonic() + timeout
        for attempt in (0, 1):
            token = self.tokens.access_token(self.base_url, remaining(deadline), force=attempt == 1)
            data = None if body is None else json.dumps(body, ensure_ascii=False).encode()
            headers = {'authorization': 'Bearer ' + token, 'content-type': 'application/json',
                       'accept': 'application/json', 'user-agent': USER_AGENT}
            try:
                if idempotent:
                    status, payload = self._send(method, PROVIDER_PATH + path, data, headers, deadline)
                else:
                    status, payload = self._send(method, PROVIDER_PATH + path, data, headers, deadline, idempotent=False)
            except (OSError, http.client.HTTPException, TimeoutError):
                raise RecalloomError(0, 'NETWORK') from None
            if status < 400:
                return json.loads(payload.decode() or 'null')
            code, message, details = 'HTTP_' + str(status), '', None
            try:
                parsed = json.loads(payload.decode())
                if isinstance(parsed, dict):
                    code = parsed.get('code', code)
                    message = str(parsed.get('message') or '')[:500]
                    details = parsed.get('details')
            except ValueError:
                pass
            if status == 401 and attempt == 0:
                continue
            raise RecalloomError(status, code, message, details)
        raise RecalloomError(401, 'UNAUTHORIZED')
