"""Tool-free SDK layout requests share runtime exclusion without research writes."""

import asyncio
import json
import sys
import types
import uuid
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_store import BridgeStore, BusyConversationError, ConfigurationInProgressError
from agent_layout import register_layout_routes
from fastapi import FastAPI, Header, HTTPException


@pytest.fixture
def layout_store(tmp_path):
    """Create a committed native binding without running an SDK process."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session("workflow", {"messages": [], "native_session_id": "keep-native"})
    store.configure(
        "workflow",
        {"configurationId": "selected", "model": "test-model", "env": {"TOKEN": "private"}},
    )
    return store


def test_layout_lease_preserves_profile_and_excludes_research(layout_store):
    """A layout task cannot change history or allow competing accept/configure."""
    before = layout_store.snapshot("workflow")
    profile = layout_store.reserve_layout("layout", "selected")
    assert profile["model"] == "test-model"
    with pytest.raises(ConfigurationInProgressError):
        layout_store.accept("workflow", "turn", "Research")
    with pytest.raises(ConfigurationInProgressError):
        layout_store.reserve_configuration("writer")
    layout_store.release_configuration("layout", completed=True)
    assert layout_store.snapshot("workflow")["messages"] == before["messages"]
    assert layout_store.snapshot("workflow")["cursor"] == before["cursor"]
    assert layout_store.session("workflow")["native_id"] == "keep-native"
    assert layout_store.snapshot("workflow")["runtime_configuration"]["profile_id"] == "selected"


def test_layout_never_uses_revoked_or_active_profile(layout_store):
    """Check expected binding atomically before any model operation."""
    with pytest.raises(ValueError):
        layout_store.reserve_layout("layout", "changed")
    layout_store.accept("workflow", "active", "Question", expected_profile_id="selected")
    with pytest.raises(BusyConversationError):
        layout_store.reserve_layout("layout", "selected")


@pytest.mark.asyncio
async def test_private_layout_is_tool_free_and_authenticated(layout_store, tmp_path, monkeypatch):
    """Only structural context reaches the client, with no inherited permissions."""
    captured = {}

    class Options:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    class Client:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            pass

        async def query(self, value):
            captured["query"] = json.loads(value)

        async def receive_response(self):
            yield Assistant()
            yield Result()

    class Text:
        text = '{"rationale":"preserve source"}'

    class Assistant:
        error = None
        content = [Text()]

    class Result:
        is_error = False
        structured_output = None

    sdk = types.SimpleNamespace(
        ClaudeAgentOptions=Options,
        AssistantMessage=Assistant,
        TextBlock=Text,
        ResultMessage=Result,
        ClaudeSDKClient=Client,
    )
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", sdk)
    app = FastAPI()

    def authorize(x_llm4ad_runtime_token: str | None = Header(default=None)):
        if x_llm4ad_runtime_token != "private-runtime":
            raise HTTPException(status_code=401)

    register_layout_routes(app, layout_store, tmp_path, authorize, Client)
    body = {
        "expected_profile_id": "selected",
        "context": {"tables": [{"rows": 100}]},
        "plan_schema": {"type": "object"},
    }
    path = f"/internal/layout/{uuid.uuid4()}/plan"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://fixture"
    ) as client:
        assert (await client.post(path, json=body)).status_code == 401
        result = await client.post(
            path, json=body, headers={"x-llm4ad-runtime-token": "private-runtime"}
        )
    assert result.status_code == 200
    assert result.json()["text"] == Text.text
    assert captured["tools"] == captured["allowed_tools"] == captured["setting_sources"] == []
    assert captured["mcp_servers"] == {}
    assert captured["max_turns"] == 1
    assert captured["thinking"] == {"type": "disabled"}
    assert captured["env"]["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] == "4096"
    assert "resume" not in captured and "agents" not in captured and "hooks" not in captured
    assert not list((tmp_path / ".agent-bridge" / "layout").iterdir())
    assert layout_store.snapshot("workflow")["messages"] == []


@pytest.mark.asyncio
async def test_private_cancel_stops_only_layout_and_releases_lease(
    layout_store, tmp_path, monkeypatch
):
    """Cancellation closes the client and leaves the configured research model intact."""
    started, closed = asyncio.Event(), asyncio.Event()

    class Client:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            closed.set()

        async def query(self, _value):
            started.set()
            await asyncio.Event().wait()

    monkeypatch.setitem(
        sys.modules,
        "claude_agent_sdk",
        types.SimpleNamespace(ClaudeAgentOptions=lambda **kwargs: kwargs),
    )
    app = FastAPI()
    register_layout_routes(app, layout_store, tmp_path, lambda: None, Client)
    identity = uuid.uuid4()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://fixture"
    ) as client:
        request = asyncio.create_task(
            client.post(
                f"/internal/layout/{identity}/plan",
                json={
                    "expected_profile_id": "selected",
                    "context": {},
                    "plan_schema": {},
                },
            )
        )
        await asyncio.wait_for(started.wait(), 2)
        assert (await client.delete(f"/internal/layout/{identity}")).json()["cancelled"] is True
        assert (await request).status_code == 409
    assert closed.is_set()
    assert layout_store.snapshot("workflow")["runtime_configuration"]["reservation_id"] is None
    assert layout_store.snapshot("workflow")["runtime_configuration"]["profile_id"] == "selected"


@pytest.mark.asyncio
async def test_private_timeout_is_actionable_without_disclosing_credentials(
    layout_store, tmp_path, monkeypatch
):
    """A provider stall closes this task and preserves the verified research binding."""

    class Client:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            pass

        async def query(self, _value):
            raise TimeoutError

    monkeypatch.setitem(
        sys.modules,
        "claude_agent_sdk",
        types.SimpleNamespace(ClaudeAgentOptions=lambda **kwargs: kwargs),
    )
    app = FastAPI()
    register_layout_routes(app, layout_store, tmp_path, lambda: None, Client)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://fixture"
    ) as client:
        response = await client.post(
            f"/internal/layout/{uuid.uuid4()}/plan",
            json={
                "expected_profile_id": "selected",
                "context": {},
                "plan_schema": {},
            },
        )
    assert response.status_code == 504 and response.json()["detail"]["code"] == "MODEL_TIMEOUT"
    assert "private" not in response.text
    assert layout_store.snapshot("workflow")["messages"] == []
    assert layout_store.snapshot("workflow")["runtime_configuration"]["reservation_id"] is None
