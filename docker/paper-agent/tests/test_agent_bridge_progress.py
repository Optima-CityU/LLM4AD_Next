"""Turn-owned runtime progress is durable metadata, never generated content."""

import asyncio
import json
import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_server import create_app
from agent_bridge_store import BridgeStore


@pytest.fixture
def store(tmp_path):
    """Create an isolated accepted conversation without contacting the SDK."""
    journal = BridgeStore(tmp_path / "journal.sqlite3")
    journal.ensure_session("session")
    journal.accept("session", "turn", "Original author text")
    return journal


def status(phase="waiting_model", **facts):
    """Construct a normalized callback, leaving authoritative identity/time to the store."""
    return {
        "type": "runtime_status",
        "runtime_status": {"phase": phase, "source": "sdk", **facts},
    }


def test_status_is_snapshot_metadata_and_does_not_count_as_meaningful_work(store):
    """An idle viewer can restore the phase without manufacturing transcript rows."""
    before = store.snapshot("session")
    assert before["runtime_status"] is None
    event = store.append("session", "turn", status())
    after = store.snapshot("session")
    assert after["messages"] == before["messages"]
    assert after["runtime_status"] == event["runtime_status"]
    assert event["runtime_status"]["turn_id"] == "turn"
    assert event["runtime_status"]["updated_at"] == event["timestamp"]
    assert after["cursor"] == event["seq"]
    assert not store.turn("turn")["meaningful"]
    assert store.turn("turn")["state"] == "accepted"


def test_equal_progress_is_coalesced_and_keeps_its_original_timestamp(store):
    """Repeated tokens/status callbacks cannot turn into repeated journal updates."""
    first = store.append("session", "turn", status("thinking"))
    assert first is not None
    cursor = store.snapshot("session")["cursor"]
    assert store.append("session", "turn", status("thinking", updated_at="forged-new-time")) is None
    after = store.snapshot("session")
    assert after["cursor"] == cursor
    assert after["runtime_status"] == first["runtime_status"]
    assert store.append("session", "turn", status("responding"))["seq"] > cursor


def test_progress_projects_only_whitelisted_valid_facts(store):
    """Invalid optional metadata and raw provider data never enter public replay."""
    event = store.append(
        "session",
        "turn",
        status(
            "retrying",
            retry_attempt=2,
            max_retries=6,
            retry_delay_ms=1500,
            http_status=503,
            error="Authorization: Bearer private",
            env={"API_KEY": "private"},
            updated_at="forged-time",
        ),
    )
    detail = event["runtime_status"]
    assert detail == {
        "turn_id": "turn",
        "phase": "retrying",
        "source": "sdk",
        "updated_at": event["timestamp"],
        "retry_attempt": 2,
        "max_retries": 6,
        "retry_delay_ms": 1500,
        "http_status": 503,
    }
    assert "private" not in json.dumps(store.events("session", 0))
    invalid = store.append(
        "session",
        "turn",
        status(
            "retrying",
            retry_attempt=True,
            max_retries=-1,
            retry_delay_ms="1500",
            http_status=600,
        ),
    )["runtime_status"]
    assert set(invalid) == {"turn_id", "phase", "source", "updated_at"}


@pytest.mark.parametrize(
    "payload",
    [
        {"phase": "imaginary", "source": "sdk"},
        {"phase": "thinking", "source": "provider"},
        {"phase": "thinking", "source": "sdk", "turn_id": "foreign"},
        {"phase": {}, "source": "sdk"},
        {"phase": "thinking", "source": [], "turn_id": "turn"},
        {"phase": "thinking", "source": "sdk", "turn_id": []},
        None,
    ],
)
def test_invalid_or_foreign_status_cannot_replace_the_current_phase(store, payload):
    """Unknown phases and mismatched owners do not change status or the cursor."""
    store.append("session", "turn", status())
    before = store.snapshot("session")
    assert (
        store.append("session", "turn", {"type": "runtime_status", "runtime_status": payload})
        is None
    )
    assert store.snapshot("session") == before


def test_fractional_retry_jitter_and_retry_numbers_above_maximum_remain_factual(store):
    """The native retry counter and fractional delay are not rewritten as policy."""
    event = store.append(
        "session",
        "turn",
        status(
            "retrying",
            retry_attempt=7,
            max_retries=6,
            retry_delay_ms=1.5,
            http_status=429,
        ),
    )
    assert event["runtime_status"]["retry_attempt"] == 7
    assert event["runtime_status"]["max_retries"] == 6
    assert event["runtime_status"]["retry_delay_ms"] == 1.5
    for value in (True, float("inf"), float("nan"), -1, "1.5"):
        current = store.append("session", "turn", status("retrying", retry_delay_ms=value))
        if current:
            assert "retry_delay_ms" not in current["runtime_status"]


