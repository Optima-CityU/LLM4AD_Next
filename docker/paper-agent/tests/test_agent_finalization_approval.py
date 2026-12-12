"""Native PDF permissions remain verifiable outside the latest history page."""

import json
import sys
import uuid
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_server import create_app


@pytest.mark.asyncio
async def test_durable_approval_survives_paging_without_leaking_another_turn_or_profile(tmp_path):
    """Read the real approval table while retaining authentication and active scope."""
    token = "private-test-runtime-token"
    app = create_app(tmp_path, token)
    store = app.state.store
    store.ensure_session("conversation", {"messages": [], "native_session_id": None})
    store.configure("conversation", {"env": {"TOKEN": "private-profile-credential"}})
    turn_id = str(uuid.uuid4())
    store.accept("conversation", turn_id, "Finalize the saved manuscript")
    assert store.interaction(
        "conversation",
        turn_id,
        "pdf-approval",
        {
            "tool_name": "mcp__llm4ad_stage__confirm_final_document",
            "input": {
                "source_version_id": "source",
                "expected_source_hash": "hash",
                "build_id": "build",
            },
        },
    )
    for index in range(150):
        store.append(
            "conversation",
            turn_id,
            {
                "type": "message",
                "message": {
                    "id": f"later-{index}",
                    "role": "assistant",
                    "content": f"Visible tool result {index}",
                },
            },
        )
    assert not any(
        message.get("interaction") for message in store.snapshot("conversation")["messages"]
    )
    assert store.answer("conversation", "pdf-approval", {"approved": True})
    path = "/internal/finalization/sessions/conversation/approval-evidence"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://bridge"
    ) as client:
        assert (await client.get(path)).status_code == 401
        response = await client.get(path, headers={"x-llm4ad-runtime-token": token})
        assert response.status_code == 200
        evidence = response.json()
        assert evidence["active_turn"] == {"id": turn_id, "state": "running"}
        assert len(evidence["messages"]) == 1
        card = evidence["messages"][0]["interaction"]
        assert card["id"] == "pdf-approval" and card["answer"]["approved"] is True
        assert "private-profile-credential" not in json.dumps(evidence)
        assert (
            await client.get(
                path.replace("conversation", "other"), headers={"x-llm4ad-runtime-token": token}
            )
        ).json()["messages"] == []
        store.finish("conversation", turn_id)
        store.accept("conversation", str(uuid.uuid4()), "A different turn")
        next_turn = (await client.get(path, headers={"x-llm4ad-runtime-token": token})).json()
        assert next_turn["messages"] == [] and next_turn["active_turn"]["id"] != turn_id
