"""Verify thinking row lifecycle durability independently of whole-turn progress."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_store import BridgeStore


@pytest.mark.parametrize("parent", [None, "child-call"])
def test_thinking_delta_is_running_in_snapshot_and_replay(tmp_path, parent):
    """The first native thinking delta persists its active state and verified scope."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session("chat")
    store.accept("chat", "turn", "Prompt")
    event = store.append(
        "chat",
        "turn",
        {
            "type": "thinking_delta",
            "message_id": "api:thinking",
            "text": "Actual thought",
            "status": "running",
            "parent_tool_use_id": parent,
        },
    )
    row = store.snapshot("chat")["messages"][-1]
    assert row.get("status") == "running"
    assert row["parent_tool_use_id"] == parent
    assert event["status"] == "running"
    assert store.events("chat", 0)[-1]["status"] == "running"
    store.append(
        "chat",
        "turn",
        {
            "type": "message",
            "message": {
                "id": "api:thinking",
                "role": "assistant",
                "kind": "thinking",
                "content": "Actual thought",
                "status": "completed",
                "parent_tool_use_id": parent,
            },
        },
    )
    current = store.snapshot("chat")
    assert current["active_turn"]["turn_id"] == "turn"
    assert current["messages"][-1]["ordinal"] == row["ordinal"]
    assert current["messages"][-1]["status"] == "completed"


@pytest.mark.parametrize("cancel", [True, False])
def test_turn_terminal_settles_only_still_running_thinking(tmp_path, cancel):
    """A completed thought stays completed when a later thought is interrupted or fails."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session("chat")
    store.accept("chat", "turn", "Prompt")
    store.append(
        "chat",
        "turn",
        {
            "type": "message",
            "message": {
                "id": "first:thinking",
                "role": "assistant",
                "kind": "thinking",
                "content": "Complete",
                "status": "completed",
            },
        },
    )
    store.append(
        "chat",
        "turn",
        {
            "type": "thinking_delta",
            "message_id": "second:thinking",
            "text": "Incomplete",
            "status": "running",
        },
    )
    if cancel:
        store.cancel("chat", "turn")
    store.finish("chat", "turn", error=None if cancel else "Provider failed")
    rows = {row["id"]: row for row in store.snapshot("chat")["messages"]}
    assert rows["first:thinking"]["status"] == "completed"
    assert rows["second:thinking"]["status"] == ("interrupted" if cancel else "failed")
    assert rows["second:thinking"]["content"] == "Incomplete"
