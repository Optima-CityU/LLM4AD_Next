"""Exact author reviews and approval guards for visible native finalization."""

import copy
import uuid
from contextlib import nullcontext
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlmodel import Session, create_engine

from app import models
from app.schemas.paper_finalization import ChapterReviewUpdate
from app.schemas.paper_rendering import PaperRenderCheck, PaperRenderResponse, PaperRenderValidation
from app.services import paper_finalization as service
from app.services import paper_proposal, paper_rendering, paper_service, paper_templates


@pytest.fixture
def document(monkeypatch, tmp_path):
    """Use real ownership and row storage with immutable in-memory source files."""
    engine = create_engine("sqlite://")
    models.PaperWorkspace.__table__.create(engine)
    models.PaperSourceVersion.__table__.create(engine)
    entries = dict(paper_proposal.default_sectioned_proposal("A real author title", None))
    for _chapter, title, path in paper_proposal.PROPOSAL_CHAPTERS:
        entries[path] = f"# {title}\n\nExact authored content for {path}.\n".encode()
    entries.update(paper_templates.default_template_entries("A real author title"))
    for name, data in entries.items():
        path = tmp_path / "source" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    monkeypatch.setattr(paper_service, "paper_workspace_root", lambda *_args: tmp_path)
    monkeypatch.setattr(paper_service, "_source_entries", lambda _source: list(entries.items()))
    result = SimpleNamespace(value=None)
    monkeypatch.setattr(
        paper_rendering, "get_source_version_render", lambda *_args, **_kw: result.value
    )
    user = SimpleNamespace(id=uuid.uuid4())
    with Session(engine) as db:
        workspace = models.PaperWorkspace(
            user_id=user.id,
            title="Actual title",
            mode="proposal",
            proposal_entry_path=paper_proposal.DEFAULT_PROPOSAL_ENTRY,
        )
        db.add(workspace)
        db.flush()
        source = models.PaperSourceVersion(
            workspace_id=workspace.id,
            version=1,
            source_kind="source_bundle",
            filename="source.zip",
            object_key="source-1",
            content_hash="a" * 64,
            content_size=1,
            manifest=list(entries),
        )
        db.add(source)
        db.flush()
        workspace.active_source_version_id = source.id
        db.add(workspace)
        db.commit()
        yield SimpleNamespace(
            db=db, user=user, workspace=workspace, source=source, entries=entries, result=result
        )


def acknowledge(document, chapter_path=None, **changes):
    """Perform the same guarded action as the owner's chapter review button."""
    context = service.get_context(document.db, document.user, document.workspace.id)
    chapter = next(
        (item for item in context.chapters if item.path == chapter_path), context.chapters[0]
    )
    values = {
        "expected_source_version_id": context.source_version_id,
        "expected_source_hash": context.source_hash,
        "path": chapter.path,
        "content_hash": chapter.content_hash,
        "reviewed": True,
    }
    values.update(changes)
    return service.review_chapter(
        document.db, document.user, document.workspace.id, ChapterReviewUpdate(**values)
    )


def test_reading_context_never_acknowledges_a_chapter(document):
    """Opening and refreshing finalization cannot fabricate author review."""
    context = service.get_context(document.db, document.user, document.workspace.id)
    assert len(context.chapters) == 9 and not any(item.reviewed for item in context.chapters)
    assert context.template_selected and not context.confirmed
    assert service.get_context(document.db, document.user, document.workspace.id) == context
    assert document.workspace.rebuttal_context == {}


def test_chapter_reviews_survive_template_only_revisions_but_not_changed_text(document):
    """A review binds chapter bytes rather than the whole source archive version."""
    before = copy.deepcopy(document.entries)
    first = acknowledge(document)
    assert first.chapters[0].reviewed and first.chapters[0].reviewed_at
    document.source.content_hash = "b" * 64
    document.entries["proposal-layout.json"] += b"\n"
    document.db.add(document.source)
    document.db.commit()
    assert (
        service.get_context(document.db, document.user, document.workspace.id).chapters[0].reviewed
    )
    document.entries[first.chapters[0].path] += b"A substantive new paragraph.\n"
    assert (
        not service.get_context(document.db, document.user, document.workspace.id)
        .chapters[0]
        .reviewed
    )
    assert before[first.chapters[1].path] == document.entries[first.chapters[1].path]


