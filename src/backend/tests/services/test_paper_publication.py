"""End-to-end persistence checks for the lightweight research publication tool."""

from __future__ import annotations

import io
import json
import uuid
import zipfile

import pytest
from fastapi import FastAPI, HTTPException, UploadFile
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlmodel import Session, create_engine

from app import models
from app.schemas.paper import PaperSourceFileUpdateRequest, PaperSourcePathDeleteRequest, PaperWorkspaceCreate
from app.schemas.paper_publication import ResearchRevisionPublication
from app.services import paper_publication, paper_revision_history, paper_service


class MemoryStorage:
    """Store original source bytes and complete revisions without network access."""

    def __init__(self):
        self.objects = {}

    def upload(self, key, data, **_kwargs):
        self.objects[key] = data.read() if hasattr(data, "read") else data

    def download(self, key, **_kwargs):
        return self.objects[key]

    def delete(self, key, **_kwargs):
        self.objects.pop(key, None)


@pytest.fixture
def publication(tmp_path, monkeypatch):
    """Provide production persistence helpers with isolated SQL and object storage."""
    engine = create_engine(f"sqlite:///{tmp_path / 'publication.sqlite'}")
    tables = [
        models.User,
        models.PaperWorkspace,
        models.PaperSourceVersion,
        models.PaperReview,
        models.PaperEvaluationMetric,
        models.PaperBoundarySnapshot,
        models.PaperOptimizationTarget,
        models.PaperRevisionCandidate,
        models.PaperAgentRun,
    ]
    models.PaperWorkspace.metadata.create_all(engine, tables=[model.__table__ for model in tables])
    storage = MemoryStorage()
    monkeypatch.setattr(paper_service, "_storage", lambda: storage)
    monkeypatch.setattr(paper_service.settings, "DOCKER_PROJECT_HOME", str(tmp_path))
    user = models.User(email="publication@example.com", hashed_password="unused")
    with Session(engine) as db:
        db.add(user)
        db.commit()
        yield db, user, storage
    engine.dispose()


def setup_workspace(publication, mode):
    """Start a real native conversation against one initial document."""
    db, user, _storage = publication
    workspace = paper_service.create_workspace(db, user, PaperWorkspaceCreate(title="Research", mode=mode))
    if workspace.active_source_version_id is None:
        paper_service._create_source_version(
            db, workspace, [("paper.md", b"Author paper")], change_summary="Uploaded paper"
        )
    run = models.PaperAgentRun(
        workspace_id=workspace.id,
        source_version_id=workspace.active_source_version_id,
        run_kind="research_workflow",
        session_id="native-session",
        request_payload={"native_runtime": "cloudcli", "auto_workflow": True},
    )
    db.add(run)
    db.commit()
    return workspace, run


def request_for(db, workspace, artifact=None):
    """Pin a new logical revision to the complete content currently visible."""
    return ResearchRevisionPublication(
        summary="Current research revision",
        idempotency_key=uuid.uuid4().hex,
        base_revision=paper_revision_history.current_state_hash(db, workspace),
        artifact=artifact,
    )


def test_publish_detects_all_files_without_stage_or_source_paths(publication):
    """A single agent can integrate many chapters without the old six-422 loop."""
    db, _user, storage = publication
    workspace, run = setup_workspace(publication, "proposal")
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    request = request_for(db, workspace)
    root = paper_service.paper_workspace_source_dir(workspace.user_id, workspace.id)
    (root / "proposal.md").write_text("# A complete draft\n\n$\\operatorname{GP}(x)$", encoding="utf-8")
    (root / "sections").mkdir(exist_ok=True)
    for index in range(15):
        (root / "sections" / f"{index}.md").write_text(f"## Chapter {index}\nDraft.", encoding="utf-8")
    result = paper_publication.publish_revision(db, workspace, run, request)
    assert result["success"] and result["source_committed"]
    current = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    assert current.id != source.id
    assert len([path for path in current.manifest if path.startswith("sections/")]) >= 15
    assert b"\\operatorname{GP}" in dict(paper_service._source_entries(current))["proposal.md"]
    assert source.object_key in storage.objects


