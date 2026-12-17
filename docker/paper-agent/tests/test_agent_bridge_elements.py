"""Exercise durable questions and native UI metadata against the real journal."""

import asyncio
import concurrent.futures
import sys
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_server import create_app
from agent_bridge_store import BridgeStore

QUESTIONS = {
    "questions": [
        {"question": "Method?", "options": [{"label": "A"}, {"label": "B"}]},
        {"question": "Sources?", "multiSelect": True, "options": [{"label": "X"}, {"label": "Y"}]},
    ]
}


@pytest.fixture
def question(tmp_path):
    """Publish one attributed SDK tool and its pending author questionnaire."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session("chat")
    store.accept("chat", "turn", "Research")
    store.append(
        "chat",
        "turn",
        {
            "type": "tool_start",
            "tool_use_id": "ask",
            "tool_name": "AskUserQuestion",
            "input": QUESTIONS,
            "parent_tool_use_id": "spawn",
            "agent_id": "helper-native-id",
        },
    )
    store.interaction(
        "chat",
        "turn",
        "question",
        {
            "tool_use_id": "ask",
            "tool_name": "AskUserQuestion",
            "input": QUESTIONS,
        },
    )
    return store


def interaction_row(store):
    """Read the authoritative tool row, preserving its first history position."""
    return next(row for row in store.snapshot("chat")["messages"] if row["id"] == "ask")


def test_question_request_answer_and_scope_survive_completion(question):
    """Resolved questionnaires retain their request, structured answer and verified owner."""
    before = interaction_row(question)
    assert before.get("interaction", {}).get("state") == "pending"
    assert before["interaction"]["parent_tool_use_id"] == "spawn"
    assert before["interaction"]["agent_id"] == "helper-native-id"
    answer = {"answers": {"Method?": "A", "Sources?": ["X", "Other source"]}}
    assert question.answer("chat", "question", answer)
    assert question.answer_for_sdk("chat", "question") == {
        "answers": {"Method?": "A", "Sources?": "X, Other source"}
    }
    question.append(
        "chat", "turn", {"type": "tool_end", "tool_use_id": "ask", "content": "Answered"}
    )
    question.finish("chat", "turn")
    after = interaction_row(question)
    assert after["ordinal"] == before["ordinal"]
    assert after["interaction"]["input"] == QUESTIONS
    assert after["interaction"]["answer"] == answer
    assert after["interaction"]["state"] == "answered"
    assert not question.snapshot("chat")["interactions"]
    updates = [
        event["message"]
        for event in question.events("chat", 0)
        if event["type"] == "message" and event["message"]["id"] == "ask"
    ]
    assert updates[-1]["interaction"]["answer"] == answer
    assert updates[-1]["interaction"]["state"] == "answered"
    answered = next(
        event for event in question.events("chat", 0) if event["type"] == "interaction_answered"
    )
    assert answered["interaction"]["answer"] == answer


@pytest.mark.parametrize(
    "answer",
    [
        {},
        {"answers": {}},
        {"answers": {"Method?": "A"}},
        {"answers": {"Method?": "A", "Sources?": "X", "Foreign?": "Y"}},
        {"answers": {"Method?": ["A"], "Sources?": "X"}},
        {"answers": {"Method?": " ", "Sources?": "X"}},
        {"answers": {"Method?": "A", "Sources?": []}},
        {"answers": {"Method?": "A", "Sources?": ["X", "X"]}},
        {"answers": {"Method?": "A", "Sources?": [1]}},
        {"approved": "true", "answers": {"Method?": "A", "Sources?": "X"}},
        {"allow": True},
    ],
)
def test_invalid_question_answers_never_consume_or_emit(question, answer):
    """Incomplete, foreign and malformed responses leave the owning callback pending."""
    before = question.snapshot("chat")
    with pytest.raises(ValueError):
        question.answer("chat", "question", answer)
    assert question.snapshot("chat") == before
    with question.connect() as db:
        assert (
            db.execute("SELECT answer FROM interactions WHERE id='question'").fetchone()[0] is None
        )


@pytest.mark.parametrize("approved", [True, False])
def test_approval_requires_an_explicit_boolean_and_retains_decision(tmp_path, approved):
    """Tool approvals never inherit the automatic approval convention of question answers."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session("chat")
    store.accept("chat", "turn", "Plan")
    store.interaction(
        "chat",
        "turn",
        "permission",
        {
            "tool_name": "ExitPlanMode",
            "tool_use_id": "plan",
            "input": {"plan": "Keep source files"},
        },
    )
    for answer in ({}, {"answers": {"Unknown": "A"}}, {"approved": 1}):
        with pytest.raises(ValueError):
            store.answer("chat", "permission", answer)
    assert store.answer("chat", "permission", {"approved": approved})
    row = next(row for row in store.snapshot("chat")["messages"] if row["id"] == "plan")
    assert row["interaction"]["state"] == ("answered" if approved else "denied")
    assert row["interaction"]["answer"] == {"approved": approved}


