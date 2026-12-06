"""Recalloom Provider REST client (stdlib only).

OAuth: the owner authorizes once on a workstation (scripts/recalloom-provider-authorize.mjs),
which yields a public client ID and a refresh token. The provider exchanges it for access
tokens and persists rotated refresh tokens in its own profile state file (mode 0600).
Tokens and memory bodies are never logged.
"""
from __future__ import annotations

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
    def __init__(self, status: int, code: str):
        super().__init__(f'{status} {code}')
        self.status = status
        self.code = code

    @property
    def transient(self) -> bool:
        return self.status in (0, 408, 429, 500, 502, 503, 504)


class TokenStore:
    """Refresh token persisted per profile; the environment value is only the seed."""

    def __init__(self, path: Path, seed_refresh: str, client_id: str):
        self.path = path
        self.client_id = client_id
        self._lock = threading.Lock()
        self._access: Optional[str] = None
        self._expires = 0.0
        self._refresh = seed_refresh
        try:
            saved = json.loads(path.read_text(encoding='utf8'))
            if saved.get('client_id') == client_id and saved.get('refresh_token'):
                self._refresh = saved['refresh_token']
        except (OSError, ValueError):
            pass

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix('.tmp')
        tmp.write_text(json.dumps({'client_id': self.client_id, 'refresh_token': self._refresh}), encoding='utf8')
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, self.path)

    def access_token(self, base_url: str, timeout: float, force: bool = False) -> str:
        with self._lock:
            if self._access and not force and time.time() < self._expires - 60:
                return self._access
            if not self._refresh:
                raise RecalloomError(401, 'NOT_AUTHORIZED')
            body = urllib.parse.urlencode({'grant_type': 'refresh_token', 'client_id': self.client_id,
                                           'refresh_token': self._refresh, 'resource': base_url.rstrip('/') + '/mcp'}).encode()
            request = urllib.request.Request(base_url.rstrip('/') + '/oauth/token', data=body, method='POST',
                                             headers={'content-type': 'application/x-www-form-urlencoded', 'user-agent': USER_AGENT})
            try:
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    data = json.loads(response.read().decode())
            except urllib.error.HTTPError as error:
                raise RecalloomError(error.code, 'TOKEN_REFRESH_FAILED') from None
            except (urllib.error.URLError, TimeoutError, OSError):
                raise RecalloomError(0, 'NETWORK') from None
            self._access = data['access_token']
            self._expires = time.time() + float(data.get('expires_in', 3600))
            if data.get('refresh_token') and data['refresh_token'] != self._refresh:
                self._refresh = data['refresh_token']
                self._save()
            elif not self.path.exists():
                self._save()
            return self._access



class RecalloomClient:
    def __init__(self, base_url: str, tokens: TokenStore):
        self.base_url = base_url.rstrip('/')
        self.tokens = tokens

    def call(self, method: str, path: str, body: Any = None, timeout: float = 10.0) -> Any:
        """One request with a single transparent token refresh on 401."""
        for attempt in (0, 1):
            token = self.tokens.access_token(self.base_url, timeout, force=attempt == 1)
            data = None if body is None else json.dumps(body, ensure_ascii=False).encode()
            request = urllib.request.Request(self.base_url + PROVIDER_PATH + path, data=data, method=method,
                                             headers={'authorization': 'Bearer ' + token, 'content-type': 'application/json',
                                                      'accept': 'application/json', 'user-agent': USER_AGENT})
            try:
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    return json.loads(response.read().decode() or 'null')
            except urllib.error.HTTPError as error:
                code = 'HTTP_' + str(error.code)
                try:
                    code = json.loads(error.read().decode()).get('code', code)
                except (ValueError, OSError):
                    pass
                if error.code == 401 and attempt == 0:
                    continue
                raise RecalloomError(error.code, code) from None
            except (urllib.error.URLError, TimeoutError, OSError):
                raise RecalloomError(0, 'NETWORK') from None
        raise RecalloomError(401, 'UNAUTHORIZED')