def writing_log(*entries):
    """Encode supplied records without normalizing field values."""
    return json.dumps({"schemaVersion": 1, "entries": entries}, ensure_ascii=False).encode()


def checkpoint(identity):
    """Make a minimal canonical writing log event."""
    return {"id": identity, "kind": "checkpoint", "title": "Draft saved"}


def test_proposal_appends_to_saved_log_and_rejects_stale_revision(publication):
    """Publish with the source revision and retain order and recorded values exactly."""
    db, user, storage = publication
    workspace, run = setup_workspace(publication, "proposal")
    original = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    root = paper_service.paper_workspace_source_dir(user.id, workspace.id)
    stale = request_for(db, workspace)
    first = {**checkpoint("save-1"), "recordedAt": "  After Tuesday's meeting  ", "evidence": ["Author notes", ""]}
    (root / "proposal-log.json").write_bytes(writing_log(first))
    assert paper_publication.publish_revision(db, workspace, run, request_for(db, workspace))["source_committed"]
    before = dict(storage.objects)
    with pytest.raises(HTTPException) as conflict:
        paper_publication.publish_revision(db, workspace, run, stale)
    assert conflict.value.status_code == 409
    assert storage.objects == before
    second = {"id": "author-1", "kind": "author_decision", "title": "Author selected the design"}
    (root / "proposal-log.json").write_bytes(writing_log(first, second))
    result = paper_publication.publish_revision(db, workspace, run, request_for(db, workspace))
    assert result["source_committed"] and not result["requires_author_approval"]
    ledger = paper_service.get_source_file(db, user, workspace.active_source_version_id, "proposal-log.json")
    assert json.loads(ledger.content) == {"schemaVersion": 1, "entries": [first, second]}
    assert json.loads(dict(paper_service._source_entries(original))["proposal-log.json"])["entries"] == []


@pytest.mark.parametrize(
    ("replacement", "error"),
    [
        (b"{", "valid UTF-8 JSON"),
        (b'{"schemaVersion":2,"entries":[]}', "schemaVersion: 1"),
        (b'{"schemaVersion":true,"entries":[]}', "schemaVersion: 1"),
        (writing_log({**checkpoint("save-1"), "id": "  "}), "id must be a nonblank string"),
        (writing_log({**checkpoint("save-1"), "title": "\t"}), "title must be a nonblank string"),
        (writing_log({**checkpoint("save-1"), "kind": "planned"}), "supported writing log event kind"),
        (writing_log({**checkpoint("save-1"), "recordedAt": None}), "recordedAt must be a nonblank string"),
        (writing_log({**checkpoint("save-1"), "openQuestions": [5]}), "openQuestions must be an array of strings"),
        (writing_log({**checkpoint("save-1"), "timestamp": "Today"}), "unknown fields: timestamp"),
        (writing_log(checkpoint("save-1"), checkpoint("save-1")), "duplicate event id"),
        (writing_log({**checkpoint("save-1"), "title": "Changed earlier event"}), "append-only"),
        (writing_log(checkpoint("save-2"), checkpoint("save-1")), "append-only"),
        (writing_log(), "append-only"),
        (None, "cannot be removed"),
    ],
)
def test_rejects_invalid_or_rewritten_proposal_logs(publication, replacement, error):
    """Reject malformed and non-append writes without leaking a revision or candidate."""
    db, user, storage = publication
    workspace, run = setup_workspace(publication, "proposal")
    root = paper_service.paper_workspace_source_dir(user.id, workspace.id)
    ledger = root / "proposal-log.json"
    ledger.write_bytes(writing_log(checkpoint("save-1")))
    paper_publication.publish_revision(db, workspace, run, request_for(db, workspace))
    active = workspace.active_source_version_id
    request = request_for(db, workspace)
    before = dict(storage.objects)
    if replacement is None:
        ledger.unlink()
    else:
        ledger.write_bytes(replacement)
    with pytest.raises(ValueError, match=error):
        paper_publication.publish_revision(db, workspace, run, request)
    assert workspace.active_source_version_id == active
    assert paper_revision_history.current_state_hash(db, workspace) == request.base_revision
    assert storage.objects == before