@pytest.mark.parametrize("outcome", ["cancel", "restart", "failure", "completed"])
def test_closed_questions_remain_in_history_and_reject_late_answers(question, outcome):
    """Cancel, restart and termination close every card without deleting its request."""
    ordinal = interaction_row(question)["ordinal"]
    if outcome == "cancel":
        question.cancel("chat", "turn")
        question.finish("chat", "turn")
    elif outcome == "restart":
        question.recover()
    else:
        question.finish("chat", "turn", error="Stopped" if outcome == "failure" else None)
    expected = "cancelled" if outcome == "cancel" else "interrupted"
    row = interaction_row(question)
    assert row["ordinal"] == ordinal
    assert row.get("interaction", {}).get("state") == expected
    assert row["interaction"]["answer"] is None
    assert row["interaction"]["input"] == QUESTIONS
    assert not question.snapshot("chat")["interactions"]
    assert not question.answer("chat", "question", {"answers": {"Method?": "B", "Sources?": "Y"}})
    updates = [
        event["message"]
        for event in question.events("chat", 0)
        if event["type"] == "message" and event["message"]["id"] == "ask"
    ]
    assert updates[-1]["interaction"]["state"] == expected


def test_first_valid_multiwindow_answer_wins_without_replacing_outcome(question):
    """Independent request transactions agree on one accepted response and durable event."""
    answers = [{"answers": {"Method?": value, "Sources?": "X"}} for value in ("A", "B")]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        accepted = list(
            pool.map(lambda answer: question.answer("chat", "question", answer), answers)
        )
    assert sorted(accepted) == [False, True]
    assert (
        interaction_row(question).get("interaction", {}).get("answer")
        == answers[accepted.index(True)]
    )
    assert (
        len(
            [
                event
                for event in question.events("chat", 0)
                if event["type"] == "interaction_answered"
            ]
        )
        == 1
    )


def test_question_response_and_event_rollback_together(question, monkeypatch):
    """Failure to journal the accepted answer cannot consume the request."""
    original = question._event

    def fail(db, session, event):
        if event["type"] == "interaction_answered":
            raise RuntimeError("Simulated journal failure")
        return original(db, session, event)

    before = question.snapshot("chat")
    monkeypatch.setattr(question, "_event", fail)
    with pytest.raises(RuntimeError, match="journal"):
        question.answer("chat", "question", {"answers": {"Method?": "A", "Sources?": "X"}})
    assert question.snapshot("chat") == before


def test_metadata_enrichment_keeps_terminal_tool_and_question_identity(question):
    """Repeated starts enrich an existing card without reopening a completed call."""
    question.answer("chat", "question", {"approved": False})
    question.append(
        "chat",
        "turn",
        {"type": "tool_end", "tool_use_id": "ask", "status": "failed", "content": "Declined"},
    )
    before = interaction_row(question)
    event = question.append(
        "chat",
        "turn",
        {
            "type": "tool_start",
            "tool_use_id": "ask",
            "tool_name": "AskUserQuestion",
            "agent_id": "helper-native-id",
            "parent_tool_use_id": "verified-spawn",
        },
    )
    after = interaction_row(question)
    assert after["status"] == "failed" and after["ordinal"] == before["ordinal"]
    assert after["interaction"]["state"] == "denied"
    assert after["interaction"]["parent_tool_use_id"] == "verified-spawn"
    assert event["type"] == "message" and event["message"]["status"] == "failed"


def test_first_partial_and_background_task_keep_verified_metadata(question):
    """Partial rows retain child attribution and background task rows retain their task type."""
    question.append(
        "chat",
        "turn",
        {
            "type": "thinking_delta",
            "message_id": "thought",
            "text": "Reason",
            "parent_tool_use_id": "spawn",
            "agent_id": "helper",
        },
    )
    question.append(
        "chat",
        "turn",
        {
            "type": "message",
            "message": {"id": "thought", "role": "assistant", "content": "Reason done"},
        },
    )
    question.append(
        "chat",
        "turn",
        {
            "type": "agent_status",
            "task_id": "job",
            "task_type": "local_bash",
            "tool_use_id": "bash",
            "status": "running",
        },
    )
    question.append(
        "chat", "turn", {"type": "agent_status", "task_id": "job", "status": "completed"}
    )
    rows = {row["id"]: row for row in question.snapshot("chat")["messages"]}
    assert rows["thought"].get("parent_tool_use_id") == "spawn"
    assert rows["thought"].get("agent_id") == "helper"
    assert rows["agent:job"].get("task_type") == "local_bash"
    assert rows["agent:job"].get("tool_use_id") == "bash"
    assert "parent_tool_use_id" not in rows["agent:job"]


