"""Exercise scoped manuscript publication using local SQLite and synthetic objects."""

from __future__ import annotations

import copy
import json
import uuid
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlmodel import Session, select

from app import models
from app.schemas.paper import PaperReviewCreate, PaperReviewUpdate, PaperWorkspaceSummary
from app.schemas.paper_publication import parse_artifact, publication_schemas
from app.schemas.paper_regions import PaperRegionPatch
from app.services import (
    paper_regions,
    paper_revision_history,
    paper_service,
    paper_workflow_coordinator,
)
from app.services.paper_publication import publish_revision
from app.services.paper_rebuttal_incremental import reviewer_identities
from tests.services.test_paper_publication import publication as publication
from tests.services.test_paper_publication import request_for, setup_workspace


@pytest.fixture
def manuscript(publication, monkeypatch):
    """Provide two independently versioned reports with the same display label."""
    db, user, storage = publication
    with patch("boto3.client"):
        from app.tasks import paper_agent
    monkeypatch.setattr(paper_agent, "storage", storage)
    workspace, run = setup_workspace(publication, "manuscript")
    reviews = [
        paper_service.attach_reviewer_feedback(
            db,
            user,
            workspace.active_source_version_id,
            PaperReviewCreate(content=text, reviewer_label="Reviewer"),
        )
        for text in ("Why this sample?", "How was leakage excluded?")
    ]
    return db, user, storage, workspace, run, reviews[0], reviews[1]


def analysis(review_id, *ids):
    """Make a complete concern list for one report."""
    return {
        "type": "review_analysis",
        "review_id": str(review_id),
        "concerns": [
            {
                "id": item,
                "reviewer_id": str(review_id),
                "label": "Q",
                "concern": f"Question {item}?",
            }
            for item in ids
        ],
    }


def reply(reviewer_id, identity="point-1", *concern_ids):
    """Make a direct response without requiring a baseline."""
    return {
        "type": "rebuttal_entry",
        "entry": {
            "reviewer_id": str(reviewer_id),
            "id": identity,
            "label": "Q",
            "title": "Clarification",
            "response": f"Response for {identity}.\r\n",
            "concern_ids": list(concern_ids),
            "evidence_status": "needs_author",
            "source_refs": ["paper.md#methods"],
        },
    }


def publish(manuscript, artifact):
    """Save a scoped or full artifact against the current complete content."""
    db, _, _, workspace, run, *_ = manuscript
    return publish_revision(db, workspace, run, request_for(db, workspace, artifact))


def test_discoverable_scoped_artifacts_preserve_legacy_union(manuscript):
    """Expose both new types through the same schema and the native workflow tool."""
    db, _, _, workspace, _, first, _ = manuscript
    schema = publication_schemas()
    context = paper_workflow_coordinator.workflow_context(db, workspace)
    assert context["publication_schemas"] == schema
    assert context["publication_tool"] == "publish_research_revision"
    assert context["source_writes"] == "read_only_evidence"
    mapping = schema["properties"]["artifact"]["anyOf"][0]["discriminator"]["mapping"]
    assert {
        "proposal",
        "baseline",
        "rebuttal",
        "ac_summary",
        "review_analysis",
        "rebuttal_entry",
    } <= mapping.keys()
    for artifact in (analysis(first.id, "q1"), reply(first.id)):
        parsed = parse_artifact(artifact)
        assert parse_artifact(parsed.model_dump(mode="json")) == parsed
        assert (
            schema["$defs"][mapping[artifact["type"]].split("/")[-1]]["additionalProperties"]
            is False
        )
    assert parse_artifact({"type": "rebuttal", "rendered_text": "Whole only"}).entries == []