@pytest.mark.asyncio
async def test_generic_source_mutations_protect_only_the_proposal_root_log(publication):
    """Reject direct and archived replacements while leaving legacy and nested files ordinary."""
    db, user, _storage = publication
    workspace, _run = setup_workspace(publication, "proposal")
    version_id = workspace.active_source_version_id
    for path in ("proposal-log.json", "./proposal-log.json"):
        with pytest.raises(HTTPException) as edited:
            paper_service.update_source_file(
                db, user, version_id, PaperSourceFileUpdateRequest(path=path, content="{}")
            )
        assert edited.value.status_code == 409
        with pytest.raises(HTTPException) as deleted:
            paper_service.delete_source_path(db, user, version_id, PaperSourcePathDeleteRequest(path=path))
        assert deleted.value.status_code == 409
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("./proposal-log.json", writing_log(checkpoint("forbidden")))
        archive.writestr("notes.md", "A file that must not be saved either")
    for filename, content in [("proposal-log.json", b"{}"), ("bundle.zip", buffer.getvalue())]:
        with pytest.raises(HTTPException) as uploaded:
            await paper_service.upload_source_version(
                db, user, workspace.id, [UploadFile(io.BytesIO(content), filename=filename)]
            )
        assert uploaded.value.status_code == 409
    assert workspace.active_source_version_id == version_id

    for path in ("proposal-log.md", "nested/proposal-log.json"):
        source = await paper_service.upload_source_version(
            db, user, workspace.id, [UploadFile(io.BytesIO(b"original"), filename=path)]
        )
        edited_source = paper_service.update_source_file(
            db, user, source.id, PaperSourceFileUpdateRequest(path=path, content="Updated")
        )
        assert paper_service.get_source_file(db, user, edited_source.id, path).content == "Updated"
        deleted_source = paper_service.delete_source_path(
            db, user, edited_source.id, PaperSourcePathDeleteRequest(path=path)
        )
        assert path not in deleted_source.manifest
        assert "proposal-log.json" in deleted_source.manifest


def test_agent_archive_is_validated_as_part_of_proposed_source(publication):
    """An archived root log must not bypass validation when a legacy source lacks it."""
    db, user, _storage = publication
    workspace, run = setup_workspace(publication, "proposal")
    seeded = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    legacy = paper_service._create_source_version(
        db,
        workspace,
        [(workspace.proposal_entry_path, b"# Legacy proposal"), ("proposal-log.md", b"# Old log\r\n")],
        parent=seeded,
        change_summary="Construct old source",
    )
    root = paper_service.paper_workspace_source_dir(user.id, workspace.id)
    with zipfile.ZipFile(root / "bundle.zip", "w") as archive:
        archive.writestr("proposal-log.json", b"{}")
    with pytest.raises(ValueError, match="schemaVersion: 1"):
        paper_publication.publish_revision(db, workspace, run, request_for(db, workspace))
    assert workspace.active_source_version_id == legacy.id
    (root / "bundle.zip").unlink()
    (root / "proposal-log.json").write_bytes(writing_log(checkpoint("new-after-legacy")))
    assert paper_publication.publish_revision(db, workspace, run, request_for(db, workspace))["source_committed"]
    saved = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    assert dict(paper_service._source_entries(saved))["proposal-log.md"] == b"# Old log\r\n"
    assert "proposal-log.json" not in legacy.manifest


