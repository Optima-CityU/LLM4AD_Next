"""Verify HTTP acceptance, idle SSE replay and cancellation with a fake SDK."""

import asyncio
import json
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_server import create_app


class ServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.question = False
        self.partial = False
        self.native_history = False
        self.resumed_sessions = []
        owner = self

        class Executor:
            def __init__(self, profile, emit, interaction):
                self.emit = emit
                self.interaction = interaction

            async def run(self, prompt, native_session_id):
                owner.resumed_sessions.append(native_session_id)
                if owner.native_history:
                    native_id = native_session_id or str(uuid.uuid4())
                    path = Path(owner.directory.name) / ".cloudcli/.claude/projects/-workspace" / f"{native_id}.jsonl"
                    path.parent.mkdir(parents=True, exist_ok=True)
                    if native_session_id and path.exists() and not path.read_bytes():
                        raise RuntimeError("No conversation found with session ID")
                    path.write_text(json.dumps({"type": "user", "uuid": str(uuid.uuid4()), "parentUuid": None, "sessionId": native_id, "message": {"role": "user", "content": prompt}}) + "\n")
                    await self.emit({"type": "native_session", "session_id": native_id})
                owner.started.set()
                if owner.partial:
                    await self.emit({"type": "text_delta", "message_id": "assistant", "text": "Partial output"})
                if owner.question:
                    await self.interaction("AskUserQuestion", {"questions": [{"question": "Proceed?"}]}, "tool-q")
                await owner.release.wait()
                return native_session_id

            async def interrupt(self):
                owner.release.set()

            async def close(self):
                return None

        self.app = create_app(Path(self.directory.name), "private-test", Executor)
        self.lifespan = self.app.router.lifespan_context(self.app)
        await self.lifespan.__aenter__()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://bridge", headers={"x-llm4ad-runtime-token": "private-test"})
        self.session_id = "owned-workflow"
        self.base = f"/sessions/{self.session_id}"
        self.turn_id = str(uuid.uuid4())
        response = await self.client.put("/internal/runtime-profile", json={"sessionId": self.session_id, "env": {"API_TOKEN": "secret"}})
        self.assertEqual(response.status_code, 200)

    async def asyncTearDown(self):
        self.release.set()
        await self.client.aclose()
        await self.lifespan.__aexit__(None, None, None)
        self.directory.cleanup()

    async def send(self):
        return await self.client.post(self.base + "/turns", json={"turn_id": self.turn_id, "text": "hello"})

    async def settled(self):
        async with asyncio.timeout(3):
            while True:
                snapshot = (await self.client.get(self.base)).json()
                if not snapshot["active_turn"]:
                    return snapshot
                await asyncio.sleep(0)

    async def test_commands_require_private_auth(self):
        response = await self.client.get(self.base, headers={"x-llm4ad-runtime-token": "wrong"})
        self.assertEqual(response.status_code, 401)

    async def test_accepted_user_visible_to_another_viewer_before_sdk_output(self):
        response = await self.send()
        self.assertEqual(response.status_code, 202)
        await self.started.wait()
        snapshot = (await self.client.get(self.base)).json()
        self.assertEqual(snapshot["messages"][0]["content"], "hello")
        self.assertIsNotNone(snapshot["active_turn"])
        self.assertNotIn("secret", str(snapshot))
        duplicate = await self.send()
        self.assertFalse(duplicate.json()["created"])

    async def test_cancel_before_executor_starts_does_not_leave_cancelling_forever(self):
        # The same-tick request races an accepted task before its first await.
        await self.send()
        response = await self.client.post(self.base + "/cancel", json={"turn_id": self.turn_id})
        self.assertEqual(response.status_code, 200)
        snapshot = await self.settled()
        self.assertFalse(snapshot["messages"])
        events = self.app.state.store.events(self.session_id, 0)
        self.assertEqual(events[-1]["state"], "cancelled")
        self.assertTrue(events[-1]["withdrawn"])

    async def test_cancel_partial_preserves_work(self):
        self.partial = True
        await self.send()
        await self.started.wait()
        await self.client.post(self.base + "/cancel", json={"turn_id": self.turn_id})
        snapshot = await self.settled()
        self.assertEqual(snapshot["messages"][-1]["content"], "Partial output")

    async def test_send_after_withdrawing_first_native_turn_starts_fresh(self):
        self.native_history = True
        await self.send()
        await self.started.wait()
        await self.client.post(self.base + "/cancel", json={"turn_id": self.turn_id})
        self.assertFalse((await self.settled())["messages"])
        self.release.clear()
        self.started.clear()
        self.turn_id = str(uuid.uuid4())
        await self.send()
        async with asyncio.timeout(1):
            while not self.started.is_set() and (await self.client.get(self.base)).json()["active_turn"]:
                await asyncio.sleep(0)
        self.assertEqual(self.resumed_sessions, [None, None])
        self.release.set()
        snapshot = await self.settled()
        self.assertNotEqual(snapshot["messages"][-1].get("kind"), "error")

    async def test_substantive_native_history_still_resumes_original_session(self):
        self.native_history = True
        await self.send()
        await self.started.wait()
        self.release.set()
        await self.settled()
        native_id = self.app.state.store.session(self.session_id)["native_id"]
        self.release.clear()
        self.started.clear()
        self.turn_id = str(uuid.uuid4())
        await self.send()
        await asyncio.wait_for(self.started.wait(), 1)
        self.assertEqual(self.resumed_sessions, [None, native_id])
        self.release.set()
        await self.settled()

    async def test_idle_subscription_receives_next_turn_and_survives_its_completion(self):
        endpoint = next(route.endpoint for route in self.app.routes if getattr(route, "path", "") == "/sessions/{session_id}/events")
        response = await endpoint(self.session_id, after=None)
        stream = response.body_iterator
        first = await anext(stream)
        self.assertIn("event: snapshot", first)
        await self.send()
        accepted = await asyncio.wait_for(anext(stream), 1)
        self.assertIn('"type": "message"', accepted)
        self.assertIn(self.turn_id, accepted)
        await anext(stream)
        self.release.set()
        await self.settled()
        finished = await asyncio.wait_for(anext(stream), 1)
        self.assertIn("turn_finished", finished)
        self.started.clear()
        self.release.clear()
        self.turn_id = str(uuid.uuid4())
        await self.send()
        next_turn = await asyncio.wait_for(anext(stream), 1)
        self.assertIn(self.turn_id, next_turn)
        await stream.aclose()
        self.assertIsNotNone((await self.client.get(self.base)).json()["active_turn"])

    async def test_replay_crosses_turn_boundary(self):
        await self.send()
        cursor = (await self.client.get(self.base)).json()["cursor"]
        self.release.set()
        await self.settled()
        endpoint = next(route.endpoint for route in self.app.routes if getattr(route, "path", "") == "/sessions/{session_id}/events")
        response = await endpoint(self.session_id, after=cursor)
        stream = response.body_iterator
        self.assertIn("connected", await anext(stream))
        self.assertIn("turn_finished", await anext(stream))
        await stream.aclose()

    async def test_question_survives_read_and_can_only_be_answered_once(self):
        self.question = True
        await self.send()
        await self.started.wait()
        snapshot = (await self.client.get(self.base)).json()
        interaction = snapshot["interactions"][0]
        path = self.base + "/interactions/" + interaction["id"]
        self.assertEqual((await self.client.post(path, json={"answers": {"Proceed?": "Yes"}})).status_code, 200)
        self.assertEqual((await self.client.post(path, json={})).status_code, 409)
        self.assertFalse((await self.client.get(self.base)).json()["interactions"])


if __name__ == "__main__":
    unittest.main()
