"""Exercise manuscript metadata and author checks with SQLite and synthetic objects."""

from __future__ import annotations

import copy
import io
import json
import uuid
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException, UploadFile
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlmodel import Session

from app import models
from app.api import deps
from app.api.llm4ad import paper_regions as routes
from app.schemas.paper import PaperReviewResponse, PaperReviewUpdate, PaperSourcePathDeleteRequest
from app.schemas.paper_publication import parse_artifact, publication_schemas
from app.schemas.paper_regions import PaperRegionPatch
from app.services import paper_regions, paper_revision_history, paper_service
from app.services.paper_publication import publish_revision
from tests.services.test_paper_publication import publication as publication
from tests.services.test_paper_publication import request_for
from tests.services.test_paper_publication_incremental import analysis, publish, reply
from tests.services.test_paper_publication_incremental import manuscript as manuscript

FACTS = {
    "title": "An experiment",
    "authors": ["J. Lee", "张三"],
    "venue": "Example 2026",
    "submission_id": "0012",
    "abstract": "First line.\r\nSecond line.",
    "source_path": "paper.md",
}
ARTIFACT = {"type": "paper_metadata", **FACTS}
FIRST = "rebuttal:one:response"
SECOND = "rebuttal:two:response"
SHARED = "rebuttal:global:response"


@pytest.fixture
def author(manuscript):
    """Use real author routes with independent sessions and only local test data."""
    db, user, _, workspace, *_ = manuscript
    engine = db.get_bind()
    app = FastAPI()
    app.include_router(routes.router, prefix="/api/v1/llm4ad")

    def session():
        """Roll back any transaction abandoned by a rejected request."""
        with Session(engine) as other:
            yield other

    app.dependency_overrides[deps.get_db] = session
    app.dependency_overrides[deps.get_current_user] = lambda: user
    root = f"http://testserver/api/v1/llm4ad/papers/workspaces/{workspace.id}/"
    with TestClient(app, base_url=root) as client:
        yield client


@pytest.fixture
def responses(manuscript):
    """Create two disjoint concerns and a reply shared by both reports."""
    _, _, _, _, _, first, second = manuscript
    publish(manuscript, analysis(first.id, "q1"))
    publish(manuscript, analysis(second.id, "q2"))
    publish(
        manuscript,
        {
            "type": "rebuttal",
            "entries": [
                reply(first.id, "one", "q1")["entry"],
                reply(second.id, "two", "q2")["entry"],
            ],
            "global_response": {
                "title": "Shared",
                "response": "For both reviewers",
                "concern_ids": ["q1", "q2"],
                "evidence_status": "verified",
            },
            "rendered_text": "The assembled draft",
        },
    )
    return manuscript


def _check(snapshot, identity, checked=True):
    """Build an exact revision request using the public client shape."""
    region = next(item for item in snapshot["regions"] if item["id"] == identity)
    return {"region_id": identity, "base_revision": region["revision"], "checked": checked}


def _check_all(author):
    """Confirm all three responses against a single immutable snapshot."""
    initial = author.get("regions").json()
    for identity in (FIRST, SECOND, SHARED):
        response = author.post("reply-checks", json=_check(initial, identity))
        assert response.status_code == 200, response.text
    assert set(response.json()["checked_region_ids"]) == {FIRST, SECOND, SHARED}
    return initial


def test_metadata_discovery_and_unknown_fields():
    """Advertise the direct artifact without demanding inferred publication information."""
    schema = publication_schemas()
    mapping = schema["properties"]["artifact"]["anyOf"][0]["discriminator"]["mapping"]
    artifact = schema["$defs"][mapping["paper_metadata"].split("/")[-1]]
    assert artifact["additionalProperties"] is False
    parsed = parse_artifact({"type": "paper_metadata", "title": "A", "source_path": "src/main.tex"})
    assert parsed.authors == [] and parsed.venue == parsed.submission_id == parsed.abstract == ""


