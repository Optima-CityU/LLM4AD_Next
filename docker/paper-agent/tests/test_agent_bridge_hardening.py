"""Regressions for authoritative history, accepted profiles and live questions."""

import asyncio
import concurrent.futures
import json
import sqlite3
import sys
import threading
import uuid
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_server import create_app
from agent_bridge_store import BridgeStore


@pytest.fixture
def store(tmp_path):
    """Create a persistent conversation with a configured private profile."""
    journal = BridgeStore(tmp_path / "state.sqlite3")
    journal.ensure_session("conversation", {"messages": [], "native_session_id": "original"})
    journal.configure("conversation", {"model": "first", "env": {"TOKEN": "private"}})
    return journal


def seed_edit_history(store, *, split=False):
    """Import a native prefix and a replaceable multi-block user message."""
    messages = [
        {
            "id": "prefix",
            "role": "assistant",
            "content": "Keep",
            "native_message_id": "prefix-native",
        },
        {
            "id": "prompt:0",
            "role": "user",
            "content": "Old first block",
            "native_message_id": "prompt-native",
        },
    ]
    if split:
        messages.append(
            {
                "id": "prompt:1",
                "role": "user",
                "content": "Old second block",
                "native_message_id": "prompt-native",
            }
        )
    messages.append(
        {
            "id": "tail",
            "role": "assistant",
            "content": "Invisible tail",
            "native_message_id": "tail-native",
        }
    )
    store.ensure_session("edit", {"messages": messages, "native_session_id": "original"})
    store.configure("edit", {"model": "first"})


def test_additive_migration_derives_ordinals_without_rewriting_legacy_payloads(tmp_path):
    """Existing journals gain metadata and retain their original message positions."""
    path = tmp_path / "legacy.sqlite3"
    payload = json.dumps(
        {"id": "legacy", "role": "assistant", "content": "All content", "ordinal": 999}
    )
    with sqlite3.connect(path) as db:
        db.executescript("""
            CREATE TABLE sessions(id TEXT PRIMARY KEY,native_id TEXT,profile TEXT,imported INTEGER NOT NULL DEFAULT 0,draft TEXT);
            CREATE TABLE turns(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,text TEXT NOT NULL,
                state TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,
                meaningful INTEGER NOT NULL DEFAULT 0,withdrawn INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE messages(ordinal INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,
                session_id TEXT NOT NULL,turn_id TEXT,payload TEXT NOT NULL,UNIQUE(session_id,id));
            INSERT INTO sessions(id,imported) VALUES('conversation',1);
        """)
        db.execute(
            "INSERT INTO messages(ordinal,id,session_id,payload) VALUES(42,'legacy','conversation',?)",
            (payload,),
        )
    migrated = BridgeStore(path)
    assert migrated.snapshot("conversation")["history_revision"] == 0
    assert migrated.snapshot("conversation")["messages"][0]["ordinal"] == 42
    migrated.accept("conversation", "turn", "Continue")
    event = migrated.append(
        "conversation",
        "turn",
        {"type": "message", "message": {"id": "legacy", "content": "Updated", "ordinal": 777}},
    )
    assert event["message"]["ordinal"] == 42
    assert event["ordinal"] == 42
    with migrated.connect() as db:
        assert db.execute("SELECT ordinal FROM messages WHERE id='legacy'").fetchone()[0] == 42
    assert BridgeStore(path).snapshot("conversation")["history_revision"] == 0


def test_old_message_events_derive_positions_from_existing_journal_rows(store):
    """Replaying pre-migration payloads supplies available authoritative positions."""
    store.accept("conversation", "turn", "Prompt")
    position = store.snapshot("conversation")["messages"][0]["ordinal"]
    old = {
        "type": "message",
        "turn_id": "turn",
        "message": {"id": "turn", "role": "user", "content": "Prompt"},
    }
    with store.connect() as db:
        db.execute(
            "UPDATE events SET payload=? WHERE session_id=? AND json_extract(payload,'$.type')='message'",
            (json.dumps(old), "conversation"),
        )
    replay = store.events("conversation", 0)[0]
    assert replay["message"]["ordinal"] == replay["ordinal"] == position


