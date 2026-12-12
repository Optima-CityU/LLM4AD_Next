"""Versioned reviewer responses using SQLite, author endpoints and in-memory objects."""

from __future__ import annotations

import copy
import uuid

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app import models
from app.schemas.paper import PaperReviewCreate, PaperReviewUpdate
from app.schemas.paper_publication import parse_artifact, publication_schemas
from app.services import paper_revision_history, paper_service
from app.services.paper_publication import publish_revision
from tests.services.test_paper_publication import publication as publication
from tests.services.test_paper_publication import request_for
from tests.services.test_paper_publication_incremental import analysis, publish, reply
from tests.services.test_paper_publication_incremental import manuscript as manuscript
from tests.services.test_paper_rebuttal_flow import _check
from tests.services.test_paper_rebuttal_flow import author as author

CHAIR = {"type": "ac_summary", "message": "Dear AC, here are our clarifications."}


def summary(review_id, opening="Thank you."):
    """Request only the opening of a full response to an owned report."""
    return {"type": "reviewer_response", "review_id": str(review_id), "opening": opening}


def check(author, *entries, checked=True):
    """Verify or withdraw consent through the existing author-only endpoint."""
    snapshot = author.get("regions").json()
    for name in entries:
        request = _check(snapshot, f"rebuttal:{name}:response", checked)
        response = author.post("reply-checks", json=request)
        assert response.status_code == 200, response.text
        snapshot = response.json()
    return snapshot


def test_artifact_only_accepts_opening():
    """The agent cannot select entries, provide body text or issue checks."""
    artifact = summary(uuid.uuid4())
    assert parse_artifact(artifact).model_dump(mode="json") == artifact
    assert (
        "reviewer_response"
        in publication_schemas()["properties"]["artifact"]["anyOf"][0]["discriminator"]["mapping"]
    )
    for extra in (
        {"review_id": "Reviewer 1"},
        {"opening": "   "},
        {"text": "My rewrite"},
        {"reply_checks": {}},
        {"entry_ids": []},
        {"current": True},
        {"revision": "forged"},
    ):
        with pytest.raises(ValidationError):
            parse_artifact({**artifact, **extra})


def test_scope_order_verbatim_history_and_replay(manuscript, author):
    """Use stable IDs and issue order even when drafts arrived out of order."""
    db, user, storage, workspace, run, first, second = manuscript
    workspace.rebuttal_context = {
        **workspace.rebuttal_context,
        "intake": {"reviewer_sources": [{"review_id": str(first.id), "reviewer_id": "alias"}]},
    }
    db.commit()
    publish(manuscript, analysis(first.id, "a", "b", "c"))
    publish(manuscript, reply("alias", "last"))
    publish(manuscript, reply(first.id, "two", "b", "c"))
    publish(manuscript, reply(second.id, "other"))
    point = reply("alias", "one", "a")
    point["entry"]["response"] = "  0.001 ± 0.0002 精度\r\n**No new claim.**  "
    publish(manuscript, point)
    checked = check(author, "one", "two", "last")
    db.refresh(workspace)
    request = request_for(db, workspace, summary(first.id))
    result = publish_revision(db, workspace, run, request)
    identity = str(first.id)
    assert result["review_id"] == identity
    saved = workspace.rebuttal_context["reviewer_responses"][identity]
    text = "\n\n".join(
        [
            "Thank you.",
            point["entry"]["response"],
            "Response for two.\r\n",
            "Response for last.\r\n",
        ]
    )
    assert saved["text"] == text
    assert saved["source_version_id"] == str(workspace.active_source_version_id)
    assert saved["review_revision"] == first.revision
    assert [entry["id"] for entry in saved["answers"]] == ["one", "two", "last"]
    for entry in saved["answers"]:
        assert (
            entry["revision"]
            == _check(checked, f"rebuttal:{entry['id']}:response")["base_revision"]
        )
    regions = author.get("regions").json()
    assert regions["reviewer_responses"] == {
        identity: {
            "opening": "Thank you.",
            "text": text,
            "revision": saved["revision"],
            "current": True,
        }
    }
    assert regions["checked_region_ids"] == checked["checked_region_ids"]
    assert regions["ac_current"] is None
    history = paper_revision_history.get_history(db, user, workspace.id)
    assert (
        paper_revision_history.get_file(
            db,
            user,
            workspace.id,
            history.current_revision_id,
            f"outputs/reviewer-responses/{identity}.md",
        ).content
        == text
    )
    before = dict(storage.objects)
    db.expire_all()
    assert publish_revision(db, workspace, run, request) == result
    assert storage.objects == before