@pytest.mark.parametrize(
    "change",
    [
        {"title": "  "},
        {"authors": "Someone"},
        {"authors": [1]},
        {"submission_id": 12},
        {"source_path": ""},
        {"source_path": "../paper.md"},
        {"source_path": "/paper.md"},
        {"source_path": "C:\\paper.md"},
        {"source_path": "x//paper.md"},
        {"origin": "author"},
        {"reply_checks": {FIRST: True}},
    ],
)
def test_metadata_strict_contract(change):
    """Reject untrusted paths, invented provenance and malformed facts."""
    with pytest.raises(ValidationError):
        parse_artifact({**ARTIFACT, **change})


def test_metadata_publication_correction_and_history(responses, author):
    """Retain sibling artifacts, version author changes and reject stale writers."""
    db, user, storage, workspace, run, *_ = responses
    before = copy.deepcopy(workspace.rebuttal_context)
    stages = copy.deepcopy(workspace.proposal_stage_states)
    entries = copy.deepcopy(workspace.rebuttal_entries)
    request = request_for(db, workspace, ARTIFACT)
    result = publish_revision(db, workspace, run, request)
    metadata = workspace.rebuttal_context["paper_metadata"]
    assert metadata == {
        **FACTS,
        "origin": "assistant",
        "source_version_id": str(workspace.active_source_version_id),
        "revision": metadata["revision"],
    }
    assert author.get("regions").json()["paper_metadata"] == metadata
    assert workspace.rebuttal_entries == entries and workspace.proposal_stage_states == stages
    assert all(
        workspace.rebuttal_context[k] == v for k, v in before.items() if k != "_paper_history"
    )
    assert result["revision"] == paper_revision_history.current_state_hash(db, workspace)
    assert publish_revision(db, workspace, run, request) == result
    pending = request_for(db, workspace, ARTIFACT)
    correction = {
        "source_version_id": metadata["source_version_id"],
        "base_revision": metadata["revision"],
        "title": "Corrected title",
        "source_path": "paper.md",
        "venue": "",
    }
    response = author.patch("paper-metadata", json=correction)
    assert response.status_code == 200, response.text
    corrected = response.json()
    assert corrected["revision"] != metadata["revision"]
    assert corrected == {
        **metadata,
        "title": "Corrected title",
        "origin": "author",
        "venue": "",
        "revision": corrected["revision"],
    }
    for token in [None, metadata["revision"]]:
        assert (
            author.patch("paper-metadata", json={**correction, "base_revision": token}).status_code
            == 409
        )
    assert author.get("regions").json()["paper_metadata"] == corrected
    with pytest.raises(HTTPException) as stale:
        publish_revision(db, workspace, run, pending)
    assert stale.value.status_code == 409
    saved = dict(storage.objects)
    with pytest.raises(HTTPException) as protected:
        publish(responses, ARTIFACT)
    assert protected.value.status_code == 409
    assert storage.objects == saved
    assert workspace.rebuttal_context["paper_metadata"] == corrected
    mirror = (
        paper_service.paper_workspace_root(user.id, workspace.id)
        / ".research/rebuttal/context.json"
    )
    assert json.loads(mirror.read_text())["context"]["paper_metadata"] == corrected
    manifests = paper_revision_history._chain(workspace)
    assert manifests[0]["origin"] == "author"
    assert manifests[0]["state"]["rebuttal_context"]["paper_metadata"] == corrected
    assert manifests[1]["state"]["rebuttal_context"]["paper_metadata"] == metadata
    for manifest, expected in zip(manifests[:2], [corrected, metadata], strict=True):
        file = paper_revision_history.get_file(
            db, user, workspace.id, manifest["id"], "outputs/paper-metadata.json"
        )
        assert json.loads(file.content) == expected