def test_keyset_pages_and_live_events_share_stable_ordinals(store):
    """More than three windows remain ordered while another message is added."""
    store.ensure_session(
        "paged",
        {
            "messages": [
                {"id": str(index), "role": "assistant", "content": str(index)}
                for index in range(350)
            ]
        },
    )
    store.accept("paged", "turn", "Next")
    tail = store.snapshot("paged")
    assert tail["history_revision"] == 0
    assert len(tail["messages"]) == 100
    event = store.append(
        "paged", "turn", {"type": "text_delta", "message_id": "new", "text": "New output"}
    )
    assert event["ordinal"] > tail["messages"][-1]["ordinal"]
    rows = tail["messages"]
    page = tail
    pages = 1
    while page["has_more"]:
        page = store.snapshot("paged", before=page["before"])
        assert page["history_revision"] == tail["history_revision"]
        rows = page["messages"] + rows
        pages += 1
    assert pages == 4
    assert [row["id"] for row in rows] == [*map(str, range(350)), "turn"]
    assert len({row["ordinal"] for row in rows}) == len(rows)
    assert [row["ordinal"] for row in rows] == sorted(row["ordinal"] for row in rows)
    assert store.snapshot("paged")["messages"][-1]["ordinal"] == event["ordinal"]


def test_snapshot_rows_revision_and_cursor_share_one_sqlite_read_transaction(store, monkeypatch):
    """A concurrent edit cannot mix old rows with the new revision or cursor."""
    seed_edit_history(store)
    before = store.snapshot("edit")
    writer = BridgeStore(store.path)
    ready, committed = threading.Event(), threading.Event()
    original_connect = store.connect

    @contextmanager
    def connect():
        with original_connect() as db:

            def trace(sql):
                if sql.startswith("SELECT id AS turn_id,state,started_at"):
                    ready.set()
                    assert committed.wait(2)

            db.set_trace_callback(trace)
            yield db

    def edit():
        assert ready.wait(2)
        writer.accept("edit", "edited", "New branch", "prompt:0")
        committed.set()

    monkeypatch.setattr(store, "connect", connect)
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(edit)
        snapshot = store.snapshot("edit")
        future.result()
    assert snapshot["history_revision"] == before["history_revision"] == 0
    assert snapshot["cursor"] == before["cursor"]
    assert snapshot["messages"] == before["messages"]
    assert writer.snapshot("edit")["history_revision"] == 1


@pytest.mark.parametrize(
    "event",
    [
        {"type": "text_delta", "message_id": "answer", "text": "Part"},
        {"type": "thinking_delta", "message_id": "thought", "text": "Reason"},
        {"type": "tool_start", "tool_use_id": "tool", "tool_name": "Read"},
        {"type": "tool_end", "tool_use_id": "tool", "content": "Complete"},
        {"type": "agent_status", "task_id": "worker", "description": "Research"},
        {"type": "user_anchor", "native_message_id": "native-user"},
    ],
)
def test_normalized_message_events_have_the_persisted_position(store, event):
    """Every event that materializes a row exposes its actual journal position."""
    store.accept("conversation", "turn", "Prompt")
    result = store.append("conversation", "turn", event)
    assert result["ordinal"] in {
        row["ordinal"] for row in store.snapshot("conversation")["messages"]
    }
    repeated = store.append("conversation", "turn", event)
    assert repeated["ordinal"] == result["ordinal"]


def test_acceptance_pins_nested_profile_and_native_identity(store):
    """Later profile updates and native events cannot replace an accepted input."""
    store.accept("conversation", "turn", "Prompt")
    store.configure("conversation", {"model": "second", "env": {"TOKEN": "different"}})
    store.append("conversation", "turn", {"type": "native_session", "session_id": "fork"})
    turn = store.turn("turn")
    assert turn["execution_profile"] == {"model": "first", "env": {"TOKEN": "private"}}
    assert turn["native_id"] == "original"
    assert "private" not in json.dumps(store.snapshot("conversation"))
    assert "different" not in json.dumps(store.events("conversation", 0))


