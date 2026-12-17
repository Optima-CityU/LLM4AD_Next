"""Verify private preparation evidence and its public projection boundary."""

import json
import sys
import uuid
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_server import _public_snapshot, create_app
from agent_bridge_store import BridgeStore


@pytest.mark.parametrize("completed", [True, False])
def test_preparation_receipt_requires_successful_owner_release(tmp_path, completed):
    """A committed profile alone is insufficient evidence that its owner finished setup."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session("conversation")
    store.reserve_configuration("owner")
    store.configure("conversation", {"configurationId": "selected-profile"}, reservation_id="owner")
    before = store.snapshot("conversation").get("runtime_configuration")
    assert before is not None, "Private snapshots must identify the configuration owner"
    assert before["reservation_id"] == "owner"
    assert before["completed_reservation_id"] is None
    store.release_configuration("owner", completed=completed)
    after = store.snapshot("conversation")["runtime_configuration"]
    assert after["reservation_id"] is None
    assert after["completed_reservation_id"] == ("owner" if completed else None)
    assert after["profile_id"] == ("selected-profile" if completed else None)
    assert after["session_profile_id"] == "selected-profile"


@pytest.mark.asyncio
async def test_private_configuration_evidence_is_absent_from_public_snapshot_and_sse(tmp_path):
    """Coordination identities and credentials never join browser history or replay."""
    app = create_app(tmp_path, "private-runtime-token")
    async with app.router.lifespan_context(app):
        store = app.state.store
        store.ensure_session("conversation")
        reservation = str(uuid.uuid4())
        store.reserve_configuration(reservation)
        store.configure(
            "conversation",
            {"configurationId": "private-fingerprint", "env": {"TOKEN": "private-secret"}},
            reservation_id=reservation,
        )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://bridge",
            headers={"x-llm4ad-runtime-token": "private-runtime-token"},
        ) as client:
            raw = (await client.get("/sessions/conversation")).json()
        assert raw.get("runtime_configuration", {}).get("reservation_id") == reservation
        public = json.dumps(_public_snapshot(raw))
        endpoint = next(
            route.endpoint
            for route in app.routes
            if getattr(route, "path", "") == "/sessions/{session_id}/events"
        )
        response = await endpoint("conversation", after=None)
        stream = response.body_iterator
        public += await anext(stream)
        await stream.aclose()
        for private in (
            "runtime_configuration",
            reservation,
            "private-fingerprint",
            "private-secret",
        ):
            assert private not in public
