"""Pace client-owned 504 retries across proxy workers without replaying requests."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import math
import time
from collections.abc import Mapping
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

from redis.exceptions import RedisError

from app.core import redis as redis_core
from app.core.config import settings
from app.services.research_llm_transport import CancellationCheck, _until_cancelled

_REDIS_TIMEOUT_SECONDS = 0.25
_LOCAL_MAX_KEYS = 512
_local_deadlines: dict[str, float] = {}

# Redis time keeps a deadline consistent across workers with different clocks.
_REMAINING_SCRIPT = """
local deadline = tonumber(redis.call('GET', KEYS[1]))
if not deadline then return 0 end
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
return math.max(0, deadline - now)
"""
_RECORD_SCRIPT = """
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local deadline = math.max(tonumber(redis.call('GET', KEYS[1])) or 0, now + tonumber(ARGV[1]))
redis.call('SET', KEYS[1], string.format('%.0f', deadline), 'PX', math.max(1, deadline - now))
return deadline - now
"""


class NativeRetryWaitExceeded(Exception):
    """The remaining provider cooldown exceeds this request's wait budget."""

    def __init__(self, remaining: float):
        """Retain a safe Retry-After value without exposing binding information."""
        super().__init__("Native retry cooldown exceeds the configured wait budget")
        self.retry_after = str(math.ceil(remaining))


def native_retry_key(credentials: Mapping[str, object]) -> str:
    """Hash the private workspace, session and provider binding into a Redis key.

    Args:
        credentials: Resolved server-issued credentials, never caller headers.

    Returns:
        A keyed digest containing no readable credentials or workspace identifiers.
    """
    fields = (
        "workspace_id",
        "session_id",
        "user_id",
        "task_id",
        "type",
        "base_url",
        "model",
        "api_key",
        "auth_token",
        "provider_id",
        "binding_id",
        "configuration_id",
    )
    binding = json.dumps([credentials.get(field) for field in fields], separators=(",", ":"))
    digest = hmac.new(settings.SECRET_KEY.encode(), binding.encode(), hashlib.sha256).hexdigest()
    return f"llmproxy:native-retry:{digest}"


def _cooldown_seconds(retry_after: str | None) -> float:
    """Honor finite upstream seconds or HTTP dates above the configured minimum."""
    minimum = settings.PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS
    if not retry_after:
        return minimum
    try:
        delay = float(retry_after)
    except ValueError:
        try:
            delay = (parsedate_to_datetime(retry_after) - datetime.now(UTC)).total_seconds()
        except (ValueError, TypeError, OverflowError):
            return minimum
    return max(minimum, delay) if math.isfinite(delay) else minimum


def _remember_deadline(key: str, delay: float) -> None:
    """Keep a small expiring fallback for failures of the shared Redis service."""
    now = time.monotonic()
    for expired in [item for item, deadline in _local_deadlines.items() if deadline <= now]:
        del _local_deadlines[expired]
    if key not in _local_deadlines and len(_local_deadlines) >= _LOCAL_MAX_KEYS:
        del _local_deadlines[min(_local_deadlines, key=_local_deadlines.get)]
    _local_deadlines[key] = max(_local_deadlines.get(key, 0), now + delay)


async def _redis_remaining(key: str, delay: float | None = None) -> float:
    """Atomically read or extend a shared deadline with bounded Redis I/O."""
    async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
        client = await redis_core.get_async_redis()
        arguments = () if delay is None else (math.ceil(delay * 1000),)
        remaining_ms = await client.eval(_REMAINING_SCRIPT if delay is None else _RECORD_SCRIPT, 1, key, *arguments)
    return max(0, float(remaining_ms) / 1000)


async def wait_native_retry_cooldown(key: str, cancelled: CancellationCheck) -> None:
    """Wait once before forwarding, including when an adapter discards headers.

    Redis outages preserve known local deadlines and impose the minimum delay
    even on a worker without local evidence. Only healthy Redis coordinates
    longer provider cooldowns across workers. Every wait remains cancellable.

    Args:
        key: Private binding key returned by ``native_retry_key``.
        cancelled: Current downstream disconnect or turn-stop check.

    Raises:
        NativeRetryWaitExceeded: Remaining cooldown exceeds the wait budget.
        ResearchRequestCancelled: The author stops or disconnects while waiting.
    """

    async def wait() -> None:
        started = time.monotonic()
        budget_end = started + settings.PAPER_MODEL_MAX_RETRY_WAIT_SECONDS
        fallback_end = started + settings.PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS
        while True:
            try:
                remaining = await _redis_remaining(key)
            except (RedisError, OSError, TimeoutError, ValueError, TypeError):
                remaining = max(0, fallback_end - time.monotonic())
            remaining = max(remaining, _local_deadlines.get(key, 0) - time.monotonic())
            if remaining <= 0:
                return
            if remaining > budget_end - time.monotonic():
                raise NativeRetryWaitExceeded(remaining)
            await asyncio.sleep(remaining)

    await _until_cancelled(wait(), cancelled)


async def record_native_retry_cooldown(key: str, retry_after: str | None, cancelled: CancellationCheck) -> str:
    """Extend the 504 barrier and return the client-visible Retry-After seconds.

    Args:
        key: Private binding key returned by ``native_retry_key``.
        retry_after: Optional upstream cooldown in seconds or HTTP-date form.
        cancelled: Current downstream disconnect or turn-stop check.

    Returns:
        Whole seconds rounded upward, preserving a longer existing cooldown.
    """
    delay = _cooldown_seconds(retry_after)
    _remember_deadline(key, delay)

    async def record() -> float:
        try:
            return max(delay, await _redis_remaining(key, delay))
        except (RedisError, OSError, TimeoutError, ValueError, TypeError):
            return delay

    return str(math.ceil(await _until_cancelled(record(), cancelled)))