def test_profile_verification_precedes_any_prompt_acceptance(store):
    """A stale private configuration is rejected without changing the journal."""
    store.configure("conversation", {"configurationId": "old", "model": "old"})
    with pytest.raises(ValueError, match="configuration|settings|model"):
        store.accept("conversation", "turn", "Do not accept", expected_profile_id="new")
    assert not store.snapshot("conversation")["messages"]
    assert not store.events("conversation", 0)
    assert store.turn("turn") is None


def test_acceptance_verifies_the_workspace_adapter_binding_across_sessions(store):
    """Returning to an old model cannot reuse a profile with a different live adapter."""
    store.configure("conversation", {"configurationId": "model-a", "model": "a"})
    store.ensure_session("other")
    store.configure("other", {"configurationId": "model-b", "model": "b"})
    with pytest.raises(ValueError, match="configuration|settings|model"):
        store.accept(
            "conversation", "turn", "Do not route through b", expected_profile_id="model-a"
        )
    assert store.turn("turn") is None


def test_configuration_reservation_excludes_acceptance_and_active_reconfiguration(store):
    """Adapter preparation and accepting a workspace turn cannot overlap."""
    store.reserve_configuration("setup")
    with pytest.raises(ValueError):
        store.accept("conversation", "blocked", "Wait for the model")
    with pytest.raises(ValueError):
        store.reserve_configuration("racing-setup")
    store.configure(
        "conversation", {"configurationId": "ready", "model": "a"}, reservation_id="setup"
    )
    store.release_configuration("setup")
    store.accept("conversation", "turn", "Ready", expected_profile_id="ready")
    with pytest.raises(ValueError):
        store.reserve_configuration("active-setup")
    assert store.turn("blocked") is None


def test_restart_invalidates_an_unfinished_adapter_setup(store):
    """A crashed configuration must be retried before accepting cached profiles."""
    store.configure("conversation", {"configurationId": "old", "model": "old"})
    store.reserve_configuration("unfinished")
    replacement = BridgeStore(store.path)
    replacement.recover()
    with pytest.raises(ValueError):
        replacement.accept("conversation", "turn", "Not yet", expected_profile_id="old")
    replacement.reserve_configuration("retry")
    replacement.configure(
        "conversation", {"configurationId": "new", "model": "new"}, reservation_id="retry"
    )
    replacement.release_configuration("retry")
    assert replacement.accept("conversation", "retry-turn", "Ready", expected_profile_id="new")[1]


def test_accept_and_configuration_race_has_only_one_workspace_owner(store):
    """Independent SQLite connections serialize acceptance against adapter setup."""
    barrier = threading.Barrier(2)

    def accept():
        barrier.wait()
        try:
            store.accept("conversation", "turn", "Prompt")
            return "accepted"
        except ValueError:
            return "rejected"

    def configure():
        barrier.wait()
        try:
            store.reserve_configuration("setup")
            return "reserved"
        except ValueError:
            return "rejected"

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        accepted, configured = pool.submit(accept), pool.submit(configure)
        outcomes = {accepted.result(), configured.result()}
    assert outcomes in ({"accepted", "rejected"}, {"reserved", "rejected"})


def test_expired_configuration_cannot_commit_or_release_a_new_reservation(store, monkeypatch):
    """A timed-out backend writer cannot publish a stale profile over its successor."""
    now = [1000.0]
    monkeypatch.setattr("agent_bridge_store.time.time", lambda: now[0])
    store.reserve_configuration("old")
    now[0] = 1100.0
    assert store.renew_configuration("old")
    now[0] = 1300.0
    assert not store.renew_configuration("old")
    store.reserve_configuration("new")
    with pytest.raises(ValueError, match="expired"):
        store.configure("conversation", {"model": "stale"}, reservation_id="old")
    store.release_configuration("old")
    with pytest.raises(ValueError):
        store.accept("conversation", "turn", "Not before configuration commits")
    store.configure(
        "conversation", {"configurationId": "new", "model": "new"}, reservation_id="new"
    )
    store.release_configuration("new")
    assert store.accept("conversation", "ready", "Ready", expected_profile_id="new")[1]


