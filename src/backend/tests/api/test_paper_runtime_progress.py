"""Reconcile execution receipts without promoting workflow or author decisions."""

import json
import uuid
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException, Request
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel import Session, SQLModel, create_engine

from app import models
from app.api.llm4ad import paper_runtime
from app.schemas.agent_bridge import AgentTurnEnd
from app.services import paper_workflow_coordinator as coordinator

BASE = datetime(2026, 12, 9, 3, 40, tzinfo=UTC)


@pytest.fixture
def progress_runtime(monkeypatch):
    """Use actual coordinator persistence with an isolated SQLite engine."""
    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        engine,
        tables=[
            model.__table__
            for model in (
                models.User,
                models.LLMProvider,
                models.PaperWorkspace,
                models.PaperSourceVersion,
                models.PaperReview,
                models.PaperAgentRun,
            )
        ],
    )
    monkeypatch.setattr(paper_runtime, "engine", engine)
    workspace = models.PaperWorkspace(
        user_id=uuid.uuid4(),
        title="Completed evidence awaiting its author",
        mode="proposal",
        active_source_version_id=uuid.uuid4(),
        proposal_foundation={"state": "awaiting_author", "author_choice": None},
        proposal_stage_states={"literature": {"status": "awaiting_author"}},
    )
    session_id = f"{workspace.id.hex}-workflow"
    run = models.PaperAgentRun(
        id=paper_runtime._native_run_id(workspace.id, "workflow"),
        workspace_id=workspace.id,
        run_kind="research_workflow",
        session_id=session_id,
        request_payload={
            "auto_workflow": True,
            "native_runtime": "agent_bridge",
            "source_content_hash": "unchanged-source",
            "research_progress": {
                "sessionId": session_id,
                "runId": str(paper_runtime._native_run_id(workspace.id, "workflow")),
                "status": "interrupted",
                "currentTool": None,
                "sequence": 7,
                "agents": [],
            },
            "research_progress_events": [
                {"sequence": 7, "at": BASE.isoformat(), "status": "interrupted", "agents": []}
            ],
            "research_workflow_steps": [
                {
                    "id": "evidence",
                    "status": "completed",
                    "updatedAt": (BASE + timedelta(seconds=30)).isoformat(),
                    "revision": 3,
                    "outputPaths": ["references.md"],
                },
                {
                    "id": "author-choice",
                    "status": "waiting",
                    "updatedAt": (BASE + timedelta(seconds=40)).isoformat(),
                    "revision": 1,
                },
            ],
            "research_workflow_sequence": 4,
        },
    )
    with Session(engine) as db:
        db.add(workspace)
        db.add(run)
        db.commit()
        db.refresh(workspace)
        db.refresh(run)
        yield SimpleNamespace(
            engine=engine,
            db=db,
            workspace=workspace,
            run=run,
            session_id=session_id,
            user=SimpleNamespace(id=workspace.user_id),
        )
    engine.dispose()


def terminal(context, state="completed", **overrides):
    """Build the exact metadata emitted by a committed bridge finish event."""
    return {
        "type": "turn_finished",
        "session_id": context.session_id,
        "turn_id": str(uuid.uuid4()),
        "timestamp": (BASE + timedelta(minutes=2)).isoformat(),
        "seq": 100,
        "state": state,
        **overrides,
    }


def notify(context, frame, session_id=None, token=None):
    """Deliver a real private callback with workspace-scoped authentication."""
    token = (
        token
        if token is not None
        else paper_runtime.paper_workspace_runtime_token(context.workspace.id)
    )
    request = Request({"type": "http", "headers": [(b"x-llm4ad-runtime-token", token.encode())]})
    return paper_runtime.record_agent_turn_end(
        AgentTurnEnd(
            workspace_id=context.workspace.id,
            session_id=session_id or context.session_id,
            event=frame,
        ),
        request,
    )