def test_metadata_initial_author_entry_and_source_validation(manuscript, author):
    """Check both paths against the saved source, including the first manual entry."""
    db, _, storage, workspace, *_ = manuscript
    initial = {
        **FACTS,
        "source_version_id": str(workspace.active_source_version_id),
        "base_revision": None,
    }
    assert author.get("regions").json()["paper_metadata"] is None
    before = dict(storage.objects)
    assert (
        author.patch(
            "paper-metadata", json={**initial, "source_version_id": str(uuid.uuid4())}
        ).status_code
        == 409
    )
    assert (
        author.patch("paper-metadata", json={**initial, "source_path": "absent.tex"}).status_code
        == 422
    )
    with pytest.raises(HTTPException) as missing:
        publish(manuscript, {**ARTIFACT, "source_path": "absent.tex"})
    assert missing.value.status_code == 422
    assert before == storage.objects
    db.rollback()
    assert author.patch("paper-metadata", json=initial).json()["origin"] == "author"
    assert author.patch("paper-metadata", json=initial).status_code == 409


def test_reply_checks_are_durable_revocable_and_not_manuscript_edits(responses, author):
    """Keep checks across sessions and duplicate writes without rewriting the paper."""
    db, _, storage, workspace, *_ = responses
    before = paper_revision_history.current_state_hash(db, workspace)
    snapshot = _check_all(author)
    saved = dict(storage.objects)
    assert author.post("reply-checks", json=_check(snapshot, FIRST)).status_code == 200
    assert storage.objects == saved
    response = author.post("reply-checks", json=_check(snapshot, SHARED, False))
    assert set(response.json()["checked_region_ids"]) == {FIRST, SECOND}
    assert author.get("regions").json() == response.json()
    db.refresh(workspace)
    assert paper_revision_history.current_state_hash(db, workspace) == before
    assert workspace.rebuttal_context["rendered"]["text"] == "The assembled draft"


@pytest.mark.parametrize("change", ["response", "title", "source_refs", "evidence_status", "label"])
def test_individual_changes_invalidate_only_the_affected_reply(responses, author, change):
    """Bind verification to the response and evidence rather than a positional row."""
    db, _, _, workspace, _, first, _ = responses
    initial = _check_all(author)
    db.refresh(workspace)
    value = {"source_refs": ["new"], "evidence_status": "verified", "label": "W"}.get(
        change, "Revised"
    )
    artifact = reply(first.id, "one", "q1")
    artifact["entry"][change] = value
    publish(responses, artifact)
    assert set(author.get("regions").json()["checked_region_ids"]) == {SECOND, SHARED}
    for checked in (True, False):
        assert author.post("reply-checks", json=_check(initial, FIRST, checked)).status_code == 409


@pytest.mark.parametrize("field", ["report", "reviewer_label", "report_title", "concern"])
def test_report_or_concern_change_expires_linked_checks(responses, author, field):
    """Recheck the report-dependent response and shared reply, keeping the sibling."""
    db, user, storage, workspace, _, first, _ = responses
    initial = _check_all(author)
    db.refresh(workspace)
    original = PaperReviewResponse.model_validate(first)
    if field == "concern":
        changed = analysis(first.id, "q1")
        changed["concerns"][0]["concern"] = "A corrected question?"
        publish(responses, changed)
    else:
        paper_service.update_reviewer_feedback(
            db,
            user,
            first.id,
            PaperReviewUpdate(
                content=(
                    "Changed" if field == "report" else storage.download(first.object_key).decode()
                ),
                reviewer_label="R1" if field == "reviewer_label" else first.reviewer_label,
                title="Retitled" if field == "report_title" else first.title,
                base_revision=original.revision,
            ),
        )
    updated = author.get("regions").json()
    assert updated["checked_region_ids"] == [SECOND]
    if field != "concern":
        current = PaperReviewResponse.model_validate(first)
        assert current.revision != original.revision
        report_id = f"review:{first.id}"
        report = next(item for item in updated["regions"] if item["id"] == report_id)
        assert report["title"] == (current.title or current.reviewer_label)
        assert report["revision"] != _check(initial, report_id)["base_revision"]
        refs = report["source_refs"]
        assert refs[0]["status"] == "current" and refs[0]["version"] == current.content_hash
        if field == "report":
            assert current.content_hash != original.content_hash
            assert refs[1]["status"] == "archived" and refs[1]["version"] == original.content_hash
        else:
            assert len(refs) == 1 and current.content_hash == original.content_hash
            assert report["title"] == ("R1" if field == "reviewer_label" else "Retitled")
    assert author.post("reply-checks", json=_check(initial, SHARED)).status_code == 409