def test_question_publication_racing_cancel_never_survives_the_cancel(store):
    """A question is either committed before cancellation or rejected in full."""
    store.accept("conversation", "turn", "Prompt")
    barrier = threading.Barrier(2)

    def publish():
        barrier.wait()
        return store.interaction(
            "conversation", "turn", "question", {"tool_name": "AskUserQuestion", "input": {}}
        )

    def cancel():
        barrier.wait()
        return store.cancel("conversation", "turn")

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        publication, cancellation = pool.submit(publish), pool.submit(cancel)
        publication.result()
        assert cancellation.result()
    assert not store.snapshot("conversation")["interactions"]
    assert not store.answer("conversation", "question", {"approved": True})
    events = store.events("conversation", 0)
    cancel_seq = next(event["seq"] for event in events if event["type"] == "turn_cancelling")
    assert not any(event["type"] == "interaction" and event["seq"] > cancel_seq for event in events)


@pytest.mark.parametrize("outcome", ["cancel", "failure", "restart"])
def test_pending_native_branch_survives_an_attempt_until_distinct_fork(store, outcome):
    """Follow-ups keep the visible prefix even if an edit never establishes a fork."""
    seed_edit_history(store)
    store.accept("edit", "attempt", "Edited", "prompt:0")
    snapshot = store.snapshot("edit")
    assert snapshot["history_revision"] == 1
    reset = next(event for event in store.events("edit", 0) if event["type"] == "history_reset")
    assert reset["history_revision"] == snapshot["history_revision"]
    if outcome == "cancel":
        store.cancel("edit", "attempt")
        store.finish("edit", "attempt")
    elif outcome == "failure":
        store.finish("edit", "attempt", error="Startup failed")
    else:
        BridgeStore(store.path).recover()
    reopened = BridgeStore(store.path)
    reopened.accept("edit", "follow", "Continue visible prefix")
    turn = reopened.turn("follow")
    assert turn["resume_at"] == "prefix-native"
    assert turn["native_id"] == "original"
    assert not turn["fresh_session"]
    reopened.append("edit", "follow", {"type": "native_session", "session_id": "original"})
    assert reopened.session("edit")["resume_at"] == "prefix-native"
    reopened.append("edit", "follow", {"type": "native_session", "session_id": "fork"})
    reopened.finish("edit", "follow")
    reopened.accept("edit", "after-fork", "Continue fork")
    assert reopened.turn("after-fork")["resume_at"] is None
    assert reopened.turn("after-fork")["native_id"] == "fork"


def test_editing_any_split_native_block_removes_the_entire_native_group(store):
    """The inclusive resume anchor precedes all blocks of the selected user UUID."""
    seed_edit_history(store, split=True)
    store.accept("edit", "attempt", "Replaced group", "prompt:1")
    assert store.turn("attempt")["resume_at"] == "prefix-native"
    assert [row["id"] for row in store.snapshot("edit")["messages"]] == ["prefix", "attempt"]
    with store.connect() as db:
        archived = json.loads(
            db.execute("SELECT messages FROM branches WHERE turn_id='attempt'").fetchone()[0]
        )
    assert [row["id"] for row in archived] == ["prompt:0", "prompt:1", "tail"]


def test_cancelled_edit_of_first_native_group_keeps_fresh_requirement(store):
    """Editing the first group cannot accidentally resume the old full session."""
    store.ensure_session(
        "first",
        {
            "native_session_id": "original",
            "messages": [
                {"id": "prompt:0", "role": "user", "content": "First", "native_message_id": "user"},
                {
                    "id": "prompt:1",
                    "role": "user",
                    "content": "Second",
                    "native_message_id": "user",
                },
            ],
        },
    )
    store.accept("first", "attempt", "Replaced", "prompt:1")
    assert store.turn("attempt")["fresh_session"]
    store.cancel("first", "attempt")
    store.finish("first", "attempt")
    BridgeStore(store.path).accept("first", "follow", "Continue")
    assert store.turn("follow")["fresh_session"]
    assert store.turn("follow")["resume_at"] is None


