"""Verify plain-text input without invoking native commands or mutating history."""

import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_input import NativeCommandNotAllowedError, ensure_plain_chat_text
from agent_bridge_server import create_app
from agent_bridge_store import BridgeStore


@pytest.mark.parametrize(
    "text", ["/compact", " /help", "\n\t/skills", "\ufeff /mcp:test", "/custom"]
)
def test_command_cannot_replace_a_history_branch(tmp_path, text):
    """Reject before accepting a turn, changing a revision, or removing the tail."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session(
        "chat",
        {
            "native_session_id": "native",
            "messages": [
                {"id": "user", "role": "user", "content": "Original"},
                {"id": "reply", "role": "assistant", "content": "Retain this answer"},
            ],
        },
    )
    store.configure("chat", {"model": "configured"})
    before = store.snapshot("chat")
    turn_id = str(uuid4())
    with pytest.raises(NativeCommandNotAllowedError) as caught:
        store.accept("chat", turn_id, text, "user", expected_history_revision=0)
    assert caught.value.public_detail()["code"] == "NATIVE_COMMAND_NOT_ALLOWED"
    assert caught.value.public_detail()["retryable"] is False
    assert store.turn(turn_id) is None
    assert store.snapshot("chat") == before


@pytest.mark.parametrize(
    "text", ["  请解释 /compact\n", "```text\n/compact\n```", "普通文字", "> /help"]
)
def test_plain_text_and_command_examples_are_not_rewritten(text):
    """Permit command mentions as prose or code without changing their bytes."""
    assert ensure_plain_chat_text(text) is None


@pytest.mark.asyncio
async def test_direct_private_command_does_not_even_create_a_session(tmp_path):
    """The private endpoint rejects bypass attempts before preparing native state."""
    app = create_app(tmp_path, "private-token")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://private"
    ) as client:
        response = await client.post(
            "/sessions/not-created/turns",
            headers={"x-llm4ad-runtime-token": "private-token"},
            json={"turn_id": str(uuid4()), "text": "\n/compact"},
        )
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "NATIVE_COMMAND_NOT_ALLOWED"
    with app.state.store.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM turns").fetchone()[0] == 0