def payload(context):
    """Read committed state rather than the fixture's cached ORM object."""
    context.db.expire_all()
    return deepcopy(context.db.get(models.PaperAgentRun, context.run.id).request_payload)


@pytest.mark.parametrize(
    "state,status", [("completed", "idle"), ("cancelled", "interrupted"), ("failed", "failed")]
)
def test_terminal_receipt_settles_execution_and_preserves_domain_state(
    progress_runtime, state, status
):
    """A confirmed newer outcome replaces only execution status and its cursor."""
    context = progress_runtime
    before = payload(context)
    context.db.refresh(context.workspace)
    workspace_before = deepcopy(context.workspace.model_dump())
    frame = terminal(context, state)
    assert notify(context, frame) == {"recorded": True}
    after = payload(context)
    assert after["research_progress"]["status"] == status
    assert after["research_progress"]["sequence"] == 8
    assert after["research_progress"]["runId"] == str(context.run.id)
    assert after["research_progress"]["currentTool"] is None
    assert after["research_progress_events"][-1]["terminal"] == {
        key: frame[key] for key in ("session_id", "turn_id", "state", "timestamp", "seq")
    }
    for key in ("research_workflow_steps", "research_workflow_sequence", "source_content_hash"):
        assert after[key] == before[key]
    context.db.refresh(context.workspace)
    assert context.workspace.model_dump() == workspace_before


@pytest.mark.parametrize(
    "variant", ["duplicate", "lower_sequence", "older_timestamp", "same_turn", "same_sequence"]
)
def test_replayed_or_out_of_order_receipts_cannot_replace_a_newer_outcome(
    progress_runtime, variant
):
    context = progress_runtime
    latest = terminal(context)
    notify(context, latest)
    before = payload(context)
    stale = terminal(
        context, "failed", seq=101, timestamp=(BASE + timedelta(minutes=3)).isoformat()
    )
    if variant == "duplicate":
        stale = latest
    elif variant == "lower_sequence":
        stale["seq"] = 99
    elif variant == "older_timestamp":
        stale["timestamp"] = BASE.isoformat()
    elif variant == "same_turn":
        stale["turn_id"] = latest["turn_id"]
    else:
        stale["seq"] = latest["seq"]
    assert notify(context, stale) == {"recorded": True}
    assert payload(context) == before


@pytest.mark.parametrize(
    "override",
    [
        {"turn_id": "not-a-turn"},
        {"turn_id": None},
        {"state": "running"},
        {"state": []},
        {"timestamp": "2026-12-09T03:42:00"},
        {"timestamp": "invalid"},
        {"seq": 0},
        {"seq": True},
        {"seq": 1.5},
        {"seq": "100"},
        {"seq": None},
        {"session_id": "foreign-workflow"},
        {"type": "message"},
    ],
)
def test_invalid_terminal_evidence_is_not_persisted(progress_runtime, override):
    context = progress_runtime
    before = payload(context)
    assert notify(context, terminal(context, **override)) == {"recorded": True}
    assert payload(context) == before


def test_wrong_session_and_runtime_token_cannot_update_progress(progress_runtime):
    context = progress_runtime
    before = payload(context)
    notify(context, terminal(context), session_id="foreign-workflow")
    with pytest.raises(HTTPException) as rejected:
        notify(context, terminal(context), token="another-runtime")
    assert rejected.value.status_code == 403
    assert payload(context) == before


@pytest.mark.parametrize("newer_kind", ["workflow", "execution"])
def test_delayed_terminal_cannot_replace_newer_running_work(progress_runtime, newer_kind):
    context = progress_runtime
    saved = payload(context)
    if newer_kind == "workflow":
        saved["research_workflow_steps"][-1].update(
            status="running", updatedAt=(BASE + timedelta(minutes=3)).isoformat()
        )
    else:
        saved["research_progress"].update(status="running", currentTool="Read")
        saved["research_progress_events"][-1].update(at=(BASE + timedelta(minutes=3)).isoformat())
    context.run.request_payload = saved
    context.db.add(context.run)
    context.db.commit()
    before = payload(context)
    notify(context, terminal(context))
    assert payload(context) == before


