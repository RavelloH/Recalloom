"""Minimal stand-ins for running the provider's tests outside Hermes. Never used inside Hermes."""
from __future__ import annotations

import contextvars
import threading
from dataclasses import dataclass


class MemoryProvider:  # pragma: no cover - interface only
    pre_compress_checkpoint_api_version = 1


@dataclass(frozen=True)
class RecallStatus:
    provider_label: str
    count: int
    glyph: str = '🧠'


def spawn_context_thread(target, *, name: str, daemon: bool = True, args=(), kwargs=None) -> threading.Thread:
    ctx = contextvars.copy_context()
    return threading.Thread(target=lambda: ctx.run(target, *args, **(kwargs or {})), name=name, daemon=daemon)