def test_competing_edits_from_one_revision_make_only_one_branch(tmp_path):
    """Concurrent editors cannot each replace the same captured history revision."""
    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session(
        "chat",
        {
            "native_session_id": "original",
            "messages": [
                {
                    "id": "prefix",
                    "role": "assistant",
                    "native_message_id": "native-prefix",
                    "content": "Keep",
                },
                {
                    "id": "target",
                    "role": "user",
                    "native_message_id": "native-target",
                    "content": "Replace",
                },
            ],
        },
    )
    source = tmp_path / "draft.md"
    source.write_text("Author's unchanged saved text", encoding="utf-8")

    def edit(identity):
        try:
            return store.accept("chat", identity, identity, "target", expected_history_revision=0)[
                1
            ]
        except ValueError:
            return False

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(edit, ["editor-a", "editor-b"])) == [False, True]
    assert store.snapshot("chat")["history_revision"] == 1
    with store.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM branches").fetchone()[0] == 1
    assert source.read_text(encoding="utf-8") == "Author's unchanged saved text"


def test_ordinary_interaction_input_and_answer_are_not_globally_redacted(tmp_path):
    """Confirmed error sanitization never alters normal tool examples or author answers."""
    store = BridgeStore(tmp_path / "state.sqlite3", secrets=("example-value",))
    store.ensure_session("chat")
    store.accept("chat", "turn", "Question")
    value = {
        "questions": [{"question": "Example?"}],
        "example": "Authorization: Bearer example-value",
    }
    store.interaction(
        "chat",
        "turn",
        "question",
        {"tool_name": "AskUserQuestion", "tool_use_id": "ask", "input": value},
    )
    assert store.answer("chat", "question", {"answers": {"Example?": "example-value"}})
    row = interaction_row(store)
    assert row["interaction"]["input"] == value
    assert row["interaction"]["answer"]["answers"]["Example?"] == "example-value"
    updates = [
        event["message"]
        for event in store.events("chat", 0)
        if event["type"] == "message" and event["message"]["id"] == "ask"
    ]
    assert updates[-1]["interaction"] == row["interaction"]


@pytest.mark.asyncio
async def test_validated_public_answer_resumes_only_its_sdk_callback(tmp_path):
    """The HTTP command retains arrays in history and sends native strings without another prompt."""
    received = []

    class Executor:
        """Expose the existing three-argument native interaction callback."""

        def __init__(self, _profile, emit, interaction):
            self.emit, self.interaction = emit, interaction

        async def run(self, _prompt, native_id):
            await self.emit(
                {
                    "type": "tool_start",
                    "tool_use_id": "ask",
                    "tool_name": "AskUserQuestion",
                    "input": QUESTIONS,
                }
            )
            received.append(await self.interaction("AskUserQuestion", QUESTIONS, "ask"))
            await self.emit(
                {"type": "tool_end", "tool_use_id": "ask", "content": "Author answered"}
            )
            return native_id

        async def close(self):
            return None

    app = create_app(tmp_path, "private-token", Executor)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://bridge",
            headers={"x-llm4ad-runtime-token": "private-token"},
        ) as client,
    ):
        await client.put("/internal/runtime-profile", json={"sessionId": "chat", "model": "fake"})
        from uuid import uuid4

        turn_id = str(uuid4())
        assert (
            await client.post(
                "/sessions/chat/turns", json={"turn_id": turn_id, "text": "Only prompt"}
            )
        ).status_code == 202
        async with asyncio.timeout(1):
            while not app.state.store.snapshot("chat")["interactions"]:
                await asyncio.sleep(0)
        card = app.state.store.snapshot("chat")["interactions"][0]
        url = f"/sessions/chat/interactions/{card['id']}"
        assert (await client.post(url, json={})).status_code == 422
        assert received == []
        answer = {"answers": {"Method?": "B", "Sources?": ["X", "Y"]}}
        assert (await client.post(url, json=answer)).status_code == 200
        assert (await client.post(url, json=answer)).status_code == 409
        async with asyncio.timeout(1):
            while app.state.store.snapshot("chat")["active_turn"]:
                await asyncio.sleep(0)
        assert received == [{"answers": {"Method?": "B", "Sources?": "X, Y"}}]
        rows = app.state.store.snapshot("chat")["messages"]
        assert len([row for row in rows if row["role"] == "user"]) == 1
        assert interaction_row(app.state.store)["interaction"]["answer"] == answer
