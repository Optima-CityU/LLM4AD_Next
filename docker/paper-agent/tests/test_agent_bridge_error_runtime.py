"""Run confirmed SDK errors through the actual private HTTP journal lifecycle."""

import asyncio
import json
import sys
from pathlib import Path
from uuid import uuid4

import claude_agent_sdk as sdk
import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_sdk import ClaudeExecutor
from agent_bridge_server import create_app


def assistant(text, *, identity="failure", error=None, parent=None):
    """Construct real SDK dataclasses without starting its CLI."""
    message = sdk.AssistantMessage(
        content=[sdk.TextBlock(text=text)], model="model", parent_tool_use_id=parent
    )
    message.error, message.message_id, message.uuid = error, identity, f"native-{identity}"
    return message


def result(*, failed=False, status=None):
    """Return the pinned SDK's full result shape with an explicit HTTP status."""
    message = sdk.ResultMessage(
        subtype="success",
        duration_ms=1,
        duration_api_ms=1,
        is_error=failed,
        num_turns=1,
        session_id="native-session",
    )
    message.api_error_status = status
    return message


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["failure", "recovery", "cancel", "unconfirmed499", "child"])
async def test_sdk_error_settles_one_public_failure_and_preserves_real_work(
    tmp_path, monkeypatch, outcome
):
    """Provider errors, child failures, recovery and confirmed stops keep separate ownership."""
    secret = "accepted-profile-secret"
    diagnostic = (
        "API Error: socket ECONNRESET; Authorization: Bearer header-secret; token=json-secret; "
        f"https://user:password-secret@example.test/?api_key=query-secret; {secret}"
    )
    final = result(
        failed=outcome in {"failure", "cancel", "unconfirmed499"},
        status=(
            499
            if outcome == "unconfirmed499"
            else 502 if outcome in {"failure", "cancel"} else None
        ),
    )
    failure = assistant(
        diagnostic, error="unknown", parent="child-tool" if outcome == "child" else None
    )
    tool = sdk.AssistantMessage(
        content=[sdk.ToolUseBlock(id="tool", name="Read", input={"file_path": "draft.md"})],
        model="model",
    )
    tool_result = sdk.UserMessage(
        content=[
            sdk.ToolResultBlock(
                tool_use_id="tool", content="Tool-local failure; API Error: example", is_error=True
            )
        ]
    )
    items = [assistant("Genuine partial analysis", identity="good"), tool, tool_result]
    if outcome != "unconfirmed499":
        items.append(failure)
    if outcome in {"recovery", "child"}:
        items.append(assistant("Recovered parent answer", identity="answer"))
    items.append(final)
    before_error, release_error = asyncio.Event(), asyncio.Event()
    clients = []

    class Client:
        def __init__(self, options):
            self.options = options
            self.closed = False
            clients.append(self)

        async def connect(self):
            self.owner = asyncio.current_task()

        async def query(self, prompt):
            return None

        async def receive_response(self):
            for item in items:
                if item is failure and outcome == "cancel":
                    before_error.set()
                    await release_error.wait()
                yield item

        async def interrupt(self):
            release_error.set()

        async def stop_task(self, task_id):
            return None

        async def disconnect(self):
            assert asyncio.current_task() is self.owner
            self.closed = True

    monkeypatch.setattr(sdk, "ClaudeSDKClient", Client)
    # Older root SDK versions lack options added by the deployed 0.1.80 pin.
    if (
        not hasattr(sdk.ClaudeAgentOptions, "__dataclass_fields__")
        or "skills" not in sdk.ClaudeAgentOptions.__dataclass_fields__
    ):
        from types import SimpleNamespace

        monkeypatch.setattr(sdk, "ClaudeAgentOptions", SimpleNamespace)
    root = tmp_path / "source"
    root.mkdir()
    source = root / "draft.md"
    source.write_text("Retain author's scientific output", encoding="utf-8")
    app = create_app(tmp_path, "runtime-private", ClaudeExecutor)
    turn_id = str(uuid4())
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://bridge",
            headers={"x-llm4ad-runtime-token": "runtime-private"},
        ) as client,
    ):
        configured = await client.put(
            "/internal/runtime-profile",
            json={
                "sessionId": "session",
                "workspaceRoot": str(root),
                "env": {
                    "AUTH_TOKEN": secret,
                    "CLAUDE_CONFIG_DIR": str(tmp_path / ".cloudcli/.claude"),
                },
            },
        )
        assert configured.status_code == 200
        response = await client.post(
            "/sessions/session/turns",
            json={"turn_id": turn_id, "text": "Author's unchanged prompt"},
        )
        assert response.status_code == 202
        if outcome == "cancel":
            await asyncio.wait_for(before_error.wait(), 1)
            assert (
                await client.post("/sessions/session/cancel", json={"turn_id": turn_id})
            ).json()["cancelled"]
        async with asyncio.timeout(2):
            while app.state.store.turn(turn_id)["state"] in {
                "accepted",
                "running",
                "cancelling",
            }:
                await asyncio.sleep(0)
        snapshot = (await client.get("/sessions/session")).json()
        events = app.state.store.events("session", 0)
        terminal = [event for event in events if event["type"] == "turn_finished"]
        assert len(terminal) == 1
        terminal = terminal[0]
        rows = snapshot["messages"]
        assert any(row.get("content") == "Genuine partial analysis" for row in rows)
        assert next(row for row in rows if row["id"] == "tool")["status"] == "failed"
        assert (
            next(row for row in rows if row["id"] == "tool")["content"]
            == "Tool-local failure; API Error: example"
        )
        canonical = [row for row in rows if row["id"] == f"{turn_id}:error"]
        if outcome in {"failure", "unconfirmed499"}:
            assert len(canonical) == 1 and terminal["state"] == "failed"
            assert canonical[0]["error_detail"] == terminal["error_detail"]
            assert canonical[0]["error_detail"]["occurred_at"] == canonical[0]["created_at"]
            assert canonical[0]["error_detail"]["http_status"] == (
                499 if outcome == "unconfirmed499" else 502
            )
        else:
            assert not canonical and "error_detail" not in terminal
            assert terminal["state"] == ("cancelled" if outcome == "cancel" else "completed")
        if outcome == "child":
            child = next(
                row
                for row in rows
                if row.get("parent_tool_use_id") == "child-tool" and row.get("kind") == "error"
            )
            assert child["error_detail"]["source"] == "provider"
        assert not any(
            value in json.dumps(events) + json.dumps(snapshot)
            for value in (
                secret,
                "header-secret",
                "json-secret",
                "password-secret",
                "query-secret",
            )
        )
        assert all(instance.closed for instance in clients)
        assert source.read_text(encoding="utf-8") == "Retain author's scientific output"
