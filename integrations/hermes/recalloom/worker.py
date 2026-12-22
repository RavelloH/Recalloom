"""Background curation for one profile: upload turns, then candidates -> model -> commit.

Runs on the provider's own thread (never Hermes' shared FIFO), one batch at a time per
profile. The server owns the prompt. A reply is persisted before commit; a lost response
is retried as a commit of the same reply. Stale candidates are rebuilt once; an
unparseable reply is retried once and then committed as an explicit defer, so evidence
is kept and the watermark still moves without blocking forever.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
from typing import Callable, Optional

from .client import RecalloomClient, RecalloomError
from .store import Outbox

logger = logging.getLogger('recalloom.provider')
LLM = Callable[[list], str]
TURNS, IDLE_S, CHARS = 5, 60.0, 24000  # ~8k tokens of CJK-heavy text
BACKOFF = (5, 30, 120, 600, 1800)
# Server limits: 16384 UTF-8 bytes per message, 64000 bytes per request body.
MESSAGE_BYTES, BODY_BYTES = 16000, 60000


def _json_bytes(value: object) -> int:
    return len(json.dumps(value, ensure_ascii=False).encode())


def split_message(text: str) -> list[str]:
    """Consecutive pieces within the limits, cut after a newline when one is near."""
    if len(text.encode()) <= 16384 and _json_bytes(text) <= 3 * MESSAGE_BYTES:
        return [text]
    parts, start, size = [], 0, 0
    for i, char in enumerate(text):
        width = _json_bytes(char) - 2
        if size + width > MESSAGE_BYTES:
            newline = text.rfind('\n', start + (i - start) // 2, i)
            end = newline + 1 if newline >= 0 else i
            parts.append(text[start:end])
            start, size = end, _json_bytes(text[end:i]) - 2
        size += width
    parts.append(text[start:])
    return parts


class CurationWorker:
    def __init__(self, outbox: Outbox, client: RecalloomClient, llm: LLM, spawn: Callable[..., threading.Thread],
                 on_exit: Optional[Callable[[], None]] = None):
        self.outbox, self.client, self.llm = outbox, client, llm
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = spawn(self._run, name='recalloom-curation')
        self._failures = 0
        self._on_exit = on_exit

    def start(self) -> None:
        self._thread.start()

    def wake(self) -> None:
        self._wake.set()

    def stop(self, timeout: float = 3.0) -> bool:
        """Ask the thread to stop; True once it has exited. A curator model call can outlast
        the timeout: the caller must then keep the outbox open so its reply is still saved."""
        self._stop.set()
        self._wake.set()
        if self._thread.ident is None:
            return True
        self._thread.join(timeout)
        return not self._thread.is_alive()

    def _run(self) -> None:
        try:
            while not self._stop.is_set():
                self._wake.wait(timeout=30)
                self._wake.clear()
                if self._stop.is_set():
                    break
                try:
                    self.run_once()
                    self._failures = 0
                except RecalloomError as error:
                    self._failures += 1
                    logger.info('Recalloom unavailable (%s); retrying later', error.code)
                    self._stop.wait(BACKOFF[min(self._failures, len(BACKOFF)) - 1])
                except Exception:  # never let the thread die
                    self._failures += 1
                    logger.exception('Recalloom curation step failed')
                    self._stop.wait(BACKOFF[min(self._failures, len(BACKOFF)) - 1])
        finally:
            # The provider may have returned from a bounded shutdown while a paid model
            # call is still running. The worker owns cleanup at its actual exit.
            if self._on_exit is not None:
                self._on_exit()

    # --- one pass (also called directly by tests) --------------------------
    def run_once(self) -> dict:
        uploaded = self.upload()
        curated = 0
        for session in self.outbox.due_sessions(IDLE_S, TURNS, CHARS):
            if self._stop.is_set():
                break
            curated += self.curate(session)
        return {'uploaded': uploaded, 'curated': curated}

    def upload(self) -> int:
        total = 0
        while not self._stop.is_set():
            self.outbox.split_oversized(split_message)
            rows = self.outbox.pending_uploads(50)
            if not rows:
                return total
            session = rows[0][0]
            batch = [r for r in rows if r[0] == session]
            body = {'sessionId': session,
                    'messages': [{'hostId': f'{session}:{seq}', 'seq': seq, 'role': role, 'text': text, 'at': at, 'timeZone': tz}
                                 for _, seq, role, text, at, tz in batch]}
            while len(batch) > 1 and _json_bytes(body) > BODY_BYTES:
                batch.pop()
                body['messages'].pop()
            self.client.call('POST', 'interactions/append', body)
            self.outbox.mark_uploaded(session, [r[1] for r in batch])
            total += len(batch)
        return total

    def curate(self, session: str) -> int:
        """Process at most a few batches for one session; returns batches committed."""
        done = 0
        for _ in range(4):
            if self._stop.is_set():
                break
            batch = self.outbox.batch(session)
            if batch and batch['next_at'] > time.time():
                return done
            if not batch:
                result = self.client.call('POST', 'mutations/candidates', {'sessionId': session}, timeout=20)
                if not result.get('candidateSetId'):
                    self.outbox.curated(session)
                    return done
                self.outbox.start_batch(session, result['candidateSetId'], result['prompt'])
                batch = self.outbox.batch(session)
            if batch['reply'] is None:
                try:
                    started = time.monotonic()
                    reply = self.llm(batch['prompt'])
                    self.outbox.bump('model_calls')
                    self.outbox.bump('model_ms', (time.monotonic() - started) * 1000)
                except Exception as error:  # model/network failure: bounded backoff, no commit
                    logger.info('Curator model call failed: %s', type(error).__name__)
                    self.outbox.model_failed(session, BACKOFF[min(batch['model_attempts'], len(BACKOFF) - 1)])
                    return done
                self.outbox.save_reply(session, reply)
                batch = self.outbox.batch(session)
            try:
                self.client.call('POST', 'mutations/commit', {'candidateSetId': batch['candidate_set'], 'reply': batch['reply']}, timeout=20)
            except RecalloomError as error:
                if error.code == 'STALE_CANDIDATES' or error.code == 'CANDIDATES_NOT_FOUND':
                    self.outbox.finish_batch(session)  # rebuild from fresh candidates
                    self.outbox.bump('stale_candidates')
                    continue
                if error.code == 'CURATOR_OUTPUT_INVALID':
                    self.outbox.bump('invalid_replies')
                    if batch['model_attempts'] < 2:
                        self.outbox.save_reply(session, None)  # type: ignore[arg-type]
                        continue
                    self.outbox.save_reply(session, defer_all(batch['prompt'], 'curator output was not valid JSON'))
                    continue
                if error.transient:
                    self.outbox.commit_failed(session, BACKOFF[min(batch['commit_attempts'], len(BACKOFF) - 1)])
                    raise
                # Permanent rejection (e.g. revoked grant): keep the batch, back off long.
                self.outbox.commit_failed(session, 3600)
                raise
            self.outbox.finish_batch(session)
            self.outbox.bump('batches')
            done += 1
        return done


def defer_all(prompt: list, reason: str) -> str:
    """A reply that defers every message in the batch, keeping its evidence for later."""
    try:
        ids = [m['id'] for m in json.loads(prompt[1]['content'])['messages']]
    except (KeyError, IndexError, ValueError, TypeError):
        ids = []
    # One defer per 20 messages (the protocol's per-operation citation limit); none is dropped.
    return json.dumps({'ops': [{'op': 'defer', 'sourceIds': ids[i:i + 20], 'reason': reason} for i in range(0, len(ids), 20)]})


_RECALL_BLOCK = re.compile(r'<recalloom-memory>[\s\S]*?</recalloom-memory>')


def strip_recall(text: Optional[str]) -> str:
    return _RECALL_BLOCK.sub('', text or '').strip()
