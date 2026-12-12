"""Check native cooldown parsing, sharing, wait bounds and cancellable fallback."""

import asyncio
import math
import time
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from unittest.mock import AsyncMock

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

from app.core import redis as redis_core
from app.services import native_retry, research_llm_transport


@pytest.fixture
def cooldown(monkeypatch):
    """Use short real cooldowns without any external Redis or provider."""
    monkeypatch.setattr(native_retry.settings, "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS", 0.04)
    monkeypatch.setattr(native_retry.settings, "PAPER_MODEL_MAX_RETRY_WAIT_SECONDS", 0.5)
    monkeypatch.setattr(native_retry, "_local_deadlines", {})
    monkeypatch.setattr(research_llm_transport, "_CANCEL_POLL_INTERVAL_SECONDS", 0.001)
    backend = AsyncMock()
    backend.eval.return_value = 0
    monkeypatch.setattr(redis_core, "get_async_redis", AsyncMock(return_value=backend))
    return backend


async def not_cancelled():
    """Keep a synthetic author connected."""
    return False


@pytest.mark.parametrize("header", [None, "", "garbage", "NaN", "inf", "-10", "0", "0.001"])
def test_invalid_or_short_provider_cooldown_keeps_minimum(cooldown, header):
    """Invalid, negative and shorter delays cannot defeat native retry pacing."""
    assert native_retry._cooldown_seconds(header) == 0.04
    cooldown.eval.assert_not_called()


def test_valid_http_date_and_fractional_seconds_preserve_longer_delays(cooldown):
    """Accept real provider dates and fractional delays without downward rounding."""
    header = format_datetime(datetime.now(UTC) + timedelta(seconds=120), usegmt=True)
    assert native_retry._cooldown_seconds(header) >= 119
    assert native_retry._cooldown_seconds("0.125") == 0.125
    cooldown.eval.assert_not_called()


def test_delay_settings_reject_nonfinite_and_negative_values():
    """Configuration cannot install an unbounded or negative minimum wait."""
    from pydantic import TypeAdapter, ValidationError

    field = type(native_retry.settings).model_fields["PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS"]
    adapter = TypeAdapter(field.rebuild_annotation())
    for invalid in [float("nan"), float("inf"), -1]:
        with pytest.raises(ValidationError):
            adapter.validate_python(invalid)
    assert adapter.validate_python(0) == 0
    assert adapter.validate_python(5) == 5
    budget_field = type(native_retry.settings).model_fields["PAPER_MODEL_MAX_RETRY_WAIT_SECONDS"]
    budget = TypeAdapter(budget_field.rebuild_annotation())
    for invalid in [float("nan"), float("inf"), -1, 0]:
        with pytest.raises(ValidationError):
            budget.validate_python(invalid)


def test_shorter_504_does_not_shorten_existing_shared_deadline(cooldown):
    """An overlapping short failure cannot release an earlier long cooldown."""
    deadline = 0

    async def evaluate(_script, _count, _key, *arguments):
        nonlocal deadline
        if arguments:
            deadline = max(deadline, time.monotonic() + arguments[0] / 1000)
        return math.ceil(max(0, deadline - time.monotonic()) * 1000)

    cooldown.eval.side_effect = evaluate

    async def exercise():
        await native_retry.record_native_retry_cooldown("private-key", "0.12", not_cancelled)
        await native_retry.record_native_retry_cooldown("private-key", "0.04", not_cancelled)
        native_retry._local_deadlines.clear()
        started = time.monotonic()
        await native_retry.wait_native_retry_cooldown("private-key", not_cancelled)
        assert time.monotonic() - started >= 0.11

    asyncio.run(exercise())


@pytest.mark.parametrize("redis_failure", ["error", "stalled"])
def test_stop_interrupts_unavailable_redis_fallback(cooldown, monkeypatch, redis_failure):
    """Redis I/O and its fallback delay remain interruptible without forwarding."""
    monkeypatch.setattr(native_retry.settings, "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS", 0.4)

    async def exercise():
        stopped = False

        async def unavailable(*_args):
            if redis_failure == "error":
                raise RedisConnectionError("Synthetic Redis outage")
            await asyncio.Event().wait()

        async def cancelled():
            return stopped

        cooldown.eval.side_effect = unavailable
        pending = asyncio.create_task(native_retry.wait_native_retry_cooldown("private-key", cancelled))
        await asyncio.sleep(0.005)
        stopped = True
        with pytest.raises(research_llm_transport.ResearchRequestCancelled):
            await asyncio.wait_for(pending, 0.05)

    asyncio.run(exercise())


def test_new_worker_redis_outage_uses_bounded_minimum_fallback(cooldown):
    """Missing shared state adds a conservative cancellable delay and stays available."""
    cooldown.eval.side_effect = RedisConnectionError("Synthetic Redis outage")

    async def exercise():
        started = time.monotonic()
        await native_retry.wait_native_retry_cooldown("private-key", not_cancelled)
        assert 0.04 <= time.monotonic() - started < 0.2

    asyncio.run(exercise())


@pytest.mark.parametrize("operation", ["record", "wait"])
def test_stalled_redis_io_is_bounded_to_quarter_second(cooldown, operation):
    """A stuck Redis service cannot hold native forwarding or error delivery."""

    async def stalled(*_args):
        await asyncio.Event().wait()

    cooldown.eval.side_effect = stalled

    async def exercise():
        started = time.monotonic()
        if operation == "record":
            result = await native_retry.record_native_retry_cooldown("private-key", None, not_cancelled)
            assert result == "1"
        else:
            await native_retry.wait_native_retry_cooldown("private-key", not_cancelled)
        assert 0.24 <= time.monotonic() - started < 0.4

    asyncio.run(exercise())


def test_concurrent_cooldown_extension_cannot_exceed_total_wait_budget(cooldown):
    """Repeated failures cannot turn a request's cooldown into an unbounded wait."""
    cooldown.eval.return_value = 400

    async def exercise():
        started = time.monotonic()
        with pytest.raises(native_retry.NativeRetryWaitExceeded):
            await native_retry.wait_native_retry_cooldown("private-key", not_cancelled)
        assert time.monotonic() - started < 0.5

    asyncio.run(exercise())


def test_fallback_deadline_cache_is_bounded_and_expiring(cooldown, monkeypatch):
    """An outage cannot retain unlimited bindings or expired private state."""
    monkeypatch.setattr(native_retry, "_LOCAL_MAX_KEYS", 2)
    native_retry._local_deadlines["expired"] = time.monotonic() - 1
    for key in ["first", "second", "third"]:
        native_retry._remember_deadline(key, 0.04)
    assert len(native_retry._local_deadlines) == 2
    assert "expired" not in native_retry._local_deadlines
    cooldown.eval.assert_not_called()