@pytest.mark.asyncio
@pytest.mark.parametrize("active_state", [None, "accepted", "running", "cancelling"])
async def test_get_uses_one_snapshot_and_newer_active_precedence_without_writes(
    progress_runtime, monkeypatch, active_state
):
    context = progress_runtime
    notify(context, terminal(context))
    before = payload(context)
    requests = []
    statements = []

    class Client:
        """Expose the existing authoritative bridge snapshot without other I/O."""

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def get(self, url, **kwargs):
            requests.append((url, kwargs))
            return httpx.Response(
                200,
                request=httpx.Request("GET", url),
                json={
                    "session_id": context.session_id,
                    "messages": [{"id": "saved", "role": "assistant", "content": "Not an outcome"}],
                    "active_turn": (
                        {"turn_id": str(uuid.uuid4()), "state": active_state}
                        if active_state
                        else None
                    ),
                },
            )

    def record_statement(
        _connection, _cursor, statement, _parameters, _execution_context, _executemany
    ):
        statements.append(statement.lstrip().split()[0].upper())

    monkeypatch.setattr(paper_runtime.httpx, "AsyncClient", lambda **_kwargs: Client())
    sqlalchemy_event.listen(context.engine, "before_cursor_execute", record_statement)
    try:
        result = await paper_runtime.read_runtime_progress(
            context.workspace.id, context.db, context.user
        )
    finally:
        sqlalchemy_event.remove(context.engine, "before_cursor_execute", record_statement)
    assert result["progress"]["status"] == ("running" if active_state else "idle")
    assert result["progress"]["workflowSteps"] == before["research_workflow_steps"]
    assert len(requests) == 1
    assert requests[0][0] == paper_runtime._runtime_upstream_url(
        context.workspace.id, f"sessions/{context.session_id}"
    )
    assert not set(statements).intersection({"INSERT", "UPDATE", "DELETE"})
    assert payload(context) == before


def test_idle_or_completed_steps_alone_do_not_prove_success(progress_runtime):
    context = progress_runtime
    result = paper_runtime._observed_runtime_progress(
        coordinator.load_progress_snapshot(context.db, context.workspace),
        {"sessionId": context.session_id, "hasMessages": True, "isProcessing": False},
    )
    assert result["status"] == "interrupted"


def test_equal_successive_outcomes_still_advance_native_ordering(progress_runtime):
    """A second idle outcome must supersede any delayed failure between the turns."""
    context = progress_runtime
    notify(context, terminal(context))
    newest = terminal(context, seq=110, timestamp=(BASE + timedelta(minutes=4)).isoformat())
    notify(context, newest)
    saved = payload(context)
    assert saved["research_progress"]["sequence"] == 9
    assert saved["research_progress_events"][-1]["terminal"]["turn_id"] == newest["turn_id"]
    notify(
        context,
        terminal(context, "failed", seq=105, timestamp=(BASE + timedelta(minutes=3)).isoformat()),
    )
    assert payload(context) == saved


def test_terminal_without_old_progress_creates_no_workflow_steps(progress_runtime):
    """Execution evidence is useful even when no browser ever uploaded progress."""
    context = progress_runtime
    context.run.request_payload = {"auto_workflow": True, "native_runtime": "agent_bridge"}
    context.db.add(context.run)
    context.db.commit()
    notify(context, terminal(context))
    saved = payload(context)
    assert saved["research_progress"]["status"] == "idle"
    assert saved["research_progress"]["sequence"] == 1
    assert not saved.get("research_workflow_steps")