def test_shared_edit_and_source_switch(responses, author):
    """Discard old author checks and metadata on an active source change."""
    db, user, _, workspace, _, *_ = responses
    publish(responses, ARTIFACT)
    initial = _check_all(author)
    db.refresh(workspace)
    paper_regions.patch_region(
        db,
        user,
        workspace.id,
        SHARED,
        PaperRegionPatch(
            base_revision=_check(initial, SHARED)["base_revision"], content="Revised shared"
        ),
    )
    assert set(author.get("regions").json()["checked_region_ids"]) == {FIRST, SECOND}
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    paper_service._create_source_version(
        db, workspace, [("new/main.tex", b"New")], change_summary="New source", parent=source
    )
    current = author.get("regions").json()
    assert current["paper_metadata"] is None and current["checked_region_ids"] == []
    assert author.post("reply-checks", json=_check(initial, FIRST)).status_code == 409
    with pytest.raises(HTTPException) as old_run:
        publish(responses, {**ARTIFACT, "source_path": "new/main.tex"})
    assert old_run.value.status_code == 409


def test_guard_owner_mode_target_and_author_only_input(responses, author):
    """Deny foreign, assistant, non-response and non-manuscript changes."""
    db, _, _, workspace, *_ = responses
    snapshot = author.get("regions").json()
    check = _check(snapshot, FIRST)
    patch = {
        **FACTS,
        "source_version_id": str(workspace.active_source_version_id),
        "base_revision": None,
    }
    assert author.post("reply-checks", json={**check, "checked": "true"}).status_code == 422
    assert (
        author.post("reply-checks", json=_check(snapshot, "rebuttal:one:title")).status_code == 422
    )
    assert author.post("reply-checks", json=_check(snapshot, "chair:message")).status_code == 422
    assert author.patch("paper-metadata", json={**patch, "origin": "assistant"}).status_code == 422
    owner = author.app.dependency_overrides.pop(deps.get_current_user)
    for user, expected in [
        (None, 401),
        (models.User(email="other@example.com", hashed_password="unused"), 404),
    ]:
        if user:
            author.app.dependency_overrides[deps.get_current_user] = lambda user=user: user
        assert author.post("reply-checks", json=check).status_code == expected
        assert author.patch("paper-metadata", json=patch).status_code == expected
    author.app.dependency_overrides[deps.get_current_user] = owner
    db.refresh(workspace)
    workspace.mode = "proposal"
    db.commit()
    assert author.post("reply-checks", json=check).status_code == 422
    assert author.patch("paper-metadata", json=patch).status_code == 422
    with pytest.raises(HTTPException) as mode:
        publish(responses, ARTIFACT)
    assert mode.value.status_code == 422


def test_unchanged_regional_review_keeps_checks(responses, author):
    """Resaving the exact report must retain its metrics and linked checks."""
    first = responses[5]
    initial = _check_all(author)
    region_id = f"review:{first.id}"
    report = next(item for item in initial["regions"] if item["id"] == region_id)
    saved = author.patch(
        f"regions/{region_id}",
        json={"content": report["content"], "base_revision": report["revision"]},
    )
    assert saved.status_code == 200
    assert saved.json()["revision"] == report["revision"]
    assert set(author.get("regions").json()["checked_region_ids"]) == {FIRST, SECOND, SHARED}