def test_status_only_cancellation_withdraws_prompt_and_rejects_late_callbacks(store):
    """Progress alone does not prevent an early stop from restoring the author's draft."""
    store.append("session", "turn", status("initializing", source="runtime"))
    assert store.cancel("session", "turn")
    assert store.snapshot("session")["runtime_status"] is None
    assert store.append("session", "turn", status("thinking")) is None
    result = store.finish("session", "turn")
    assert result["withdrawn"] and result["withdrawn_text"] == "Original author text"
    assert not store.snapshot("session")["messages"]
    store.accept("session", "new", "Newer draft sent")
    store.append("session", "new", status("waiting_model"))
    current = store.snapshot("session")
    assert store.append("session", "turn", status("responding")) is None
    assert store.snapshot("session") == current


@pytest.mark.parametrize("settlement", ["completed", "failed", "restart"])
def test_terminal_or_restarted_turn_clears_progress_without_losing_output(store, settlement):
    """Current status never survives settlement or a process recovery as active work."""
    store.append(
        "session",
        "turn",
        {"type": "text_delta", "message_id": "output", "text": "Retain output"},
    )
    store.append("session", "turn", status("responding"))
    if settlement == "restart":
        BridgeStore(store.path).recover()
    else:
        store.finish(
            "session",
            "turn",
            error="Runtime failed" if settlement == "failed" else None,
        )
    after = store.snapshot("session")
    assert after["runtime_status"] is None
    assert any(row.get("content") == "Retain output" for row in after["messages"])
    assert store.append("session", "turn", status("thinking")) is None
    with store.connect() as db:
        assert db.execute("SELECT runtime_status FROM turns WHERE id='turn'").fetchone()[0] is None


def test_progress_replay_crosses_turns_and_remains_session_scoped(store):
    """The same durable cursor restores current phase without replaying a prompt."""
    store.ensure_session("other")
    first = store.append("session", "turn", status("waiting_model"))
    store.finish("session", "turn")
    store.accept("session", "new", "Second request")
    second = store.append("session", "new", status("initializing", source="runtime"))
    replay = store.events("session", first["seq"])
    assert replay[-1] == second
    assert store.snapshot("session")["runtime_status"] == second["runtime_status"]
    assert store.snapshot("other")["runtime_status"] is None
    assert store.append("other", "new", status("thinking")) is None


@pytest.mark.asyncio
async def test_http_and_sse_snapshots_restore_progress_and_cancel_clears_it(tmp_path):
    """Two read paths share status/cursor and status-only cancellation remains withdrawable."""
    started, released = asyncio.Event(), asyncio.Event()

    class Executor:
        def __init__(self, profile, emit, interaction):
            self.emit = emit

        async def run(self, text, native_id):
            await self.emit(status("waiting_model", source="runtime"))
            started.set()
            await released.wait()
            return native_id

        async def interrupt(self):
            released.set()

        async def close(self):
            released.set()

    app = create_app(tmp_path, "private-test", Executor)
    turn_id = str(uuid4())
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://bridge",
            headers={"x-llm4ad-runtime-token": "private-test"},
        ) as client,
    ):
        await client.put(
            "/internal/runtime-profile",
            json={"sessionId": "session", "model": "configured"},
        )
        assert (
            await client.post(
                "/sessions/session/turns",
                json={"turn_id": turn_id, "text": "Author draft"},
            )
        ).status_code == 202
        await asyncio.wait_for(started.wait(), 1)
        snapshot = (await client.get("/sessions/session")).json()
        assert snapshot["runtime_status"]["turn_id"] == turn_id
        endpoint = next(
            route.endpoint
            for route in app.routes
            if getattr(route, "path", "") == "/sessions/{session_id}/events"
        )
        response = await endpoint("session", after=None)
        stream = response.body_iterator
        frame = await anext(stream)
        restored = json.loads(
            next(line[6:] for line in frame.splitlines() if line.startswith("data: "))
        )
        assert restored["runtime_status"] == snapshot["runtime_status"]
        assert restored["cursor"] == snapshot["cursor"]
        assert "workspace_active_turn" not in restored
        await stream.aclose()
        assert (await client.post("/sessions/session/cancel", json={"turn_id": turn_id})).json()[
            "cancelled"
        ]
        async with asyncio.timeout(1):
            while app.state.store.turn(turn_id)["state"] in {
                "accepted",
                "running",
                "cancelling",
            }:
                await asyncio.sleep(0)
        final = (await client.get("/sessions/session")).json()
        assert final["runtime_status"] is None and not final["messages"]
        assert app.state.store.turn(turn_id)["withdrawn"]