@pytest.mark.parametrize(
    "field,value",
    [
        ("expected_source_hash", "b" * 64),
        ("expected_source_version_id", uuid.uuid4()),
        ("content_hash", "c" * 64),
        ("path", "../other.md"),
    ],
)
def test_stale_or_foreign_review_never_writes(document, field, value):
    """Reject stale source, changed text and paths outside the saved chapter list."""
    with pytest.raises(HTTPException) as error:
        acknowledge(document, **{field: value})
    assert error.value.status_code == 409
    assert document.workspace.rebuttal_context == {}


def test_owner_checked_before_reading_source(document, monkeypatch):
    """An unowned workspace cannot leak source or review metadata."""
    monkeypatch.setattr(
        paper_service, "_source_entries", lambda *_args: pytest.fail("Read foreign source")
    )
    with pytest.raises(HTTPException) as error:
        service.get_context(document.db, SimpleNamespace(id=uuid.uuid4()), document.workspace.id)
    assert error.value.status_code == 404


def test_explicit_unreview_keeps_source_and_other_metadata(document):
    """Author review actions affect metadata only and can be undone explicitly."""
    original = copy.deepcopy(document.entries)
    document.workspace.rebuttal_context = {"other_feature": {"kept": True}}
    document.db.add(document.workspace)
    document.db.commit()
    acknowledge(document)
    result = acknowledge(document, reviewed=False)
    assert not result.chapters[0].reviewed
    assert document.workspace.rebuttal_context["other_feature"] == {"kept": True}
    assert document.entries == original and document.source.content_hash == "a" * 64


@pytest.mark.parametrize(
    "change",
    [
        {"approved": False},
        {"state": "pending"},
        {"turn_id": "other-turn"},
        {"source_version_id": "other-source"},
        {"build_id": "other-build"},
        {"active_state": "cancelling"},
    ],
)
def test_final_confirmation_requires_exact_real_user_permission(change):
    """A model cannot approve another build or reuse another turn's card."""
    source_id = uuid.uuid4()
    interaction = {
        "tool_name": service.CONFIRM_TOOL,
        "turn_id": "active",
        "state": "answered",
        "answer": {"approved": True},
        "input": {
            "source_version_id": str(source_id),
            "expected_source_hash": "hash",
            "build_id": "build",
        },
    }
    snapshot = {
        "active_turn": {"id": "active", "state": "running"},
        "messages": [{"interaction": interaction}],
    }
    assert service.approval_matches(snapshot, source_id, "hash", "build")
    if "approved" in change:
        interaction["answer"]["approved"] = change["approved"]
    elif "active_state" in change:
        snapshot["active_turn"]["state"] = change["active_state"]
    elif "source_version_id" in change or "build_id" in change:
        interaction["input"].update(change)
    else:
        interaction.update(change)
    assert not service.approval_matches(snapshot, source_id, "hash", "build")


def test_failed_confirmation_reports_review_and_pdf_blockers_without_source_text(document):
    """Report independent blockers without returning authored prose or approving a build."""
    context = acknowledge(document)
    result = PaperRenderResponse(
        status="failed",
        source_version_id=context.source_version_id,
        source_hash=context.source_hash,
        entry_path=context.entry_paths[0],
        build_id="c" * 64,
        is_current_build=True,
        validation=PaperRenderValidation(
            status="failed",
            page_count=18,
            checked_pages=18,
            checks=[
                PaperRenderCheck(code=code, severity="error", message="Private source excerpt")
                for code in ("missing_heading", "missing_glyph", "missing_heading")
            ],
        ),
    )
    document.result.value = result
    args = (
        document.db,
        document.user,
        document.workspace.id,
        context.source_version_id,
        context.source_hash,
    )
    with pytest.raises(HTTPException) as failed:
        service.confirm_build(*args, result.build_id, acknowledge_warnings=True)
    assert failed.value.status_code == 409
    assert "8 of 9" in failed.value.detail
    assert "missing_glyph" in failed.value.detail and "font" in failed.value.detail
    assert failed.value.detail.count("missing_heading") == 1
    assert "Private source excerpt" not in failed.value.detail
    with pytest.raises(HTTPException) as stale:
        service.confirm_build(*args, "d" * 64)
    assert stale.value.status_code == 409 and "build has changed" in stale.value.detail
    assert "missing_glyph" not in stale.value.detail
    assert not result.confirmed
    assert "confirmation" not in document.workspace.rebuttal_context["_paper_finalization"]