def test_rebuttal_uses_one_artifact_and_preserves_exact_submission(publication):
    """Do not require repeated strategy/draft/compliance bodies or a baseline gate."""
    db, _user, _storage = publication
    workspace, run = setup_workspace(publication, "manuscript")
    text = "Dear Reviewer,\n\n  Exact authored text.\n"
    result = paper_publication.publish_revision(
        db,
        workspace,
        run,
        request_for(
            db,
            workspace,
            {
                "type": "rebuttal",
                "rendered_text": text,
                "open_placeholders": ["Please provide the additional experiment."],
            },
        ),
    )
    assert result["success"]
    assert workspace.rebuttal_context["rendered"]["text"] == text
    assert "strategy" not in workspace.rebuttal_context
    assert "draft" not in workspace.rebuttal_context
    assert "compliance" not in workspace.rebuttal_context


def test_positive_reviewer_reply_does_not_require_an_invented_concern(publication):
    """Display a grounded acknowledgement without manufacturing a weakness ID."""
    db, _user, _storage = publication
    workspace, run = setup_workspace(publication, "manuscript")
    request = request_for(
        db,
        workspace,
        {
            "type": "rebuttal",
            "rendered_text": "Thank you for your assessment.",
            "entries": [
                {
                    "id": "acknowledgement",
                    "reviewer_id": "reviewer-id",
                    "label": "M",
                    "title": "Acknowledgement",
                    "response": "Thank you for your assessment.",
                    "concern_ids": [],
                    "evidence_status": "source_grounded",
                }
            ],
        },
    )
    assert paper_publication.publish_revision(db, workspace, run, request)["success"]
    assert workspace.rebuttal_entries[0]["concern_ids"] == []


def test_manual_output_edit_invalidates_old_generation_without_source_change(publication):
    """The old source-only guard must not overwrite a newer author reply."""
    db, _user, storage = publication
    workspace, run = setup_workspace(publication, "manuscript")
    original_source_id = workspace.active_source_version_id
    request = request_for(db, workspace, {"type": "ac_summary", "message": "Older generated message"})
    workspace.rebuttal_context = {"chair_message": "New author edit"}
    db.add(workspace)
    db.commit()
    objects = dict(storage.objects)
    with pytest.raises(HTTPException) as conflict:
        paper_publication.publish_revision(db, workspace, run, request)
    assert conflict.value.status_code == 409
    assert workspace.active_source_version_id == original_source_id
    assert workspace.chair_message == "New author edit"
    assert storage.objects == objects


def test_cancelled_conversation_cannot_publish(publication):
    """Late tool completion after stopping the assistant cannot mutate results."""
    db, _user, _storage = publication
    workspace, run = setup_workspace(publication, "manuscript")
    request = request_for(db, workspace, {"type": "ac_summary", "message": "Late result"})
    run.status = "cancelled"
    db.add(run)
    db.commit()
    with pytest.raises(HTTPException) as conflict:
        paper_publication.publish_revision(db, workspace, run, request)
    assert conflict.value.status_code == 409
    assert workspace.chair_message is None


def test_publication_schema_exposes_typos_instead_of_ignoring_fields():
    """Agent guesses such as written_files should produce an exact field error."""
    with pytest.raises(ValidationError) as invalid:
        ResearchRevisionPublication(
            summary="Draft",
            idempotency_key="one",
            base_revision="base",
            artifact={"type": "proposal", "written_files": ["proposal.md"]},
        )
    assert "written_files" in str(invalid.value)


def test_retry_is_durable_without_the_redis_response_cache(publication):
    """An uncertain response can be retried without creating a second revision."""
    db, _user, storage = publication
    workspace, run = setup_workspace(publication, "manuscript")
    request = request_for(db, workspace, {"type": "ac_summary", "message": "Exact message"})
    first = paper_publication.publish_revision(db, workspace, run, request)
    objects = dict(storage.objects)
    db.expire_all()
    assert paper_publication.publish_revision(db, workspace, run, request) == first
    assert storage.objects == objects
    changed = request.model_copy(update={"summary": "Changed content using the old key"})
    with pytest.raises(HTTPException) as conflict:
        paper_publication.publish_revision(db, workspace, run, changed)
    assert conflict.value.status_code == 409


