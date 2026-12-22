"""Durable local outbox for one Hermes profile (SQLite, WAL).

Every turn is written here before the hook returns; uploads and curation happen later on
the provider's own worker. A message has a stable host ID (session + local sequence), so
re-sending after a crash is idempotent on the server. Model replies are persisted before
commit, so network retries never pay for a second model call.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

SCHEMA = """
CREATE TABLE IF NOT EXISTS messages(
  session TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
  at TEXT NOT NULL, tz TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', created REAL NOT NULL,
  PRIMARY KEY(session, seq));
CREATE TABLE IF NOT EXISTS sessions(
  session TEXT PRIMARY KEY, parent TEXT, next_seq INTEGER NOT NULL DEFAULT 1, last_turn REAL NOT NULL DEFAULT 0,
  unprocessed_turns INTEGER NOT NULL DEFAULT 0, unprocessed_chars INTEGER NOT NULL DEFAULT 0, urgent INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS batches(
  session TEXT PRIMARY KEY, candidate_set TEXT NOT NULL, prompt TEXT NOT NULL, reply TEXT,
  model_attempts INTEGER NOT NULL DEFAULT 0, commit_attempts INTEGER NOT NULL DEFAULT 0, next_at REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS injected(session TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(session, ref));
CREATE TABLE IF NOT EXISTS stats(key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


class Outbox:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None, timeout=10)
        self._db.execute('PRAGMA journal_mode=WAL')
        self._db.execute('PRAGMA synchronous=NORMAL')
        self._db.executescript(SCHEMA)

    def _q(self, sql: str, *args: Any):
        with self._lock:
            return self._db.execute(sql, args).fetchall()

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # --- turns -------------------------------------------------------------
    def ensure_session(self, session: str, parent: Optional[str] = None) -> None:
        self._q('INSERT OR IGNORE INTO sessions(session, parent) VALUES(?, ?)', session, parent)

    def append_turn(self, session: str, items: list[tuple[str, str]], at: str, tz: str) -> None:
        """Atomically append (role, text) items with the session's next sequence numbers."""
        self.ensure_session(session)
        with self._lock:
            cur = self._db.cursor()
            cur.execute('BEGIN IMMEDIATE')
            try:
                (seq,) = cur.execute('SELECT next_seq FROM sessions WHERE session=?', (session,)).fetchone()
                chars = 0
                for role, text in items:
                    cur.execute('INSERT INTO messages(session, seq, role, text, at, tz, created) VALUES(?,?,?,?,?,?,?)',
                                (session, seq, role, text, at, tz, time.time()))
                    seq += 1
                    chars += len(text)
                cur.execute('UPDATE sessions SET next_seq=?, last_turn=?, unprocessed_turns=unprocessed_turns+1, '
                            'unprocessed_chars=unprocessed_chars+? WHERE session=?', (seq, time.time(), chars, session))
                cur.execute('COMMIT')
            except Exception:
                cur.execute('ROLLBACK')
                raise

    def pending_uploads(self, limit: int = 50) -> list[tuple]:
        return self._q("SELECT session, seq, role, text, at, tz FROM messages WHERE state='pending' ORDER BY created, seq LIMIT ?", limit)

    def split_oversized(self, split: Callable[[str], list[str]]) -> None:
        """Rewrite pending messages the server would reject as several consecutive ones.

        The server holds one message per (session, seq), so later rows move up. A request
        with an oversized message is rejected whole, so none of the moved rows was accepted."""
        large = self._q("SELECT session, seq FROM messages WHERE state='pending' AND length(CAST(text AS BLOB))>8000 "
                        'ORDER BY session, seq DESC')  # descending: a split never moves a row still to be visited
        for session, seq in large:
            with self._lock:
                cur = self._db.cursor()
                cur.execute('BEGIN IMMEDIATE')
                try:
                    row = cur.execute("SELECT role, text, at, tz, created FROM messages WHERE session=? AND seq=? AND state='pending'",
                                      (session, seq)).fetchone()
                    parts = split(row[1]) if row else []
                    if len(parts) > 1:
                        role, _, at, tz, created = row
                        extra = len(parts) - 1
                        cur.execute('UPDATE messages SET seq=-(seq+?) WHERE session=? AND seq>?', (extra, session, seq))
                        cur.execute('UPDATE messages SET seq=-seq WHERE session=? AND seq<0', (session,))
                        cur.execute('UPDATE messages SET text=? WHERE session=? AND seq=?', (parts[0], session, seq))
                        cur.executemany('INSERT INTO messages(session, seq, role, text, at, tz, created) VALUES(?,?,?,?,?,?,?)',
                                        [(session, seq + i, role, part, at, tz, created) for i, part in enumerate(parts) if i])
                        cur.execute('UPDATE sessions SET next_seq=next_seq+? WHERE session=?', (extra, session))
                    cur.execute('COMMIT')
                except Exception:
                    cur.execute('ROLLBACK')
                    raise

    def mark_uploaded(self, session: str, seqs: list[int]) -> None:
        self._q(f"UPDATE messages SET state='uploaded' WHERE session=? AND seq IN ({','.join('?' * len(seqs))})", session, *seqs)

    def drop_pending(self, session: str) -> int:
        """/undo: turns not yet uploaded are withdrawn locally; uploaded ones are the server's."""
        rows = self._q("SELECT count(*) FROM messages WHERE session=? AND state='pending'", session)
        self._q("UPDATE messages SET state='withdrawn' WHERE session=? AND state='pending'", session)
        return rows[0][0]

    def mark_urgent(self, session: str) -> None:
        self.ensure_session(session)
        self._q('UPDATE sessions SET urgent=1 WHERE session=?', session)

    def due_sessions(self, idle_s: float, turns: int, chars: int) -> list[str]:
        """Sessions whose uploaded turns should be curated now (count, size, idle or urgent)."""
        now = time.time()
        rows = self._q('SELECT session, last_turn, unprocessed_turns, unprocessed_chars, urgent FROM sessions '
                       'WHERE unprocessed_turns>0 OR urgent=1 OR session IN (SELECT session FROM batches)')
        due = []
        for session, last, n, c, urgent in rows:
            if not self._q("SELECT 1 FROM messages WHERE session=? AND state='pending' LIMIT 1", session) and \
               (urgent or n >= turns or c >= chars or (n and now - last >= idle_s) or self.batch(session)):
                due.append(session)
        return due

    def curated(self, session: str) -> None:
        self._q('UPDATE sessions SET unprocessed_turns=0, unprocessed_chars=0, urgent=0 WHERE session=?', session)

    # --- curator batches ---------------------------------------------------
    def batch(self, session: str) -> Optional[dict]:
        rows = self._q('SELECT candidate_set, prompt, reply, model_attempts, commit_attempts, next_at FROM batches WHERE session=?', session)
        if not rows:
            return None
        c, p, r, m, k, n = rows[0]
        return {'candidate_set': c, 'prompt': json.loads(p), 'reply': r, 'model_attempts': m, 'commit_attempts': k, 'next_at': n}

    def start_batch(self, session: str, candidate_set: str, prompt: Any) -> None:
        self._q('INSERT OR REPLACE INTO batches(session, candidate_set, prompt) VALUES(?,?,?)', session, candidate_set, json.dumps(prompt, ensure_ascii=False))

    def save_reply(self, session: str, reply: str) -> None:
        self._q('UPDATE batches SET reply=?, model_attempts=model_attempts+1 WHERE session=?', reply, session)

    def model_failed(self, session: str, delay: float) -> None:
        self._q('UPDATE batches SET model_attempts=model_attempts+1, next_at=? WHERE session=?', time.time() + delay, session)

    def commit_failed(self, session: str, delay: float) -> None:
        self._q('UPDATE batches SET commit_attempts=commit_attempts+1, next_at=? WHERE session=?', time.time() + delay, session)

    def finish_batch(self, session: str) -> None:
        self._q('DELETE FROM batches WHERE session=?', session)

    # --- injected-context ledger (dedupe only what is still in the model context) ---
    # Memory refs are stored as-is; knowledge pointers carry a 'k:' prefix in the same
    # ledger, so both are cleared together when the context is replaced.
    def injected(self, session: str, knowledge: bool = False) -> list[str]:
        if knowledge:
            return [r[0][2:] for r in self._q("SELECT ref FROM injected WHERE session=? AND ref LIKE 'k:%' ORDER BY rowid DESC LIMIT 300", session)]
        return [r[0] for r in self._q("SELECT ref FROM injected WHERE session=? AND ref NOT LIKE 'k:%' LIMIT 300", session)]

    def add_injected(self, session: str, refs: list[str], knowledge: bool = False) -> None:
        for ref in refs:
            # Knowledge uses a bounded recent-version window. Re-injection of an old
            # pointer moves it to the newest end; Memory retains its existing semantics.
            statement = 'INSERT OR REPLACE' if knowledge else 'INSERT OR IGNORE'
            self._q(statement + ' INTO injected(session, ref) VALUES(?,?)', session, ('k:' + ref) if knowledge else ref)

    def clear_injected(self, session: str) -> None:
        self._q('DELETE FROM injected WHERE session=?', session)

    # --- counters (no content) ---------------------------------------------
    def bump(self, key: str, by: float = 1) -> None:
        self._q("INSERT INTO stats(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS REAL)+?", key, str(by), by)

    def stats(self) -> dict[str, float]:
        return {k: float(v) for k, v in self._q('SELECT key, value FROM stats')}
