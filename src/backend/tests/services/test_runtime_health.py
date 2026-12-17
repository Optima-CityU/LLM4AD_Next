"""Restore accurate gateway failures across Redis decoding modes."""

import json
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from app.services import runtime_health


@pytest.mark.parametrize("binary", [False, True])
def test_snapshot_restores_reason_and_retry_progress(monkeypatch, binary):
    """Read production's decoded string keys as well as byte-key Redis clients."""
    state = {
        "failures": "2",
        "reason": "timeout",
        "status": "0",
        "message": "No response",
        "ts": "12.5",
        "attempt": "3",
        "max_attempts": "3",
        "retrying": "1",
        "retry_in": "2",
    }
    if binary:
        state = {key.encode(): value.encode() for key, value in state.items()}
    monkeypatch.setattr(runtime_health, "get_sync_redis", lambda: SimpleNamespace(hgetall=lambda _key: state))
    snapshot = runtime_health.runtime_snapshot("workspace")
    assert snapshot["reason"] == "timeout"
    assert snapshot["failures"] == 2
    assert snapshot["retrying"] and snapshot["attempt"] == 3
    assert snapshot["retry_in"] == 2


@pytest.mark.parametrize("exception", [httpx.ReadTimeout(""), httpx.ConnectTimeout(""), TimeoutError()])
def test_empty_timeout_messages_are_classified_by_type(exception):
    """Empty exception messages must still display the timeout reason."""
    assert runtime_health.classify_upstream_error(exception, None) == "timeout"


def test_stop_clears_own_failure_and_old_requests_stay_cancelled_after_resume(monkeypatch):
    """Persist cancellation across workers without blocking the next user turn."""
    values = {}
    events = []
    activity = []
    clock = [10.0]

    class Redis:
        """Implement only the hash operations used by conversation control."""

        def hgetall(self, key):
            return values.get(key, {})

        def hset(self, key, *, mapping):
            values.setdefault(key, {}).update(mapping)

        def expire(self, *_args):
            return True

        def delete(self, *keys):
            for key in keys:
                values.pop(key, None)

    monkeypatch.setattr(runtime_health, "get_sync_redis", Redis)
    monkeypatch.setattr(runtime_health.time, "time", lambda: clock[0])
    monkeypatch.setattr(runtime_health, "_publish", lambda _workspace, event: events.append(event))
    monkeypatch.setattr(
        runtime_health, "touch_paper_workspace_active", lambda workspace, ts: activity.append((workspace, ts))
    )
    state_key = runtime_health._state_key("workspace")
    values[state_key] = {"session_id": "session", "failures": 9}
    runtime_health.record_runtime_chat_control("workspace", json.dumps({"type": "chat.abort", "sessionId": "session"}))
    assert state_key not in values
    control = values[runtime_health._control_key("workspace", "session")]
    assert runtime_health._request_cancelled(control, 9.0)
    assert runtime_health._request_cancelled(control, 11.0)
    assert events[-1]["type"] == "proxy_cancelled"

    clock[0] = 12.0
    runtime_health.record_runtime_chat_control("workspace", json.dumps({"type": "chat.send", "sessionId": "session"}))
    assert runtime_health._request_cancelled(control, 9.0)
    assert not runtime_health._request_cancelled(control, 13.0)
    assert events[-1]["type"] == "proxy_started"
    assert activity[-1] == ("workspace", 12.0)

    values[state_key] = {"session_id": "other-stage", "failures": 1}
    clock[0] = 14.0
    runtime_health.record_runtime_chat_control("workspace", json.dumps({"type": "chat.abort", "sessionId": "session"}))
    assert values[state_key]["session_id"] == "other-stage"


def test_stale_or_replayed_turn_control_does_not_cancel_or_clear_a_newer_turn(monkeypatch):
    """Use the atomic turn guard before publishing state or touching workspace activity."""
    client = SimpleNamespace(eval=Mock(return_value=0), hgetall=Mock(), delete=Mock())
    activity, publish = Mock(), Mock()
    monkeypatch.setattr(runtime_health, "get_sync_redis", lambda: client)
    monkeypatch.setattr(runtime_health, "touch_paper_workspace_active", activity)
    monkeypatch.setattr(runtime_health, "_publish", publish)
    for command in ("chat.abort", "chat.send"):
        runtime_health.record_runtime_chat_control(
            "workspace", json.dumps({"type": command, "sessionId": "session", "turnId": "old-turn"})
        )
    assert client.eval.call_count == 2
    assert client.eval.call_args.args[2] == runtime_health._control_key("workspace", "session")
    activity.assert_not_called()
    publish.assert_not_called()
    client.delete.assert_not_called()