@pytest.mark.parametrize(
    "issue", ["empty", "missing", "partial", "foreign", "other", "blank", "duplicate"]
)
def test_refuse_incomplete_branch(manuscript, author, issue):
    """No approval can cover an unlinked, missing, empty or unchecked response."""
    db, _, _, workspace, _, first, second = manuscript
    if issue != "empty":
        publish(manuscript, analysis(first.id, "a", "b"))
        publish(manuscript, reply(first.id, "one", "a"))
        if issue != "missing":
            publish(manuscript, reply(first.id, "two", "b"))
        check(author, "one")
        db.refresh(workspace)
    if issue in {"blank", "duplicate"}:
        entries = copy.deepcopy(workspace.rebuttal_entries)
        if issue == "blank":
            entries[1]["response"] = "   "
        else:
            entries.append(entries[0])
        workspace.rebuttal_entries = entries
        db.commit()
    target = {"foreign": uuid.uuid4(), "other": second.id}.get(issue, first.id)
    with pytest.raises(HTTPException) as error:
        publish(manuscript, summary(target))
    assert error.value.status_code == (422 if issue == "foreign" else 409)
    assert not workspace.rebuttal_context.get("reviewer_responses")


@pytest.fixture
def assembled(manuscript, author):
    """Save two independent verified responses and a dependent AC letter."""
    db, _, _, workspace, _, first, second = manuscript
    for report, key in ((first, "one"), (second, "two")):
        publish(manuscript, reply(report.id, key))
        check(author, key)
        db.refresh(workspace)
        publish(manuscript, summary(report.id))
    publish(manuscript, CHAIR)
    return manuscript


@pytest.mark.parametrize(
    "change", ["revoke", "answer", "review", "pending", "replacement", "added", "source"]
)
def test_invalidation_keeps_previous_text_and_sibling(assembled, author, change):
    """Only affected branches require a new summary and fresh AC sources."""
    db, user, _, workspace, _, first, second = assembled
    before = author.get("regions").json()
    assert before["ac_current"] is True
    old = before["reviewer_responses"]
    if change == "revoke":
        assert check(author, "one", checked=False)["ac_current"] is False
        check(author, "one")
    elif change == "answer":
        artifact = reply(first.id, "one")
        artifact["entry"]["response"] = "Corrected."
        publish(assembled, artifact)
        check(author, "one")
    elif change == "review":
        paper_service.update_reviewer_feedback(
            db, user, first.id, PaperReviewUpdate(content="More detail?", reviewer_label="Reviewer")
        )
    elif change == "pending":
        publish(assembled, analysis(first.id, "added"))
    elif change == "replacement":
        publish(assembled, summary(first.id, "New opening."))
    elif change == "added":
        paper_service.attach_reviewer_feedback(
            db, user, workspace.active_source_version_id, PaperReviewCreate(content="Third review")
        )
    else:
        source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
        paper_service._create_source_version(
            db, workspace, [("new.tex", b"New")], parent=source, change_summary="Updated source"
        )
    after = author.get("regions").json()
    assert after["ac_current"] is False
    new = after["reviewer_responses"]
    assert new[str(second.id)] == {**old[str(second.id)], "current": change != "source"}
    if change == "replacement":
        assert new[str(first.id)]["current"] is True
        assert new[str(first.id)]["revision"] != old[str(first.id)]["revision"]
    else:
        assert new[str(first.id)] == {**old[str(first.id)], "current": change == "added"}
        db.refresh(workspace)
        with pytest.raises(HTTPException) as error:
            publish(assembled, CHAIR)
        assert error.value.status_code == 409
    assert workspace.chair_message == CHAIR["message"]