def test_confirmation_requires_all_chapters_and_every_pdf_page(document, monkeypatch):
    """Compiler success cannot bypass manuscript reviews or incomplete PDF checks."""
    context = service.get_context(document.db, document.user, document.workspace.id)
    result = PaperRenderResponse(
        status="ready",
        source_version_id=document.source.id,
        source_hash=document.source.content_hash,
        entry_path=context.entry_paths[0],
        entry_paths=context.entry_paths,
        build_id="c" * 64,
        pdf_url="/checked.pdf",
        confirmation_required=True,
        is_current_build=True,
        validation=PaperRenderValidation(status="passed", page_count=4, checked_pages=4),
    )
    document.result.value = result
    with pytest.raises(HTTPException) as unreviewed:
        service.confirm_build(
            document.db,
            document.user,
            document.workspace.id,
            document.source.id,
            document.source.content_hash,
            result.build_id,
        )
    assert "9 of 9" in unreviewed.value.detail
    for chapter in context.chapters:
        acknowledge(document, chapter.path)
    result.validation.checked_pages = 3
    with pytest.raises(HTTPException) as incomplete:
        service.confirm_build(
            document.db,
            document.user,
            document.workspace.id,
            document.source.id,
            document.source.content_hash,
            result.build_id,
        )
    assert "3 of 4" in incomplete.value.detail
    result.validation.checked_pages = 4
    result.validation.checks.append(
        PaperRenderCheck(code="compiler_warning", severity="warning", message="Review layout.")
    )
    with pytest.raises(HTTPException) as warning:
        service.confirm_build(
            document.db,
            document.user,
            document.workspace.id,
            document.source.id,
            document.source.content_hash,
            result.build_id,
        )
    assert warning.value.status_code == 409 and "acknowledge" in warning.value.detail
    original = copy.deepcopy(document.entries)
    stored = {}
    monkeypatch.setattr(
        paper_service,
        "_storage",
        lambda: SimpleNamespace(upload=lambda key, content, **_kw: stored.update({key: content})),
    )
    monkeypatch.setattr(
        paper_rendering, "_stored_render", lambda *_args: result.model_copy(deep=True)
    )
    monkeypatch.setattr(paper_rendering, "_remember_render", lambda *_args: None)
    monkeypatch.setattr(paper_rendering, "_register_export", lambda *_args: None)
    confirmed = service.confirm_build(
        document.db,
        document.user,
        document.workspace.id,
        document.source.id,
        document.source.content_hash,
        result.build_id,
        acknowledge_warnings=True,
    )
    assert confirmed.confirmed and confirmed.result.confirmed
    assert document.entries == original and stored
    document.entries[context.entry_paths[0]] += b"changed\n"
    assert not service.get_context(document.db, document.user, document.workspace.id).confirmed


def test_warning_consent_cannot_be_added_after_the_user_permission_card():
    """The approved card includes retained warning consent as well as build identity."""
    source = uuid.uuid4()
    snapshot = {
        "active_turn": {"id": "turn", "state": "running"},
        "messages": [
            {
                "interaction": {
                    "tool_name": service.CONFIRM_TOOL,
                    "turn_id": "turn",
                    "state": "answered",
                    "answer": {"approved": True},
                    "input": {
                        "source_version_id": str(source),
                        "expected_source_hash": "hash",
                        "build_id": "build",
                    },
                }
            }
        ],
    }
    assert not service.approval_matches(
        snapshot, source, "hash", "build", acknowledge_warnings=True
    )
    snapshot["messages"][0]["interaction"]["input"]["acknowledge_warnings"] = True
    assert service.approval_matches(snapshot, source, "hash", "build", acknowledge_warnings=True)