def test_report_scope_preserves_siblings_manual_content_and_control_pointers(manuscript):
    """Replace exactly one report in a legacy baseline without changing the evidence."""
    db, _, storage, workspace, _, first, second = manuscript
    report = analysis(first.id, "first", "retire")
    report["reviewer_card"] = {
        "reviewer_id": str(first.id),
        "attitude": "Neutral",
        "concern_ids": ["first"],
    }
    publish(manuscript, report)
    publish(manuscript, analysis(second.id, "second"))
    publish(manuscript, reply(second.id, "sibling", "second"))
    workspace.rebuttal_context = {
        **workspace.rebuttal_context,
        "intake": {"paper_summary": "Author description", "open_questions": ["Retain"]},
        "baseline": {"summary": "Author summary", "findings": ["Keep"]},
        "research_progress": {"current": "Manual"},
        "research_workflow_sequence": 3,
        "_paper_exports": {"retained": ["original"]},
        "chair_message": "Chair note",
    }
    db.add(workspace)
    db.commit()
    before = copy.deepcopy(workspace.rebuttal_context)
    siblings = copy.deepcopy(workspace.rebuttal_entries)
    evidence = dict(storage.objects)
    result = publish(manuscript, analysis(first.id, "first", "new"))
    assert result["source_committed"] is False
    assert result["review_id"] == str(first.id)
    after = workspace.rebuttal_context
    assert [item["id"] for item in after["analysis"]["concerns"]] == ["first", "new", "second"]
    assert after["analysis"]["concerns"][-1] == before["analysis"]["concerns"][-1]
    assert after["analysis"]["reviewer_cards"] == before["analysis"]["reviewer_cards"]
    assert workspace.rebuttal_entries == siblings
    assert all(
        after[key] == value
        for key, value in before.items()
        if key not in {"analysis", "_paper_history"}
    )
    assert all(storage.objects[key] == value for key, value in evidence.items())
    assert after["_paper_history"]["revision"] != before["_paper_history"]["revision"]
    assert after["_paper_history"]["state_hash"] == result["revision"]


def test_reply_before_baseline_retry_history_and_visible_currency(manuscript):
    """Save a direct answer once, expose its evidence basis and reject key reuse."""
    db, user, storage, workspace, run, _, second = manuscript
    artifact = reply(second.id)
    request = request_for(db, workspace, artifact)
    source_id = workspace.active_source_version_id
    source = db.get(models.PaperSourceVersion, source_id)
    original = storage.objects[source.object_key]
    result = publish_revision(db, workspace, run, request)
    assert result["success"] and result["source_version_id"] == str(source_id)
    assert result["review_id"] == str(second.id) and result["entry_id"] == "point-1"
    assert not result["source_committed"] and not result["requires_author_approval"]
    assert storage.objects[source.object_key] == original
    snapshot = PaperWorkspaceSummary.model_validate(workspace)
    assert snapshot.rebuttal_output.text == "" and not snapshot.rebuttal_output.ready_for_submission
    assert snapshot.rebuttal_output.needs_assembly is True
    assert snapshot.rebuttal_context["rendered"]["needs_assembly"] is True
    assert snapshot.rebuttal_context["reply_review_versions"] == {"point-1": second.content_hash}
    assert snapshot.rebuttal_entries[0].model_dump() == artifact["entry"]
    history = paper_revision_history.get_history(db, user, workspace.id)
    assert (
        history.revisions[0].origin == "agent" and history.current_state_hash == result["revision"]
    )
    path = "outputs/rebuttal/point-1.md"
    content = paper_revision_history.get_file(
        db, user, workspace.id, history.current_revision_id, path
    )
    assert content.content == artifact["entry"]["response"]
    stage = paper_service.get_stage_artifact(db, user.id, workspace.id, "autorebuttal")
    assert stage.artifact == {**artifact, "summary": request.summary}
    assert stage.status == "ready"
    root = paper_service.paper_workspace_root(user.id, workspace.id)
    mirror = json.loads((root / ".research/rebuttal/context.json").read_text())
    assert mirror["entries"] == [artifact["entry"]]
    assert (
        mirror["context"]["reply_review_versions"]
        == snapshot.rebuttal_context["reply_review_versions"]
    )
    before = dict(storage.objects)
    db.expire_all()
    assert publish_revision(db, workspace, run, request) == result
    changed = request.model_copy(update={"artifact": parse_artifact(reply(second.id, "another"))})
    with pytest.raises(HTTPException) as conflict:
        publish_revision(db, workspace, run, changed)
    assert conflict.value.status_code == 409
    assert storage.objects == before
    assert db.get(models.PaperAgentRun, uuid.UUID(result["run_id"])).run_kind == "autorebuttal"