@pytest.mark.parametrize(
    "state", ["missing", "cancelling", "completed", "failed", "restarted", "wrong-session"]
)
def test_late_interactions_require_the_live_owning_turn(store, state):
    """Terminal, cancelled and foreign callbacks never leave a question or event."""
    if state != "missing":
        store.accept("conversation", "turn", "Prompt")
        if state == "cancelling":
            store.cancel("conversation", "turn")
        elif state == "completed":
            store.finish("conversation", "turn")
        elif state == "failed":
            store.finish("conversation", "turn", error="Failure")
        elif state == "restarted":
            store.recover()
    session = "foreign" if state == "wrong-session" else "conversation"
    store.ensure_session(session)
    cursor = store.snapshot(session)["cursor"]
    assert not store.interaction(
        session, "turn", "question", {"tool_name": "AskUserQuestion", "input": {}}
    )
    assert not store.snapshot(session)["interactions"]
    assert not store.events(session, cursor)


def test_interaction_record_and_event_rollback_together(store, monkeypatch):
    """A failed event write cannot commit an orphan pending question."""
    store.accept("conversation", "turn", "Prompt")
    event = store._event

    def fail(db, session, payload):
        if payload["type"] == "interaction":
            raise RuntimeError("Simulated journal failure")
        return event(db, session, payload)

    monkeypatch.setattr(store, "_event", fail)
    with pytest.raises(RuntimeError, match="Simulated"):
        store.interaction(
            "conversation", "turn", "question", {"tool_name": "AskUserQuestion", "input": {}}
        )
    assert not store.snapshot("conversation")["interactions"]
    assert store.turn("turn")["state"] == "accepted"
    assert not store.turn("turn")["meaningful"]


def test_cancelling_closes_pending_questions_and_rejects_answers_immediately(store):
    """A question stops being answerable at cancellation, before SDK shutdown."""
    store.accept("conversation", "turn", "Prompt")
    store.interaction(
        "conversation", "turn", "question", {"tool_name": "AskUserQuestion", "input": {}}
    )
    store.cancel("conversation", "turn")
    assert not store.answer("conversation", "question", {"approved": True})
    assert not store.snapshot("conversation")["interactions"]


@asynccontextmanager
async def client_for(tmp_path, factory):
    """Run a private bridge with a controlled fake executor and no external services."""
    app = create_app(tmp_path, "private-token", factory)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://bridge",
            headers={"x-llm4ad-runtime-token": "private-token"},
        ) as client,
    ):
        await client.put(
            "/internal/runtime-profile", json={"sessionId": "conversation", "model": "first"}
        )
        yield app, client


@pytest.mark.asyncio
async def test_executor_uses_the_profile_that_was_accepted_before_task_scheduling(tmp_path):
    """A same-tick profile write cannot change a background accepted executor."""
    captured = []
    started = asyncio.Event()

    class Executor:
        def __init__(self, profile, emit, interaction):
            captured.append(profile)

        async def run(self, prompt, native_id):
            started.set()
            return native_id

        async def close(self):
            return None

    async with client_for(tmp_path, Executor) as (app, client):
        response = await client.post(
            "/sessions/conversation/turns", json={"turn_id": str(uuid.uuid4()), "text": "Prompt"}
        )
        assert response.status_code == 202
        app.state.store.configure("conversation", {"model": "second"})
        await asyncio.wait_for(started.wait(), 1)
        assert captured[0]["model"] == "first"