def test_legacy_unsequenced_callback_only_keeps_existing_step_settlement(progress_runtime):
    """Old integrations may settle an unfinished step but cannot invent a receipt."""
    context = progress_runtime
    saved = payload(context)
    saved["research_workflow_steps"][-1].update(status="running")
    context.run.request_payload = saved
    context.db.add(context.run)
    context.db.commit()
    frame = terminal(context)
    frame.pop("seq")
    frame.pop("session_id")
    frame.pop("type")
    notify(context, frame)
    after = payload(context)
    assert after["research_workflow_steps"][-1]["status"] == "interrupted"
    assert after["research_progress_events"] == saved["research_progress_events"]
    assert after["research_progress"] == saved["research_progress"]


def test_receipt_persistence_failure_is_retryable_even_when_steps_are_completed(
    progress_runtime, monkeypatch
):
    context = progress_runtime

    def fail_commit(_db):
        raise SQLAlchemyError("Isolated commit failure")

    monkeypatch.setattr(paper_runtime.Session, "commit", fail_commit)
    with pytest.raises(HTTPException) as rejected:
        notify(context, terminal(context))
    assert rejected.value.status_code == 503


def test_backfill_uses_real_committed_bridge_metadata_and_is_validation_only_by_default(
    progress_runtime, monkeypatch, tmp_path
):
    """An old acknowledged outcome can be replayed without changing native state."""
    context = progress_runtime
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[4] / "docker" / "paper-agent"))
    from agent_bridge_store import BridgeStore

    store = BridgeStore(tmp_path / "native.sqlite3")
    store.ensure_session(context.session_id)
    turn_id = str(uuid.uuid4())
    store.accept(context.session_id, turn_id, "Synthetic saved turn")
    frame = store.finish(context.session_id, turn_id)
    turn = store.turn(turn_id)
    evidence = {
        key: turn[key] for key in ("id", "session_id", "state", "started_at", "finished_at")
    }
    with store.connect() as db:
        native_before = list(db.iterdump())
        row = db.execute("SELECT seq,payload FROM events WHERE seq=?", (frame["seq"],)).fetchone()
        exact_event = {**json.loads(row["payload"]), "seq": row["seq"]}
    backend_before = payload(context)
    plan = paper_runtime.backfill_confirmed_agent_turn_end(
        context.workspace.id, context.session_id, turn=evidence, terminal_event=exact_event
    )
    assert plan["mode"] == "dry_run"
    assert payload(context) == backend_before
    result = paper_runtime.backfill_confirmed_agent_turn_end(
        context.workspace.id,
        context.session_id,
        turn=evidence,
        terminal_event=exact_event,
        apply=True,
    )
    assert result["recorded"] is True
    assert payload(context)["research_progress"]["status"] == "idle"
    saved = payload(context)
    paper_runtime.backfill_confirmed_agent_turn_end(
        context.workspace.id,
        context.session_id,
        turn=evidence,
        terminal_event=exact_event,
        apply=True,
    )
    assert payload(context) == saved
    with store.connect() as db:
        assert list(db.iterdump()) == native_before


@pytest.mark.parametrize(
    "mismatch", ["id", "session_id", "state", "finished_at", "started_at", "event_session"]
)
def test_backfill_refuses_mismatched_independent_terminal_evidence(progress_runtime, mismatch):
    context = progress_runtime
    frame = terminal(context)
    turn = {
        "id": frame["turn_id"],
        "session_id": context.session_id,
        "state": "completed",
        "started_at": BASE.isoformat(),
        "finished_at": frame["timestamp"],
    }
    if mismatch in {"id", "session_id", "state"}:
        turn[mismatch] = "different"
    elif mismatch in {"started_at", "finished_at"}:
        turn[mismatch] = (BASE + timedelta(minutes=4)).isoformat()
    else:
        frame["session_id"] = "foreign"
    before = payload(context)
    with pytest.raises(ValueError):
        paper_runtime.backfill_confirmed_agent_turn_end(
            context.workspace.id, context.session_id, turn=turn, terminal_event=frame, apply=True
        )
    assert payload(context) == before