def test_duplicate_check_reconciles_concurrent_sibling_writes(responses, author):
    """Persist every returned token even when the requested decision did not change."""
    db, _, _, workspace, _, first, _ = responses
    initial = _check_all(author)
    db.refresh(workspace)
    changed = reply(first.id, "one", "q1")
    changed["entry"]["title"] = "New title"
    publish(responses, changed)
    posted = author.post("reply-checks", json=_check(initial, SECOND)).json()
    assert set(posted["checked_region_ids"]) == {SECOND, SHARED}
    assert author.get("regions").json() == posted
    assert author.post("reply-checks", json=_check(posted, FIRST)).status_code == 200


@pytest.mark.parametrize("issue", ["legacy", "foreign", "duplicate", "blank", "global"])
def test_only_owned_unambiguous_reply_bodies_are_checkable(responses, author, issue):
    """Never verify synthetic positional rows or spoofed reviewer identities."""
    db, _, _, workspace, *_ = responses
    entries = copy.deepcopy(workspace.rebuttal_entries)
    identity = FIRST
    if issue == "legacy":
        entries[0].pop("id")
        identity = "rebuttal:legacy-0:response"
    elif issue == "foreign":
        entries[0]["reviewer_id"] = str(uuid.uuid4())
    elif issue == "duplicate":
        entries.append(entries[0])
    elif issue == "global":
        entries[0]["id"] = "global"
        identity = SHARED
    else:
        entries[0]["response"] = "  "
    workspace.rebuttal_entries = entries
    db.commit()
    snapshot = author.get("regions").json()
    assert author.post("reply-checks", json=_check(snapshot, identity)).status_code == 422
    assert not author.get("regions").json()["checked_region_ids"]


def test_current_alias_and_unscoped_shared_reply_follow_active_reports(responses, author):
    """Use the explicit alias and bind a shared reply without links to the full report set."""
    db, user, storage, workspace, _, first, second = responses
    context = copy.deepcopy(workspace.rebuttal_context)
    context["intake"] = {"reviewer_sources": [{"review_id": str(first.id), "reviewer_id": "alias"}]}
    context["rendered"]["global_response"]["concern_ids"] = []
    workspace.rebuttal_context = context
    db.commit()
    publish(responses, reply("alias", "one", "q1"))
    initial = _check_all(author)
    paper_service.update_reviewer_feedback(
        db,
        user,
        second.id,
        PaperReviewUpdate(
            content=storage.download(second.object_key).decode(), reviewer_label="New label"
        ),
    )
    assert author.get("regions").json()["checked_region_ids"] == [FIRST]
    assert author.post("reply-checks", json=_check(initial, SHARED)).status_code == 409


def test_authenticated_runtime_publishes_facts_but_cannot_approve(manuscript, author, monkeypatch):
    """Accept a metadata-only revision through the real isolated runtime route."""
    from app.api.llm4ad import paper_runtime

    db, _, _, workspace, run, *_ = manuscript
    cache = AsyncMock()
    cache.get.return_value = None
    cache.set.return_value = True
    monkeypatch.setattr(paper_runtime, "engine", db.get_bind())
    monkeypatch.setattr(paper_runtime, "get_async_redis", AsyncMock(return_value=cache))
    monkeypatch.setattr(paper_runtime, "touch_paper_workspace_active", lambda *_: None)
    app = FastAPI()
    app.include_router(paper_runtime.router)
    route = "/papers/runtime/revisions"
    headers = {"x-llm4ad-runtime-token": paper_runtime.paper_workspace_runtime_token(workspace.id)}
    request = request_for(db, workspace, ARTIFACT).model_dump(mode="json")
    request.update(workspace_id=str(workspace.id), run_id=str(run.id))
    with TestClient(app) as client:
        assert client.post(route, json=request).status_code == 401
        published = client.post(route, json=request, headers=headers)
        assert published.status_code == 200
        assert client.post(route, json=request, headers=headers).json() == published.json()
        request["artifact"]["checked_region_ids"] = [FIRST]
        assert client.post(route, json=request, headers=headers).status_code == 422
    snapshot = author.get("regions").json()
    assert snapshot["paper_metadata"]["title"] == FACTS["title"]
    assert snapshot["checked_region_ids"] == []


