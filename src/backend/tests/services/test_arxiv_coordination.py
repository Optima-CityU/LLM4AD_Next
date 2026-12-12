"""Tests for process-independent arXiv request coordination."""

from __future__ import annotations

import asyncio
from unittest.mock import Mock

import pytest

from app.services.arxiv_coordination import RedisArxivRateLimiter, retry_delay_seconds


class _RateLimitError(RuntimeError):
    """Represent the terminal rate-limit exception emitted by the MCP server."""

    status_code = 429
    retry_after_seconds = 60.0


class _AsyncLock:
    """Adapt a shared asyncio lock to the subset used by redis-py."""

    def __init__(self, lock: asyncio.Lock) -> None:
        self._lock = lock

    async def acquire(self, **_kwargs) -> bool:
        await self._lock.acquire()
        return True

    async def release(self) -> None:
        self._lock.release()


class _AsyncRedis:
    """Small in-memory async Redis substitute for limiter tests."""

    def __init__(self) -> None:
        self.values: dict[str, str] = {}
        self.shared_lock = asyncio.Lock()

    def lock(self, *_args, **_kwargs) -> _AsyncLock:
        return _AsyncLock(self.shared_lock)

    async def get(self, key: str) -> str | None:
        return self.values.get(key)

    async def set(self, key: str, value: str, **_kwargs) -> None:
        self.values[key] = value


def test_retry_delay_never_shortens_retry_after() -> None:
    """Do not let jitter violate the server-provided cooldown."""
    assert retry_delay_seconds(0, "60", jitter=0.5) >= 60.0
    assert retry_delay_seconds(5, "120", jitter=0.5) >= 120.0


@pytest.mark.asyncio
async def test_terminal_rate_limit_delays_the_next_workspace_request() -> None:
    """Share a terminal arXiv cooldown across otherwise independent limiters."""
    redis = _AsyncRedis()
    now = [1_000.0]
    sleeps: list[float] = []

    async def sleep(delay: float) -> None:
        sleeps.append(delay)
        now[0] += delay

    first = RedisArxivRateLimiter(
        async_client=redis,
        clock=lambda: now[0],
        async_sleep=sleep,
    )
    second = RedisArxivRateLimiter(
        async_client=redis,
        clock=lambda: now[0],
        async_sleep=sleep,
    )

    async def limited() -> None:
        raise _RateLimitError("rate limited")

    with pytest.raises(_RateLimitError):
        await first.run_async(limited)

    called = False

    async def successful() -> str:
        nonlocal called
        called = True
        return "ok"

    assert await second.run_async(successful) == "ok"
    assert called is True
    assert sleeps == [60.0]


def test_advisory_read_includes_shared_spacing_without_taking_lock():
    """Consult shared spacing and cooldown without reserving a request."""
    client = Mock()
    gate = RedisArxivRateLimiter(sync_client=client, clock=lambda: 100.0)
    for last, until, expected in [(None, None, 0), (b"99", None, 2), ("99", "115", 15)]:
        client.get.side_effect = [last, until]
        assert gate.seconds_until_next_slot() == expected
    client.lock.assert_not_called()
    client.set.assert_not_called()


def test_gate_timeout_does_not_start_an_operation_or_shorten_lock_ttl():
    """Honor the pinned acquisition timeout and preserve the existing lock owner."""
    class GateTimeout(Exception):
        """Represent the exception caught by the MCP download handler."""

    client = Mock()
    operation = Mock()
    gate = RedisArxivRateLimiter(sync_client=client, gate_timeout_error=GateTimeout)
    client.lock.return_value.acquire.return_value = False
    with pytest.raises(GateTimeout):
        gate.run_sync(operation, timeout=0.5)
    client.lock.assert_called_once_with(gate.lock_key, timeout=900, blocking_timeout=0.5)
    operation.assert_not_called()
    client.set.assert_not_called()
    client.lock.return_value.release.assert_not_called()


def test_bounded_acquisition_still_respects_spacing_under_lock():
    """Use the newer shared deadline even after a successful advisory check."""
    client = Mock()
    client.get.side_effect = [None, None, "99", "103"]
    sleep = Mock()
    gate = RedisArxivRateLimiter(sync_client=client, clock=lambda: 100, sync_sleep=sleep)
    assert gate.seconds_until_next_slot() == 0
    assert gate.run_sync(lambda: 17, timeout=0) == 17
    client.lock.return_value.acquire.assert_called_once_with(blocking=False)
    sleep.assert_called_once_with(3)
    client.lock.return_value.release.assert_called_once_with()