def test_matching_turn_control_publishes_after_atomic_acceptance(monkeypatch):
    """A real stop still clears its own failure while carrying the exact native turn identity."""
    client = SimpleNamespace(eval=Mock(return_value=1), hgetall=lambda _key: {}, delete=Mock())
    activity, publish = Mock(), Mock()
    monkeypatch.setattr(runtime_health, "get_sync_redis", lambda: client)
    monkeypatch.setattr(runtime_health, "touch_paper_workspace_active", activity)
    monkeypatch.setattr(runtime_health, "_publish", publish)
    runtime_health.record_runtime_chat_control(
        "workspace", json.dumps({"type": "chat.abort", "sessionId": "session", "turnId": "current-turn"})
    )
    assert client.eval.call_args.args[3] == "abort"
    assert client.eval.call_args.args[5] == "current-turn"
    activity.assert_called_once()
    assert publish.call_args.args[1]["type"] == "proxy_cancelled"


def test_late_cancelled_failure_cannot_increment_or_notify(monkeypatch):
    """Discard a timed-out request that finishes after a stop was recorded."""
    client = SimpleNamespace(hgetall=lambda _key: {"started_at": "1", "cancelled_at": "3"}, incr=Mock())
    network, publish = Mock(side_effect=AssertionError("Health events must not inject chat messages")), Mock()
    monkeypatch.setattr(runtime_health, "get_sync_redis", lambda: client)
    monkeypatch.setattr(runtime_health.httpx, "Client", network)
    monkeypatch.setattr(runtime_health.httpx, "AsyncClient", network)
    monkeypatch.setattr(runtime_health, "_publish", publish)
    assert (
        runtime_health.record_runtime_failure(
            "workspace",
            "session",
            reason="timeout",
            status_code=None,
            message="Late timeout",
            request_started_at=2,
        )
        == 0
    )
    client.incr.assert_not_called()
    network.assert_not_called()
    publish.assert_not_called()


@pytest.mark.parametrize("notify", [True, False])
def test_failure_and_recovery_publish_redis_status_without_internal_chat_notices(monkeypatch, notify):
    """Health tracking retains retry details without creating a CloudCLI conversation turn."""
    state = {}
    events = []

    class Redis:
        """Capture the real health publisher's Redis operations."""

        def incr(self, key):
            state[key] = int(state.get(key, 0)) + 1
            return state[key]

        def hset(self, key, *, mapping):
            state[key] = {field: str(value) for field, value in mapping.items()}

        def hgetall(self, key):
            return state.get(key, {})

        def get(self, key):
            return state.get(key)

        def delete(self, *keys):
            for key in keys:
                state.pop(key, None)

        def expire(self, *_args):
            return True

        def ttl(self, _key):
            return -1

        def xadd(self, key, fields, **kwargs):
            events.append((key, json.loads(fields["data"]), kwargs))

    network = Mock(side_effect=AssertionError("Health status must use Redis SSE only"))
    monkeypatch.setattr(runtime_health, "get_sync_redis", Redis)
    monkeypatch.setattr(runtime_health.httpx, "Client", network)
    monkeypatch.setattr(runtime_health.httpx, "AsyncClient", network)
    monkeypatch.setattr(runtime_health.time, "time", lambda: 42.0)

    count = runtime_health.record_runtime_failure(
        "workspace",
        "session",
        reason="timeout",
        status_code=None,
        message="Model still unavailable",
        notify=notify,
        attempt=2,
        max_attempts=3,
        retrying=True,
        retry_in=5,
    )

    assert count == 1
    assert runtime_health.runtime_snapshot("workspace") == {
        "state": "failing",
        "failures": 1,
        "reason": "timeout",
        "status": 0,
        "message": "Model still unavailable",
        "ts": 42.0,
        "attempt": 2,
        "max_attempts": 3,
        "retrying": True,
        "retry_in": 5.0,
    }
    assert events == [
        (
            runtime_health.runtime_event_key("workspace"),
            {
                "type": "proxy_error",
                "reason": "timeout",
                "status": None,
                "message": "Model still unavailable",
                "count": 1,
                "ts": 42.0,
                "attempt": 2,
                "max_attempts": 3,
                "retrying": True,
                "retry_in": 5,
            },
            {"maxlen": runtime_health._STREAM_MAXLEN, "approximate": True},
        )
    ]

    runtime_health.record_runtime_recovery("workspace", "session")
    assert runtime_health.runtime_snapshot("workspace") == {"state": "ok", "failures": 0}
    assert events[-1][1] == {"type": "proxy_recovered", "ts": 42.0}
    runtime_health.record_runtime_recovery("workspace", "session")
    assert len(events) == 2
    network.assert_not_called()