def test_full_then_scoped_reply_retains_submission_and_author_changes(manuscript):
    """Keep an exact compiled response and earlier evidence bases until full assembly."""
    db, user, storage, workspace, run, first, second = manuscript
    shared = {**reply(first.id)["entry"], "response": "Shared text"}
    for key in ("id", "reviewer_id", "label"):
        shared.pop(key)
    full = {
        "type": "rebuttal",
        "entries": [reply(first.id)["entry"], reply(second.id, "point-2")["entry"]],
        "global_response": shared,
        "rendered_text": "The exact last assembled text.\r\n",
        "output_format": "text",
        "findings": ["Author to check"],
        "open_placeholders": ["Check sample size"],
    }
    publish(manuscript, full)
    prior = copy.deepcopy(workspace.rebuttal_context["rendered"])
    assert prior["needs_assembly"] is False
    versions = {"point-1": first.content_hash, "point-2": second.content_hash}
    assert workspace.rebuttal_context["reply_review_versions"] == versions
    snapshot = paper_regions.get_snapshot(db, user, workspace.id)
    target = next(region for region in snapshot.regions if region.id == "rebuttal:point-1:response")
    pending = request_for(db, workspace, reply(second.id, "point-2"))
    with Session(db.get_bind()) as other:
        paper_regions.patch_region(
            other,
            user,
            workspace.id,
            target.id,
            PaperRegionPatch(base_revision=target.revision, content="Manual edit"),
        )
    with pytest.raises(HTTPException) as conflict:
        publish_revision(db, workspace, run, pending)
    assert conflict.value.status_code == 409
    assert workspace.rebuttal_entries[0]["response"] == "Manual edit"
    snapshot = paper_regions.get_snapshot(db, user, workspace.id)
    target = next(region for region in snapshot.regions if region.id == f"review:{first.id}")
    original_key = first.object_key
    paper_regions.patch_region(
        db,
        user,
        workspace.id,
        target.id,
        PaperRegionPatch(base_revision=target.revision, content="A changed report"),
    )
    assert storage.objects[original_key] == b"Why this sample?"
    assert first.content_hash != versions["point-1"]
    revision = paper_revision_history.get_history(db, user, workspace.id).current_revision_id
    changed = reply(second.id, "point-2")
    changed["entry"]["response"] = "Second revised"
    publish(manuscript, changed)
    assert [entry["response"] for entry in workspace.rebuttal_entries] == [
        "Manual edit",
        "Second revised",
    ]
    assert workspace.rebuttal_context["rendered"] == {
        **prior,
        "needs_assembly": True,
        "ready_for_submission": False,
    }
    assert workspace.rebuttal_context["reply_review_versions"] == versions
    assert (
        paper_revision_history.get_file(
            db, user, workspace.id, revision, "outputs/rebuttal.md"
        ).content
        == full["rendered_text"]
    )
    publish(
        manuscript,
        {**full, "entries": workspace.rebuttal_entries, "rendered_text": "Now assembled"},
    )
    assert workspace.rebuttal_context["rendered"]["needs_assembly"] is False
    assert workspace.rebuttal_context["rendered"]["ready_for_submission"] is True
    assert workspace.rebuttal_context["reply_review_versions"] == {
        **versions,
        "point-1": first.content_hash,
    }


def test_legacy_aliases_resolve_only_active_unambiguous_evidence():
    """Ignore labels, foreign alias targets, UUID impersonation and ambiguous bindings."""
    one, two, foreign = (str(uuid.uuid4()) for _ in range(3))
    sources = [
        {"review_id": one, "reviewer_id": "first", "display_label": "Duplicate"},
        {"review_id": one, "reviewer_id": "ambiguous"},
        {"review_id": two, "reviewer_id": "ambiguous"},
        {"review_id": foreign, "reviewer_id": "foreign"},
        {"review_id": one, "reviewer_id": foreign},
    ]
    context = {"intake": {"reviewer_sources": sources}}
    assert reviewer_identities(context, [one, two]) == {one: one, two: two, "first": one}


def test_saved_alias_accepts_same_owner_but_never_another_review(manuscript):
    """Resolve legacy IDs explicitly for scoped replacement and full-version tracking."""
    _, _, _, workspace, _, first, second = manuscript
    source = {"review_id": str(first.id), "reviewer_id": "r1", "display_label": "Reviewer"}
    publish(manuscript, {"type": "baseline", "intake": {"reviewer_sources": [source]}})
    report = analysis(first.id, "q1")
    report["concerns"][0]["reviewer_id"] = "r1"
    publish(manuscript, report)
    publish(manuscript, reply("r1", "answer", "q1"))
    publish(manuscript, reply(first.id, "answer", "q1"))
    assert len(workspace.rebuttal_entries) == 1
    assert workspace.rebuttal_context["reply_review_versions"] == {"answer": first.content_hash}
    with pytest.raises(HTTPException):
        publish(manuscript, reply(second.id, "answer"))
    with pytest.raises(HTTPException):
        publish(manuscript, reply("Reviewer", "invented"))
    publish(
        manuscript,
        {
            "type": "rebuttal",
            "entries": [reply("r1")["entry"], reply("legacy", "old")["entry"]],
            "rendered_text": "Mixed legacy data",
        },
    )
    assert workspace.rebuttal_context["reply_review_versions"] == {"point-1": first.content_hash}