def test_linked_shared_response_is_included_once_and_requires_its_own_check(manuscript, author):
    """A global answer with explicit links cannot silently cover a pending question."""
    db, _, _, workspace, _, first, second = manuscript
    publish(manuscript, analysis(first.id, "q1", "q2", "q3"))
    publish(manuscript, analysis(second.id, "q4"))
    publish(
        manuscript,
        {
            "type": "rebuttal",
            "entries": [reply(first.id, "one", "q1")["entry"]],
            "global_response": {
                "title": "Shared answer",
                "response": "We used a fixed split.",
                "concern_ids": ["q2", "q3"],
                "evidence_status": "verified",
            },
            "rendered_text": "Existing standalone submission",
        },
    )
    check(author, "one")
    db.refresh(workspace)
    with pytest.raises(HTTPException) as incomplete:
        publish(manuscript, summary(first.id))
    assert incomplete.value.status_code == 409
    db.rollback()
    check(author, "global")
    db.refresh(workspace)
    publish(manuscript, summary(first.id))
    response = workspace.rebuttal_context["reviewer_responses"][str(first.id)]
    assert response["text"] == "Thank you.\n\nResponse for one.\r\n\n\nWe used a fixed split."
    assert workspace.rebuttal_context["rendered"]["text"] == "Existing standalone submission"
    with pytest.raises(HTTPException) as missing:
        publish(manuscript, summary(second.id))
    assert missing.value.status_code == 409
    with pytest.raises(HTTPException) as blocked:
        publish(manuscript, CHAIR)
    assert blocked.value.status_code == 409


def test_standalone_chair_and_legacy_unverified_draft(manuscript, author):
    """An independent letter stays readable without invented provenance."""
    db, _, _, workspace, _, first, _ = manuscript
    publish(manuscript, CHAIR)
    assert author.get("regions").json()["ac_current"] is None
    workspace.rebuttal_context = {
        **workspace.rebuttal_context,
        "reviewer_responses": {str(first.id): {"text": "Old copy", "current": True}},
    }
    db.commit()
    snapshot = author.get("regions").json()
    assert snapshot["ac_current"] is None
    assert snapshot["reviewer_responses"][str(first.id)] == {
        "opening": "",
        "text": "Old copy",
        "revision": "",
        "current": False,
    }


def test_revocation_in_another_session_blocks_inflight_publication(assembled, author):
    """Revalidate consent under lock even when the document base did not change."""
    db, _, storage, workspace, run, first, _ = assembled
    requests = [
        request_for(db, workspace, artifact) for artifact in (summary(first.id, "Updated."), CHAIR)
    ]
    checked = check(author, "one")
    assert checked["ac_current"] is True
    check(author, "one", checked=False)
    before = dict(storage.objects)
    assert requests[0].base_revision == paper_revision_history.current_state_hash(db, workspace)
    for request in requests:
        with pytest.raises(HTTPException) as withdrawn:
            publish_revision(db, workspace, run, request)
        assert withdrawn.value.status_code == 409
    assert storage.objects == before
    assert author.get("regions").json()["checked_region_ids"] == ["rebuttal:two:response"]


def test_report_change_in_other_session_never_promotes_an_old_opening(assembled, author):
    """Exclude stale review objects from the optimistic publication guard."""
    from sqlmodel import Session

    db, user, storage, workspace, run, first, _ = assembled
    request = request_for(db, workspace, summary(first.id, "Based on prior report."))
    original = first.revision
    with Session(db.get_bind()) as other:
        paper_service.update_reviewer_feedback(
            other,
            user,
            first.id,
            PaperReviewUpdate(content="New question", reviewer_label="Reviewer"),
        )
    check(author, "one")
    before = dict(storage.objects)
    with pytest.raises(HTTPException) as stale:
        publish_revision(db, workspace, run, request)
    assert stale.value.status_code == 409
    assert stale.value.detail["revision"] != request.base_revision
    assert first.revision != original
    assert storage.objects == before