def test_between_polls_publication_revert_does_not_restore_author_consent(responses, author):
    """Changing and then republishing the old bytes cannot recreate a withdrawn check."""
    db, _, _, workspace, _, first, _ = responses
    initial = _check_all(author)
    db.refresh(workspace)
    changed = reply(first.id, "one", "q1")
    changed["entry"]["response"] = "Intermediate response"
    first_result = publish(responses, changed)
    second_result = publish(responses, reply(first.id, "one", "q1"))
    current = author.get("regions").json()
    assert set(current["checked_region_ids"]) == {SECOND, SHARED}
    assert _check(initial, FIRST) != _check(current, FIRST)
    assert author.post("reply-checks", json=_check(initial, FIRST)).status_code == 409
    history = paper_revision_history._chain(workspace)
    for manifest, saved in zip(history[:2], [second_result, first_result], strict=True):
        assert manifest["origin"] == "agent"
        assert manifest["run_id"] == saved["run_id"]
        assert manifest["state_hash"] == saved["revision"]


@pytest.mark.parametrize("action", ["check", "author_metadata", "assistant_metadata"])
def test_storage_failure_preserves_last_durable_state(responses, author, monkeypatch, action):
    """A failed immutable write cannot advance a history pointer or acknowledgment."""
    db, _, storage, workspace, *_ = responses
    snapshot = author.get("regions").json()
    db.refresh(workspace)
    context = copy.deepcopy(workspace.rebuttal_context)
    before = dict(storage.objects)
    upload = storage.upload
    marker = "/regions/snapshots/" if action == "check" else "/history/revisions/"

    def fail_after_write(key, data, **kwargs):
        """Emulate a failure after the server accepts the immutable bytes."""
        upload(key, data, **kwargs)
        if marker in key:
            raise OSError("Synthetic storage failure")

    monkeypatch.setattr(storage, "upload", fail_after_write)
    with pytest.raises(OSError, match="Synthetic storage failure"):
        if action == "check":
            author.post("reply-checks", json=_check(snapshot, FIRST))
        elif action == "author_metadata":
            author.patch(
                "paper-metadata",
                json={
                    **FACTS,
                    "source_version_id": str(workspace.active_source_version_id),
                    "base_revision": None,
                },
            )
        else:
            publish(responses, ARTIFACT)
    db.refresh(workspace)
    assert workspace.rebuttal_context == context
    assert author.get("regions").json() == snapshot
    assert storage.objects == before