@pytest.mark.parametrize(
    "bad",
    [
        "unknown-review",
        "unknown-concern",
        "cross-concern",
        "cross-entry",
        "reassign",
        "wrong-card",
        "wrong-report",
    ],
)
def test_invalid_ownership_does_not_write_or_upload(manuscript, bad):
    """Reject out-of-scope records before creating runs, history or storage objects."""
    db, _, storage, workspace, run, first, second = manuscript
    publish(manuscript, analysis(first.id, "q1"))
    publish(manuscript, reply(first.id, "point-1", "q1"))
    foreign_card = {**analysis(second.id), "reviewer_card": {"reviewer_id": str(first.id)}}
    artifact = {
        "unknown-review": reply(uuid.uuid4()),
        "unknown-concern": reply(first.id, "point-1", "missing"),
        "cross-concern": reply(second.id, "point-2", "q1"),
        "cross-entry": reply(second.id, "point-1"),
        "reassign": analysis(second.id, "q1"),
        "wrong-card": foreign_card,
        "wrong-report": {**analysis(second.id, "q2"), "review_id": str(first.id)},
    }[bad]
    before = dict(storage.objects)
    runs = db.exec(select(models.PaperAgentRun.id)).all()
    request = request_for(db, workspace, artifact)
    with pytest.raises(HTTPException) as rejected:
        publish_revision(db, workspace, run, request)
    assert rejected.value.status_code in {409, 422}
    assert storage.objects == before
    assert db.exec(select(models.PaperAgentRun.id)).all() == runs
    assert paper_revision_history.current_state_hash(db, workspace) == request.base_revision


@pytest.mark.parametrize("field", ["global", "legacy-0", "rendered", "bad:path", "bad/id", "", " "])
def test_entry_region_namespace_is_reserved(field):
    """Prevent collisions with shared, synthesized and non-entry region IDs."""
    with pytest.raises(ValidationError):
        parse_artifact(reply(uuid.uuid4(), field))


def test_scoped_schema_forbids_nested_typos_and_duplicate_or_blank_ids():
    """Reject silent field loss and ambiguous links while keeping full schemas compatible."""
    owner = uuid.uuid4()
    invalid = [
        {**reply(owner), "entries": []},
        {**analysis(owner), "intake": {}},
        {**analysis(owner), "reviewer_card": {"reviewer_id": str(owner), "extra": "ignored"}},
        {**reply(owner), "entry": {**reply(owner)["entry"], "hidden_field": "ignored"}},
        {**reply(owner), "entry": {**reply(owner)["entry"], "response": "  "}},
        analysis(owner, "a", "a"),
        analysis(owner, ""),
        analysis(owner, "legacy-2"),
        analysis(owner, "a:question"),
        reply(owner, "x", "q", "q"),
        {
            **analysis(owner, "a"),
            "reviewer_card": {"reviewer_id": str(owner), "concern_ids": ["b"]},
        },
    ]
    for artifact in invalid:
        with pytest.raises(ValidationError):
            parse_artifact(artifact)


def test_report_version_and_ownership_are_checked_before_checkpointing(manuscript, publication):
    """Reject foreign runs, wrong-source reports and a conversation bound to a past source."""
    db, user, storage, workspace, run, first, _ = manuscript
    foreign, foreign_run = setup_workspace(publication, "manuscript")
    foreign_report = paper_service.attach_reviewer_feedback(
        db, user, foreign.active_source_version_id, PaperReviewCreate(content="Other paper")
    )
    previous = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    active = paper_service._create_source_version(
        db,
        workspace,
        paper_service._source_entries(previous),
        parent=previous,
        change_summary="New paper version",
    )
    assert active.id != run.source_version_id and first.source_version_id == active.id
    old = paper_service.attach_reviewer_feedback(
        db, user, previous.id, PaperReviewCreate(content="Prior version")
    )
    before = dict(storage.objects)
    valid = request_for(db, workspace, reply(first.id))
    with pytest.raises(HTTPException) as invalid_run:
        publish_revision(db, workspace, foreign_run, valid)
    assert invalid_run.value.status_code == 404
    with pytest.raises(HTTPException) as stale:
        publish_revision(db, workspace, run, valid)
    assert stale.value.status_code == 409
    run.source_version_id = active.id
    db.add(run)
    db.commit()
    for review in (foreign_report, old):
        for artifact in (analysis(review.id, "new"), reply(review.id)):
            with pytest.raises(HTTPException) as rejected:
                publish(manuscript, artifact)
            assert rejected.value.status_code == 422
    assert storage.objects == before
    assert workspace.rebuttal_entries == []
    assert publish_revision(db, workspace, run, valid)["success"]


