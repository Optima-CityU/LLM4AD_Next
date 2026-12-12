"""Restore entry state from actual native history instead of browser-local flags."""

import json
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.api.llm4ad import paper_runtime


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "messages,has_more,active_turn,expected,processing",
    [
        ([], False, None, False, False),
        ([], False, {"turn_id": "pending", "state": "accepted"}, False, True),
        ([{"id": "prompt", "role": "user", "content": "Continue"}], False, None, True, False),
        (
            [{"id": "reply", "role": "assistant", "content": "Saved"}],
            False,
            {"turn_id": "pending", "state": "running"},
            True,
            True,
        ),
        ([], True, None, True, False),
    ],
)
async def test_conversation_presence_uses_native_snapshot(
    monkeypatch,
    messages,
    has_more,
    active_turn,
    expected,
    processing,
):
    """Use stored messages and active turns, including a paginated empty tail."""
    workspace = SimpleNamespace(id=uuid.uuid4())
    session_id = f"{workspace.id.hex}-workflow"
    calls = []

    class Client:
        """Return the normalized native history envelope."""

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def get(self, url, **kwargs):
            calls.append((url, kwargs))
            return httpx.Response(
                200,
                json={
                    "session_id": session_id,
                    "messages": messages,
                    "active_turn": active_turn,
                    "has_more": has_more,
                    "cursor": 12,
                },
                request=httpx.Request("GET", url),
            )

    options = []

    def client(**kwargs):
        options.append(kwargs)
        return Client()

    monkeypatch.setattr(paper_runtime.httpx, "AsyncClient", client)
    db = SimpleNamespace(get=lambda *_args: SimpleNamespace(session_id=session_id))
    result = await paper_runtime._runtime_conversation(workspace, db)
    assert result == {"sessionId": session_id, "hasMessages": expected, "isProcessing": processing}
    assert len(calls) == 1
    assert calls[0][0] == paper_runtime._runtime_upstream_url(workspace.id, f"sessions/{session_id}")
    assert calls[0][1] == {
        "headers": {"x-llm4ad-runtime-token": paper_runtime.paper_workspace_runtime_token(workspace.id)},
    }
    assert options == [{"timeout": 2, "trust_env": False}]


@pytest.mark.asyncio
async def test_unallocated_conversation_is_known_empty_without_starting_a_runtime(monkeypatch):
    """Reading an empty project's state must not allocate a chat or send a model request."""
    workspace = SimpleNamespace(id=uuid.uuid4())
    client = AsyncMock(side_effect=AssertionError("No runtime lookup needed"))
    monkeypatch.setattr(paper_runtime.httpx, "AsyncClient", client)
    result = await paper_runtime._runtime_conversation(workspace, SimpleNamespace(get=lambda *_args: None))
    assert result == {"sessionId": f"{workspace.id.hex}-workflow", "hasMessages": False, "isProcessing": False}
    client.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "history",
    [None, [], {}, {"data": {"total": 0}}, {"messages": None}, {"messages": ""}, {"messages": {}}],
)
async def test_unknown_or_invalid_history_is_not_reported_as_empty(monkeypatch, history):
    """A transient history error cannot send another viewer back to onboarding."""
    workspace = SimpleNamespace(id=uuid.uuid4())

    class Client:
        """Return malformed stored-history metadata."""

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def get(self, url, **_kwargs):
            return httpx.Response(200, content=json.dumps(history), request=httpx.Request("GET", url))

    monkeypatch.setattr(paper_runtime.httpx, "AsyncClient", lambda **_kwargs: Client())
    assert (
        await paper_runtime._runtime_conversation(
            workspace, SimpleNamespace(get=lambda *_args: SimpleNamespace(session_id="chat"))
        )
        is None
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["timeout", "not_found", "unavailable", "invalid_json"])
async def test_unavailable_runtime_preserves_unknown_conversation_state(monkeypatch, failure):
    """A waking or unavailable runtime is not evidence that its stored chat is empty."""
    workspace = SimpleNamespace(id=uuid.uuid4())

    class Client:
        """Represent a runtime that has not become ready."""

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def get(self, url, **_kwargs):
            if failure == "timeout":
                raise httpx.ReadTimeout("Runtime unavailable")
            if failure == "invalid_json":
                return httpx.Response(200, content=b"not JSON", request=httpx.Request("GET", url))
            return httpx.Response(404 if failure == "not_found" else 503, request=httpx.Request("GET", url))

    monkeypatch.setattr(paper_runtime.httpx, "AsyncClient", lambda **_kwargs: Client())
    assert (
        await paper_runtime._runtime_conversation(
            workspace, SimpleNamespace(get=lambda *_args: SimpleNamespace(session_id="chat"))
        )
        is None
    )


def test_shared_runtime_activity_overrides_a_passive_views_idle_snapshot():
    """Opening another page cannot mark an active request idle or keep a stopped request busy."""
    idle = {"sessionId": "chat", "status": "idle", "currentTool": None}
    active = paper_runtime._observed_runtime_progress(idle, {"sessionId": "chat", "isProcessing": True})
    assert active["status"] == "running"
    stopped = paper_runtime._observed_runtime_progress(active, {"sessionId": "chat", "isProcessing": False})
    assert stopped["status"] == "idle"
    assert idle["status"] == "idle"
    assert paper_runtime._observed_runtime_progress(active, None) is active
    assert paper_runtime._observed_runtime_progress(active, {"sessionId": "other", "isProcessing": False}) is active