@pytest.mark.asyncio
@pytest.mark.parametrize("corrected", [False, True])
async def test_supplement_add_remove_keeps_only_unchanged_primary_metadata(
    responses, author, corrected
):
    """Rebind only exact main-file identity, including an intervening author correction."""
    db, user, _, workspace, *_ = responses
    publish(responses, ARTIFACT)
    old_source = workspace.active_source_version_id
    initial = _check_all(author)
    metadata = initial["paper_metadata"]
    if corrected:
        saved = author.patch(
            "paper-metadata",
            json={
                **FACTS,
                "title": "Author title",
                "source_version_id": str(old_source),
                "base_revision": metadata["revision"],
            },
        )
        assert saved.status_code == 200
        metadata = saved.json()
    # The uploading session still has the pre-correction workspace in its identity map.
    added = await paper_service.upload_source_version(
        db, user, workspace.id, [UploadFile(file=io.BytesIO(b"data"), filename="extra.csv")]
    )
    view = author.get("regions").json()
    current = view["paper_metadata"]
    assert current and current["revision"] != metadata["revision"]
    assert current == {
        **metadata,
        "source_version_id": str(added.id),
        "revision": current["revision"],
    }
    assert view["checked_region_ids"] == []
    assert author.post("reply-checks", json=_check(initial, FIRST)).status_code == 409
    for source, revision in [(old_source, metadata["revision"]), (added.id, metadata["revision"])]:
        stale = {**FACTS, "source_version_id": str(source), "base_revision": revision}
        assert author.patch("paper-metadata", json=stale).status_code == 409

    removed = paper_service.delete_source_path(
        db, user, added.id, PaperSourcePathDeleteRequest(path="extra.csv")
    )
    latest = author.get("regions").json()["paper_metadata"]
    assert latest["revision"] not in {current["revision"], metadata["revision"]}
    assert latest == {
        **metadata,
        "source_version_id": str(removed.id),
        "revision": latest["revision"],
    }
    history = paper_revision_history._chain(workspace)
    assert [m["state"]["rebuttal_context"]["paper_metadata"] for m in history[:3]] == [
        latest,
        current,
        metadata,
    ]
    restored = paper_service.restore_source_version(
        db, user, added.id, expected_source_version_id=removed.id
    )
    assert restored.id != added.id
    assert author.get("regions").json()["paper_metadata"] is None


@pytest.mark.parametrize(
    "condition", ["modified", "deleted", "missing", "mismatched", "ambiguous", "incomplete"]
)
def test_other_sources_never_inherit_prior_facts(manuscript, author, condition):
    """Skip missing facts, old versions, changed bytes, ambiguous paths and renames."""
    db, _, _, workspace, *_ = manuscript
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    if condition != "missing":
        publish(manuscript, ARTIFACT)
    if condition == "mismatched":
        context = copy.deepcopy(workspace.rebuttal_context)
        context["paper_metadata"]["source_version_id"] = str(uuid.uuid4())
        workspace.rebuttal_context = context
        db.commit()
    if condition == "ambiguous":
        source.manifest = ["paper.md", "paper.md"]
        db.commit()
    if condition == "incomplete":
        context = copy.deepcopy(workspace.rebuttal_context)
        del context["paper_metadata"]["source_path"]
        context["paper_metadata"]["origin"] = "author"
        workspace.rebuttal_context = context
        db.commit()
        with pytest.raises(HTTPException) as protected:
            publish(manuscript, ARTIFACT)
        assert protected.value.status_code == 409
    path = "renamed.md" if condition == "deleted" else "paper.md"
    data = b"Author paper\n" if condition == "modified" else b"Author paper"
    paper_service._create_source_version(
        db,
        workspace,
        [(path, data), ("tables.csv", b"new")],
        parent=source,
        change_summary="Change",
    )
    assert author.get("regions").json()["paper_metadata"] is None


def test_directory_marker_is_not_a_manuscript_and_modified_bundle_is_not_proof(manuscript, author):
    """Reject directory placeholders and never trust an unverified prior bundle."""
    db, _, storage, workspace, run, *_ = manuscript
    marker = f"assets/{paper_service.PAPER_DIRECTORY_MARKER}"
    files = [("main.tex", b"Primary"), (marker, b"marker")]
    parent = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    bundle = paper_service._create_source_version(
        db, workspace, files, parent=parent, change_summary="Compose source"
    )
    run.source_version_id = bundle.id
    db.commit()
    with pytest.raises(HTTPException) as invalid:
        publish(manuscript, {**ARTIFACT, "source_path": marker})
    assert invalid.value.status_code == 422
    publish(manuscript, {**ARTIFACT, "source_path": "main.tex"})
    storage.objects[bundle.object_key] += b"unverified"
    paper_service._create_source_version(
        db, workspace, files[:1], parent=bundle, change_summary="Remove supplement"
    )
    assert author.get("regions").json()["paper_metadata"] is None