def test_author_changed_report_in_other_session_rejects_both_scoped_writes(manuscript):
    """Check the actual current report even if this session cached its prior evidence."""
    db, user, storage, workspace, run, first, _ = manuscript
    old_hash = first.content_hash
    requests = [
        request_for(db, workspace, artifact)
        for artifact in (analysis(first.id, "q1"), reply(first.id))
    ]
    with Session(db.get_bind()) as other:
        paper_service.update_reviewer_feedback(
            other,
            user,
            first.id,
            PaperReviewUpdate(content="Correction.", reviewer_label="Reviewer"),
        )
    before = dict(storage.objects)
    for pending in requests:
        with pytest.raises(HTTPException) as stale:
            publish_revision(db, workspace, run, pending)
        assert (
            stale.value.status_code == 409
            and stale.value.detail["revision"] != pending.base_revision
        )
    assert first.content_hash != old_hash
    assert storage.objects == before
    publish(manuscript, reply(first.id))
    assert workspace.rebuttal_context["reply_review_versions"] == {"point-1": first.content_hash}


def test_idempotence_after_manual_change_never_reapplies_saved_text(manuscript):
    """An old successful revision stays a receipt if its target has changed since."""
    db, user, storage, workspace, run, first, _ = manuscript
    request = request_for(db, workspace, reply(first.id))
    receipt = publish_revision(db, workspace, run, request)
    snapshot = paper_regions.get_snapshot(db, user, workspace.id)
    target = next(item for item in snapshot.regions if item.id == "rebuttal:point-1:response")
    paper_regions.patch_region(
        db,
        user,
        workspace.id,
        target.id,
        PaperRegionPatch(base_revision=target.revision, content="Author's revision"),
    )
    before = dict(storage.objects)
    assert publish_revision(db, workspace, run, request) == receipt
    assert workspace.rebuttal_entries[0]["response"] == "Author's revision"
    assert storage.objects == before


@pytest.mark.parametrize("reference", ["entry", "card"])
def test_retired_concern_cannot_be_reused_to_relink_a_retained_record(manuscript, reference):
    """Changing the issue list cannot implicitly transfer existing references to a sibling."""
    _, _, _, workspace, _, first, second = manuscript
    initial = analysis(first.id, "old")
    if reference == "card":
        initial["reviewer_card"] = {"reviewer_id": str(first.id), "concern_ids": ["old"]}
    publish(manuscript, initial)
    if reference == "entry":
        publish(manuscript, reply(first.id, "answer", "old"))
    entries = copy.deepcopy(workspace.rebuttal_entries)
    cards = copy.deepcopy(workspace.rebuttal_context["analysis"].get("reviewer_cards"))
    publish(manuscript, analysis(first.id, "replacement"))
    with pytest.raises(HTTPException) as collision:
        publish(manuscript, analysis(second.id, "old"))
    assert collision.value.status_code == 409
    assert workspace.rebuttal_entries == entries
    assert workspace.rebuttal_context["analysis"].get("reviewer_cards") == cards


def test_ambiguous_legacy_records_stay_readable_but_cannot_be_targeted(manuscript):
    """Preserve full duplicate IDs, avoiding an arbitrary target or an invented basis."""
    _, _, _, workspace, _, first, second = manuscript
    entries = [reply(first.id)["entry"], reply(second.id)["entry"]]
    publish(
        manuscript, {"type": "rebuttal", "entries": entries, "rendered_text": "Legacy submission"}
    )
    assert workspace.rebuttal_context["reply_review_versions"] == {}
    with pytest.raises(HTTPException) as ambiguous:
        publish(manuscript, reply(second.id))
    assert ambiguous.value.status_code == 409
    assert workspace.rebuttal_entries == entries
    assert workspace.rebuttal_context["rendered"]["needs_assembly"] is False