def test_runtime_finalization_token_and_owner_run_are_checked_before_execution(
    document, monkeypatch
):
    """Private tools cannot switch workspace or execute without an active native owner."""
    from fastapi import Request

    from app.api.llm4ad import paper_finalization as api
    from app.schemas.paper_finalization import FinalizationToolRequest

    models.PaperAgentRun.__table__.create(document.db.get_bind())
    models.User.__table__.create(document.db.get_bind())
    document.db.add(
        models.User(
            id=document.user.id, email="finalization@example.invalid", hashed_password="unused"
        )
    )
    run = models.PaperAgentRun(
        workspace_id=document.workspace.id,
        run_kind="research_workflow",
        session_id="native-owner",
        status="running",
        request_payload={"auto_workflow": True, "native_runtime": "agent_bridge"},
    )
    document.db.add(run)
    document.db.commit()
    monkeypatch.setattr(api, "Session", lambda _engine: nullcontext(document.db))
    monkeypatch.setattr(
        api,
        "_snapshot",
        lambda *_args, **_kwargs: pytest.fail("Read conversation before authorization"),
    )
    body = FinalizationToolRequest(
        workspace_id=document.workspace.id, run_id=run.id, operation="context"
    )
    request = Request({"type": "http", "headers": []})
    with pytest.raises(HTTPException) as error:
        api.operate_finalization(body, request)
    assert error.value.status_code == 401
    token = api.paper_workspace_runtime_token(document.workspace.id)
    request = Request({"type": "http", "headers": [(b"x-llm4ad-runtime-token", token.encode())]})
    context = api.operate_finalization(body, request)
    assert context["adapter_path"].endswith(f"/{document.source.id}/layout.typ")
    assert context["adapter_state"] == "not_created"
    assert "create it directly" in context["adapter_instructions"]
    assert "missing_glyph" in context["adapter_instructions"]
    assert "explicit author review" in context["adapter_instructions"]
    adapter = (
        paper_service.paper_workspace_root(document.user.id, document.workspace.id)
        / ".research/drafts/typesetting"
        / str(document.source.id)
        / "layout.typ"
    )
    adapter.parent.mkdir(parents=True)
    adapter.write_text("#set text(size: 11pt)\n")
    assert api.operate_finalization(body, request)["adapter_state"] == "present"
    body.operation = "confirm"
    body.source_version_id = document.source.id
    body.expected_source_hash = document.source.content_hash
    body.build_id = "c" * 64
    monkeypatch.setattr(
        api,
        "_snapshot",
        lambda *_args, **_kwargs: {
            "active_turn": {"id": "active", "state": "running"},
            "messages": [],
        },
    )
    with pytest.raises(HTTPException) as error:
        api.operate_finalization(body, request)
    assert error.value.status_code == 403
    run.workspace_id = uuid.uuid4()
    document.db.add(run)
    document.db.commit()
    with pytest.raises(HTTPException) as error:
        api.operate_finalization(body, request)
    assert error.value.status_code == 404


@pytest.mark.asyncio
async def test_old_hidden_model_start_is_rejected_before_any_model_or_worker(document, monkeypatch):
    """Keep historical jobs readable while new model adaptation stays in native chat."""
    from fastapi import Request

    from app.api.llm4ad import paper_layout as api
    from app.schemas.paper_layout import LayoutJobCreate

    async def forbidden(*_args, **_kwargs):
        pytest.fail("The retired hidden model path started work")

    monkeypatch.setattr(api.paper_layout, "create_job", forbidden)
    body = LayoutJobCreate(
        job_id=uuid.uuid4(),
        expected_source_hash=document.source.content_hash,
        entry_paths=[paper_proposal.DEFAULT_PROPOSAL_ENTRY],
    )
    with pytest.raises(HTTPException) as error:
        await api.create_layout_job(
            document.source.id,
            body,
            document.db,
            document.user,
            "",
            Request({"type": "http", "headers": []}),
        )
    assert (
        error.value.status_code == 409 and error.value.detail["code"] == "USE_NATIVE_FINALIZATION"
    )
    assert document.workspace.rebuttal_context == {}