def test_agent_can_continue_but_cannot_replace_a_manually_edited_document(publication):
    """Automatic revision continues until it would replace actual author changes."""
    db, user, _storage = publication
    workspace, run = setup_workspace(publication, "proposal")
    root = paper_service.paper_workspace_source_dir(workspace.user_id, workspace.id)
    (root / "proposal.md").write_text("# Initial researched draft", encoding="utf-8")
    first = paper_publication.publish_revision(db, workspace, run, request_for(db, workspace))
    assert first["source_committed"]
    (root / "proposal.md").write_text("# Agent refined its own draft", encoding="utf-8")
    second = paper_publication.publish_revision(db, workspace, run, request_for(db, workspace))
    assert second["source_committed"] and not second["requires_author_approval"]
    paper_service.update_source_file(
        db,
        user,
        workspace.active_source_version_id,
        PaperSourceFileUpdateRequest(path="proposal.md", content="# Exact author wording"),
    )
    request = request_for(db, workspace)
    active = workspace.active_source_version_id
    (root / "proposal.md").write_text("# Agent would overwrite the author", encoding="utf-8")
    ledger = writing_log(checkpoint("pending-save"))
    (root / "proposal-log.json").write_bytes(ledger)
    pending = paper_publication.publish_revision(db, workspace, run, request)
    assert pending["requires_author_approval"] and not pending["source_committed"]
    assert workspace.active_source_version_id == active
    assert (root / "proposal.md").read_text() == "# Exact author wording"
    assert json.loads(paper_service.get_source_file(db, user, active, "proposal-log.json").content)["entries"] == []
    assert json.loads((root / "proposal-log.json").read_bytes())["entries"] == []
    accepted = paper_service.accept_revision_candidate(db, user, uuid.UUID(pending["pending_candidate_id"]))
    assert accepted.source_version.id != active
    assert (root / "proposal-log.json").read_bytes() == ledger
    assert (
        paper_service.get_source_file(db, user, accepted.source_version.id, "proposal-log.json").content.encode()
        == ledger
    )


def test_only_authenticated_author_can_save_review_originals(publication, monkeypatch):
    """Even a valid runtime token cannot register reports or replace manual intake."""
    from app.api import deps
    from app.api.llm4ad import paper_runtime, papers

    db, user, storage = publication
    workspace, run = setup_workspace(publication, "manuscript")
    monkeypatch.setattr(paper_runtime, "engine", db.get_bind())
    app = FastAPI()
    app.include_router(paper_runtime.router)
    app.include_router(papers.router)
    app.dependency_overrides[deps.get_db] = lambda: db
    original = "# Review\n\n" + "The reviewer asks for a concrete comparison.\n" * 100
    payload = {
        "workspace_id": str(workspace.id),
        "run_id": str(run.id),
        "reviewer_label": "Reviewer A",
        "content": original,
    }
    headers = {"x-llm4ad-runtime-token": paper_runtime.paper_workspace_runtime_token(workspace.id)}
    manual = f"/papers/source-versions/{workspace.active_source_version_id}/reviews"
    report = {"reviewer_label": "Reviewer A", "content": original}
    before = dict(storage.objects)
    with TestClient(app) as client:
        retired = client.post("/papers/runtime/reviews", json=payload, headers=headers)
        assert retired.status_code == 404
        assert client.post(manual, json=report, headers=headers).status_code == 401
        assert storage.objects == before
        app.dependency_overrides[deps.get_current_user] = lambda: user
        created = client.post(manual, json=report)
        assert created.status_code == 201
    review_id = uuid.UUID(created.json()["id"])
    review = db.get(models.PaperReview, review_id)
    assert review.workspace_id == workspace.id
    assert review.source_system == "manual"
    assert paper_service.get_reviewer_feedback(db, user, review_id).content == original.strip()