@pytest.mark.asyncio
async def test_cancel_releases_all_question_waiters_without_executor_help(tmp_path):
    """Stop releases concurrent permission callbacks before awaiting the SDK drain."""
    waiting = asyncio.Event()
    released = asyncio.Event()
    results = []

    class Executor:
        def __init__(self, profile, emit, interaction):
            self.interaction = interaction

        async def run(self, prompt, native_id):
            calls = [
                asyncio.create_task(
                    self.interaction("AskUserQuestion", {"questions": []}, f"q{index}")
                )
                for index in range(2)
            ]
            await asyncio.sleep(0)
            waiting.set()
            results.extend(await asyncio.gather(*calls))
            released.set()
            return native_id

        async def interrupt(self):
            return None

        async def close(self):
            return None

    async with client_for(tmp_path, Executor) as (app, client):
        turn_id = str(uuid.uuid4())
        await client.post(
            "/sessions/conversation/turns", json={"turn_id": turn_id, "text": "Prompt"}
        )
        await asyncio.wait_for(waiting.wait(), 1)
        questions = app.state.store.snapshot("conversation")["interactions"]
        assert len(questions) == 2
        await client.post("/sessions/conversation/cancel", json={"turn_id": turn_id})
        await asyncio.wait_for(released.wait(), 1)
        assert results == [None, None]
        assert not app.state.store.snapshot("conversation")["interactions"]
        for question in questions:
            response = await client.post(
                f"/sessions/conversation/interactions/{question['id']}", json={"approved": True}
            )
            assert response.status_code == 409


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["cancel", "failure", "restart"])
async def test_followup_executes_the_durable_branch_after_an_unestablished_edit(
    tmp_path, monkeypatch, outcome
):
    """The actual next executor receives the visible prefix after every early exit."""
    calls = []
    source = tmp_path / "scientific-output.md"
    source.write_text("Author's existing output", encoding="utf-8")
    monkeypatch.setattr(
        "agent_bridge_server.read_native_session",
        lambda *_: {"messages": [{"role": "user", "content": "Saved prefix"}]},
    )

    class Executor:
        def __init__(self, profile, emit, interaction):
            self.profile = profile
            self.emit = emit

        async def run(self, prompt, native_id):
            calls.append((prompt, native_id, self.profile.get("resumeAt")))
            if prompt == "Edited":
                raise RuntimeError("Startup failed before native fork")
            await self.emit({"type": "native_session", "session_id": "fork"})
            return "fork"

        async def close(self):
            return None

    async def settled(store, turn_id):
        async with asyncio.timeout(1):
            while store.turn(turn_id)["state"] in {"accepted", "running", "cancelling"}:
                await asyncio.sleep(0)

    async with client_for(tmp_path, Executor) as (app, client):
        journal = app.state.store
        seed_edit_history(journal)
        attempt = str(uuid.uuid4())
        if outcome == "restart":
            journal.accept("edit", attempt, "Edited", "prompt:0")
            journal.recover()
        else:
            await client.post(
                "/sessions/edit/turns",
                json={"turn_id": attempt, "text": "Edited", "replace_message_id": "prompt:0"},
            )
            if outcome == "cancel":
                await client.post("/sessions/edit/cancel", json={"turn_id": attempt})
            await settled(journal, attempt)
        follow = str(uuid.uuid4())
        response = await client.post(
            "/sessions/edit/turns", json={"turn_id": follow, "text": "Follow"}
        )
        assert response.status_code == 202
        await settled(journal, follow)
        assert calls[-1] == ("Follow", "original", "prefix-native")
        after = str(uuid.uuid4())
        await client.post("/sessions/edit/turns", json={"turn_id": after, "text": "After"})
        await settled(journal, after)
        assert calls[-1] == ("After", "fork", None)
        assert journal.snapshot("edit")["history_revision"] == 1
        assert not any(
            row["id"] in {"prompt:0", "tail"} for row in journal.snapshot("edit")["messages"]
        )
        assert source.read_text(encoding="utf-8") == "Author's existing output"


@pytest.mark.asyncio
async def test_reservation_keeps_passive_history_and_sse_readable(tmp_path):
    """Configuring the model blocks commands while passive readers keep their history."""
    async with client_for(tmp_path, None) as (app, client):
        reservation = str(uuid.uuid4())
        path = f"/internal/runtime-profile/reservations/{reservation}"
        assert (await client.post(path)).status_code == 200
        snapshot = await client.get("/sessions/conversation")
        assert snapshot.status_code == 200 and snapshot.json()["history_revision"] == 0
        endpoint = next(
            route.endpoint
            for route in app.routes
            if getattr(route, "path", "") == "/sessions/{session_id}/events"
        )
        response = await endpoint("conversation", after=None)
        stream = response.body_iterator
        assert "event: snapshot" in await asyncio.wait_for(anext(stream), 1)
        await stream.aclose()
        command = {"turn_id": str(uuid.uuid4()), "text": "Do not accept during adapter setup"}
        assert (await client.post("/sessions/conversation/turns", json=command)).status_code == 409
        assert not app.state.store.snapshot("conversation")["messages"]
        assert (await client.delete(path)).status_code == 200