@pytest.mark.parametrize("artifact", ["reviewer_response", "ac_summary"])
def test_failed_history_write_is_atomic(assembled, author, monkeypatch, artifact):
    """On interrupted publication keep old summaries, AC sources and author confirmations."""
    db, _, storage, workspace, run, first, _ = assembled
    replacement = (
        summary(first.id, "Updated.")
        if artifact == "reviewer_response"
        else {**CHAIR, "message": "Updated."}
    )
    request = request_for(db, workspace, replacement)
    before = author.get("regions").json()
    db.refresh(workspace)
    context = copy.deepcopy(workspace.rebuttal_context)
    files = dict(storage.objects)
    upload = storage.upload

    def fail(key, data, **kwargs):
        """Interrupt the history write after object creation."""
        upload(key, data, **kwargs)
        if "/history/revisions/" in key:
            raise OSError("Interrupted history write")

    monkeypatch.setattr(storage, "upload", fail)
    with pytest.raises(OSError, match="Interrupted history write"):
        publish_revision(db, workspace, run, request)
    db.refresh(workspace)
    assert workspace.rebuttal_context == context
    assert author.get("regions").json() == before
    assert files == storage.objects
    monkeypatch.setattr(storage, "upload", upload)
    assert publish_revision(db, workspace, run, request)["success"]


def test_branch_publication_never_marks_a_stale_whole_submission_ready(manuscript, author):
    """Finishing one branch cannot promote the old submission or replace its stage receipt."""
    db, user, _, workspace, _, first, _ = manuscript
    publish(
        manuscript,
        {
            "type": "rebuttal",
            "rendered_text": "A prior combined submission.",
            "entries": [reply(first.id, "one")["entry"]],
        },
    )
    check(author, "one")
    db.refresh(workspace)
    paper_service.attach_reviewer_feedback(
        db, user, workspace.active_source_version_id, PaperReviewCreate(content="Another review")
    )
    stage = copy.deepcopy(workspace.proposal_stage_states["autorebuttal"])
    assert not workspace.rebuttal_output["ready_for_submission"]
    publish(manuscript, summary(first.id))
    assert workspace.proposal_stage_states["autorebuttal"] == stage
    assert not workspace.rebuttal_output["ready_for_submission"]


def test_runtime_publication_cannot_create_or_forge_author_checks(manuscript, author, monkeypatch):
    """Only the author route can supply the checks used by the real runtime endpoint."""
    from unittest.mock import AsyncMock

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api.llm4ad import paper_runtime

    db, _, _, workspace, run, first, _ = manuscript
    publish(manuscript, reply(first.id, "one"))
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
    request = request_for(db, workspace, summary(first.id)).model_dump(mode="json")
    request.update(workspace_id=str(workspace.id), run_id=str(run.id))
    with TestClient(app) as client:
        assert client.post(route, json=request).status_code == 401
        forged = copy.deepcopy(request)
        forged["artifact"]["checked_region_ids"] = ["rebuttal:one:response"]
        assert client.post(route, json=forged, headers=headers).status_code == 422
        assert client.post(route, json=request, headers=headers).status_code == 409
        assert not author.get("regions").json()["checked_region_ids"]
        check(author, "one")
        result = client.post(route, json=request, headers=headers)
        assert result.status_code == 200, result.text
        assert result.json()["review_id"] == str(first.id)
        assert client.post(route, json=request, headers=headers).json() == result.json()
    snapshot = author.get("regions").json()
    assert snapshot["reviewer_responses"][str(first.id)]["current"]
    assert snapshot["checked_region_ids"] == ["rebuttal:one:response"]