def test_previous_compliance_text_survives_without_a_rendered_mirror(manuscript):
    """Recover only recorded output and never generate a submission from entry contents."""
    db, _, _, workspace, _, first, _ = manuscript
    previous = {
        "rendered_text": "Historic response.\n",
        "findings": ["Earlier action"],
        "open_placeholders": ["Size"],
    }
    workspace.rebuttal_context = {
        **workspace.rebuttal_context,
        "strategy": {"format_plan": {"output_format": "text"}},
        "compliance": previous,
    }
    db.add(workspace)
    db.commit()
    publish(manuscript, reply(first.id))
    output = PaperWorkspaceSummary.model_validate(workspace).rebuttal_output
    assert output.text == previous["rendered_text"] and output.output_format == "text"
    assert output.findings == previous["findings"] and output.open_placeholders == ["Size"]
    assert output.needs_assembly and not output.ready_for_submission
    assert workspace.rebuttal_context["compliance"] == previous


@pytest.mark.parametrize("failure", ["/result.json", "/history/revisions/"])
def test_atomic_failure_allows_retry_with_same_key(manuscript, monkeypatch, failure):
    """Roll back the artifact, history and SQL state even if storage fails after writing."""
    db, _, storage, workspace, run, first, _ = manuscript
    request = request_for(db, workspace, reply(first.id))
    before = dict(storage.objects)
    upload = storage.upload

    def save(key, data, **kwargs):
        """Simulate an interrupted upload after the new object was created."""
        upload(key, data, **kwargs)
        if failure in key:
            raise OSError("Unavailable")

    with monkeypatch.context() as fake:
        fake.setattr(storage, "upload", save)
        with pytest.raises(OSError, match="Unavailable"):
            publish_revision(db, workspace, run, request)
    assert storage.objects == before
    assert workspace.rebuttal_entries == []
    assert paper_revision_history.current_state_hash(db, workspace) == request.base_revision
    assert publish_revision(db, workspace, run, request)["success"]


def test_native_revision_route_accepts_both_variants_and_replays_after_cache_loss(
    manuscript, monkeypatch
):
    """Use the authenticated runtime envelope with isolated SQL, storage and fake Redis."""
    from app.api.llm4ad import paper_runtime

    db, _, _, workspace, run, first, _ = manuscript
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
    with TestClient(app) as client:
        for artifact in (analysis(first.id, "q1"), reply(first.id, "answer", "q1")):
            request = request_for(db, workspace, artifact).model_dump(mode="json")
            request.update(workspace_id=str(workspace.id), run_id=str(run.id))
            assert client.post(route, json=request).status_code == 401
            response = client.post(route, json=request, headers=headers)
            assert response.status_code == 200
            assert response.json()["review_id"] == str(first.id)
            assert client.post(route, json=request, headers=headers).json() == response.json()
            db.expire_all()
        assert response.json()["entry_id"] == "answer"
        assert workspace.rebuttal_entries == [artifact["entry"]]
        request["artifact"]["entry"]["unknown"] = "Unexpected"
        assert client.post(route, json=request, headers=headers).status_code == 422


def test_updated_questions_flag_only_linked_replies_until_reviewed(manuscript):
    """Keep edited, retired and unchanged concerns distinct across incremental saves."""
    _, _, _, workspace, _, first, second = manuscript
    publish(manuscript, analysis(first.id, "one", "two", "three"))
    publish(manuscript, analysis(second.id, "four"))
    for issue in ("one", "two", "three", "four"):
        report = second if issue == "four" else first
        publish(manuscript, reply(report.id, f"reply-{issue}", issue))
    original = copy.deepcopy(workspace.rebuttal_entries)
    changed = analysis(first.id, "two", "one")
    changed["concerns"][1]["concern"] = "Revised question"
    publish(manuscript, changed)
    assert workspace.rebuttal_context.get("reply_concerns_changed") == ["reply-one", "reply-three"]
    assert workspace.rebuttal_entries == original
    publish(manuscript, reply(first.id, "reply-one", "one"))
    assert workspace.rebuttal_context["reply_concerns_changed"] == ["reply-three"]
    publish(
        manuscript,
        {
            "type": "rebuttal",
            "entries": [reply(first.id, "reply-one", "one")["entry"]],
            "rendered_text": "Reviewed final text.",
            "output_format": "text",
        },
    )
    assert not workspace.rebuttal_context.get("reply_concerns_changed")
