"""Verify AutoDesign session persistence and build history."""

import uuid
from types import SimpleNamespace

import httpx
import pytest
from sqlmodel import Session

from app import models
from app.api.llm4ad import autodesign
from app.core.config import settings
from app.core.db import engine
from app.schemas.autodesign import AutoDesignSessionCreate
from app.services import autodesign_service
from tests.utils.user import create_random_user


@pytest.mark.skipif(engine.dialect.name != "postgresql", reason="Requires PostgreSQL foreign key enforcement")
def test_create_session_persists_workspace_and_association(monkeypatch, tmp_path):
    """Create both records without relying on SQLite's disabled foreign keys."""
    monkeypatch.setattr(settings, "DOCKER_PROJECT_HOME", str(tmp_path))
    with Session(engine) as db:
        user = create_random_user(db)
        result = autodesign_service.create_session(db, user, AutoDesignSessionCreate(title="Description-only design"))
        workspace_id, user_id = result.id, user.id
    with Session(engine) as db:
        workspace = db.get(models.PaperWorkspace, workspace_id)
        association = db.get(models.AutoDesignSession, workspace_id)
        assert workspace is not None
        assert workspace.user_id == user_id
        assert workspace.mode == "autodesign"
        assert association is not None
        assert association.task_id is None


@pytest.mark.asyncio
async def test_build_history_keeps_actions_and_paginates_over_upstream_rows(monkeypatch):
    """Keep readable replies and paired actions in the original order."""
    workspace_id = uuid.uuid4()
    run = SimpleNamespace(workspace_id=workspace_id, session_id=f"{workspace_id.hex}-autodesign")
    monkeypatch.setattr(autodesign.task_service, "get_task_with_auth", lambda *_: object())
    monkeypatch.setattr(autodesign.service, "find_build_run", lambda *_: run)

    rows = [
        {"id": "blank", "kind": "text", "role": "assistant", "content": " "},
        {"id": "newlines", "kind": "text", "role": "assistant", "content": "\n\t\u00a0"},
        {"id": "code", "kind": "text", "role": "assistant", "content": "    result = 1\n"},
        {
            "id": "edit",
            "kind": "tool_use",
            "toolName": "Edit",
            "toolInput": {"file_path": "main.py", "old_string": "return 1", "new_string": "return 2"},
            "toolResult": {"content": "Permission denied", "isError": True},
        },
        {
            "id": "subagent",
            "kind": "tool_use",
            "toolName": "Agent",
            "toolInput": {"api_key": "do-not-export"},
            "subagentTools": [
                {"kind": "thinking", "content": "Private"},
                {
                    "kind": "tool", "toolName": "Read", "toolInput": {"file_path": "main.py"},
                    "toolResult": {"content": "return 1", "isError": False},
                },
            ],
        },
        {"id": "error", "kind": "error", "content": "Request failed"},
        {"id": "question", "kind": "text", "role": "user", "content": "Can you explain?"},
        {"id": "attachment", "kind": "text", "role": "user", "content": "", "files": [{"name": "notes.md"}]},
    ]

    def respond(request: httpx.Request) -> httpx.Response:
        """Return a healthy runtime and its requested page."""
        if request.url.path.endswith("/health"):
            return httpx.Response(200)
        assert request.url.params["offset"] == "10"
        return httpx.Response(200, json={"data": {"messages": rows, "hasMore": True}})

    client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(autodesign.httpx, "AsyncClient", lambda **_: client)
    page = await autodesign.get_task_build_history(uuid.uuid4(), None, None, offset=10)

    assert [message.id for message in page.messages] == ["code", "edit", "subagent", "error", "question", "attachment"]
    code, edit, subagent, error, _, attachment = page.model_dump()["messages"]
    assert code["content"] == "    result = 1\n"
    assert edit["input"] == rows[3]["toolInput"]
    assert edit["output"] == "Permission denied"
    assert edit["failed"] is True
    assert subagent["input"]["api_key"] == "[redacted]"
    assert subagent["output"] is None
    assert [(item["name"], item["output"]) for item in subagent["activity"]] == [("Read", "return 1")]
    assert error["kind"] == "error"
    assert attachment["attachments"] == ["notes.md"]
    assert page.next_offset == 10 + len(rows)
