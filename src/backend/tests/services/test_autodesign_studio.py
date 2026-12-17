"""Verify design-to-analysis publication, version scoping and the child handoff."""

import uuid

import pytest
from fastapi import HTTPException
from sqlmodel import select

from app import models
from app.api.llm4ad.autodesign import operate
from app.schemas.autodesign import AutoDesignOperationRequest, AutoDesignSessionCreate
from app.services import autodesign_service as design
from app.services.autodesign_journal import read_journal
from tests.services.test_autodesign_service import child_from_result
from tests.services.test_autodesign_service import config as config
from tests.services.test_autodesign_service import entries as entries
from tests.services.test_autodesign_service import environment as environment
from tests.services.test_autodesign_service import make_task as make_task


def _send(env, session, **args):
    return operate(
        session.id,
        AutoDesignOperationRequest(operation="record_artifact", task_id=session.task_id, arguments=args),
        env.db,
        env.user,
    )


def _context(env, session):
    return design.get_context(env.db, env.user, session.id)


def test_build_publications_and_journal(environment):
    """Keep linked artifacts out of the task package and reject lost updates."""
    env = environment
    session = design.create_session(env.db, env.user, AutoDesignSessionCreate(title="Solver"))
    base = _context(env, session).studio_revision
    brief = {"kind": "design_brief", "content": {"objective": "Minimize duration", "metrics": "seconds"}}
    result = _send(env, session, base_revision=base, **brief)
    assert result["studio_revision"] != base
    with pytest.raises(HTTPException) as error:
        _send(env, session, base_revision=base, **brief)
    assert error.value.status_code == 409
    nodes = [{"id": "solve", "title": "Solve", "description": "Route assignment"}]
    _send(env, session, base_revision=result["studio_revision"], kind="design_graph", content=nodes)
    ctx = _context(env, session)
    assert ctx.studio["design_brief"]["metrics"] == "seconds"
    assert ctx.studio["design_graph"] == [{**nodes[0], "paths": [], "depends_on": []}]
    assert not ctx.task
    actual = read_journal(env.db, env.user, workspace_id=session.id)
    assert [event["kind"] for event in actual["events"]] == ["brief", "graph"]
    with pytest.raises(HTTPException):
        design.get_context(env.db, env.other, session.id)


@pytest.mark.parametrize(
    "invalid",
    [
        {"paths": ["../secret"]},
        {"paths": ["solver/missing.py"]},
        {"depends_on": ["unknown"]},
        {"depends_on": ["solve"]},
    ],
)
def test_unverified_graph(environment, invalid):
    """Retain the previous workspace when an artifact is invalid."""
    session = design.create_session(environment.db, environment.user, AutoDesignSessionCreate(title="Solver"))
    base = _context(environment, session).studio_revision
    with pytest.raises(HTTPException):
        _send(
            environment,
            session,
            base_revision=base,
            kind="design_graph",
            content=[{"id": "solve", "title": "Solver", "description": "Solver", **invalid}],
        )
    assert _context(environment, session).studio_revision == base


def test_only_confirmed_suggestions_reach_new_child(environment, make_task):
    """Persist verified evidence and copy only the approved configuration changes."""
    env = environment
    task = make_task()
    original = task.input_args
    session = design.resolve_task_session(env.db, env.user, task.id)
    base = _context(env, session).studio_revision
    finding = {
        "id": "cost",
        "title": "Cost",
        "detail": "Inspect evaluator settings",
        "evidence": [{"area": "input", "path": "config.yaml", "start_line": 1, "end_line": 2}],
    }
    result = _send(env, session, base_revision=base, kind="analysis_finding", content=finding)
    assert _context(env, session).studio["analysis_findings"][0]["evidence"][0]["revision"]
    items = [
        {
            "id": "more",
            "title": "Generations",
            "detail": "Run longer",
            "config_patch": {"evolution": {"max_generations": 11}},
        },
        {
            "id": "other",
            "title": "Different",
            "detail": "Unselected",
            "config_patch": {"evolution": {"max_generations": 12}},
        },
    ]
    plan = _send(env, session, base_revision=result["studio_revision"], kind="optimization_plan", content=items)

    def apply(revision, ids):
        return operate(
            session.id,
            AutoDesignOperationRequest(
                operation="optimize",
                task_id=task.id,
                arguments={"ids": ids, "base_revision": revision, "seed": "input"},
            ),
            env.db,
            env.user,
        )

    for rev, ids in (
        (base, ["more"]),
        (plan["studio_revision"], ["unknown"]),
        (plan["studio_revision"], ["more", "other"]),
    ):
        with pytest.raises(HTTPException) as error:
            apply(rev, ids)
        assert error.value.status_code == 409
    assert len(env.db.exec(select(models.Task)).all()) == 1
    created = apply(plan["studio_revision"], ["more"])
    child = child_from_result(env, created)
    assert child.status == models.TaskStatus.UNINITIALIZED and not child.celery_task_id
    assert child.input_args["evolution"]["max_generations"] == 11
    assert task.input_args == original and task.active_child_id == task.id
    assert not created.get("handoff_unavailable")
    next_session = design.resolve_task_session(env.db, env.user, child.id)
    changes = _context(env, next_session).studio["selected_changes"]
    assert [change["id"] for change in changes] == ["more"]
    assert not _context(env, session).studio["selected_changes"]
    assert not design.get_context(env.db, env.user, session.id, child.id).studio


def test_wrong_version_cannot_publish(environment, make_task):
    """Reject even syntactically valid updates for a different task."""
    task = make_task()
    session = design.resolve_task_session(environment.db, environment.user, task.id)
    with pytest.raises(HTTPException) as error:
        operate(
            session.id,
            AutoDesignOperationRequest(operation="record_artifact", task_id=uuid.uuid4()),
            environment.db,
            environment.user,
        )
    assert error.value.status_code == 409


def test_history_filter_never_reveals_private_details():
    """Keep ordinary content and exclude reasoning and common credential formats."""
    page = design.build_history_page(
        {
            "data": {
                "messages": [
                    {"id": "a", "role": "assistant", "kind": "thinking", "content": "private"},
                    {"id": "b", "role": "assistant", "kind": "text", "content": "Basic solution", "turn_id": "turn", "ordinal": 0},
                    {"id": "c", "kind": "tool", "tool_name": "Read", "content": "token=abcdefghijklmnopqrstuvwxyz"},
                ]
            }
        },
        0,
    )
    assert len(page.messages) == 2
    assert page.messages[0].content == "Basic solution"
    assert page.messages[0].ordinal == 0 and page.messages[0].turn_id == "turn"
    assert "abcdefgh" not in page.messages[1].output
