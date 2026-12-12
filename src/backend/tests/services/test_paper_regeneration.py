"""Guarded regeneration using author HTTP routes and isolated SQLite and object storage."""

import copy
import uuid

import pytest

from app.schemas.paper_revision_history import PaperHistoryRestoreRequest
from app.services import paper_revision_history as history
from tests.services.test_paper_publication import publication as publication
from tests.services.test_paper_publication_incremental import analysis, publish, reply
from tests.services.test_paper_publication_incremental import manuscript as manuscript
from tests.services.test_paper_rebuttal_flow import author as author
from tests.services.test_paper_rebuttal_flow import responses as responses
from tests.services.test_paper_reviewer_responses import CHAIR, check, summary

URL = "rebuttal-regeneration"


def body(workspace, review=None):
    """Build a non-mutating preview with an explicit scope."""
    return {
        "source_version_id": str(workspace.active_source_version_id),
        "review_id": str(review.id) if review else None,
        "base_revision": None,
    }


def preview(client, data):
    """Record the exact token needed to commit the operation."""
    result = client.post(URL, json=data)
    assert result.status_code == 200, result.text
    info = result.json()
    assert not info["checkpoint_id"]
    return {**data, "base_revision": info["revision"]}, info


def branches(fixture, client):
    """Create independently confirmed branches and downstream documents."""
    _, _, _, _, _, a, b = fixture
    for review, key in [(a, "a"), (b, "b")]:
        publish(fixture, analysis(review.id, key))
        publish(fixture, reply(review.id, key, key))
    check(client, "a", "b")
    for review in (a, b):
        publish(fixture, summary(review.id))
    publish(fixture, CHAIR)


@pytest.mark.parametrize("all_reports", [False, True])
def test_scope_recovery_and_consent(manuscript, author, all_reports):
    """Preserve originals, unrelated reviewer work, and a restorable prior version."""
    db, user, storage, ws, _, first, second = manuscript
    branches(manuscript, author)
    db.refresh(ws)
    ws.rebuttal_context = {
        **ws.rebuttal_context,
        "intake": {"constraints": {"author_notes": ["Keep this"]}},
        "citation_matches": {k: {} for k in ["entry:a", "entry:b", "concern:a", "chair"]},
    }
    db.commit()
    original = copy.deepcopy(ws.rebuttal_entries)
    previous = history.current_state_hash(db, ws)
    keys = set(storage.objects)
    source = ws.active_source_version_id
    request, plan = preview(author, body(ws, None if all_reports else first))
    assert set(storage.objects) == keys
    assert plan["clears_chair"] and plan["has_work"]
    assert plan["reply_count"] == plan["summary_count"] == plan["concern_count"] == (2 if all_reports else 1)
    assert set(plan["review_ids"]) == ({str(first.id), str(second.id)} if all_reports else {str(first.id)})
    result = author.post(URL, json=request)
    assert result.status_code == 200, result.text
    assert author.post(URL, json=request).status_code == 409
    db.refresh(ws)
    assert ws.active_source_version_id == source
    assert ws.rebuttal_entries == ([] if all_reports else original[1:])
    ctx = ws.rebuttal_context
    assert ctx["intake"]["constraints"]["author_notes"] == ["Keep this"]
    assert not ws.chair_message and not ctx.get("ac_summary_sources")
    assert not ctx.get("rendered", {}).get("text")
    assert set(ctx.get("citation_matches", {})) == (set() if all_reports else {"entry:b"})
    snapshot = author.get("regions").json()
    assert len([r for r in snapshot["regions"] if r["kind"] == "review_original"]) == 2
    assert snapshot["checked_region_ids"] == ([] if all_reports else ["rebuttal:b:response"])
    assert str(first.id) not in snapshot["reviewer_responses"]
    if not all_reports:
        assert snapshot["reviewer_responses"][str(second.id)]["current"]
    checkpoint = result.json()["checkpoint_id"]
    assert any(r.id == checkpoint and r.state_hash == previous for r in history.get_history(db, user, ws.id).revisions)
    history.restore_revision(
        db, user, ws.id, checkpoint, PaperHistoryRestoreRequest(expected_state_hash=history.current_state_hash(db, ws))
    )
    db.refresh(ws)
    assert ws.rebuttal_entries == original and ws.chair_message == CHAIR["message"]


def test_shared_links_and_same_id_no_confirmation_revival(responses, author):
    """Keep the shared draft for its other reviewer and invalidate superseded evidence."""
    db, _, _, ws, _, a, _ = responses
    check(author, "one", "two", "global")
    request, info = preview(author, body(ws, a))
    assert info["shared_changed"] and info["clears_full"]
    assert author.post(URL, json=request).status_code == 200
    db.refresh(ws)
    assert ws.rebuttal_output["global_response"]["concern_ids"] == ["q2"]
    assert not ws.rebuttal_output["text"] and not ws.rebuttal_output["ready_for_submission"]
    publish(responses, analysis(a.id, "q1"))
    publish(responses, reply(a.id, "one", "q1"))
    assert author.get("regions").json()["checked_region_ids"] == ["rebuttal:two:response"]


def test_exact_basis_and_required_scope(responses, author):
    """Reject omitted scope, wrong source, scope switching and concurrent author approval."""
    db, _, _, ws, _, a, b = responses
    request, _ = preview(author, body(ws, a))
    for key in request:
        assert author.post(URL, json={k: v for k, v in request.items() if k != key}).status_code == 422
    for value in (str(b.id), None, str(uuid.uuid4())):
        assert author.post(URL, json={**request, "review_id": value}).status_code == 409
    assert author.post(URL, json={**request, "source_version_id": str(uuid.uuid4())}).status_code == 409
    check(author, "one")
    assert author.post(URL, json=request).status_code == 409
    db.refresh(ws)
    assert len(ws.rebuttal_entries) == 2


def test_failed_region_write_rolls_back(responses, author, monkeypatch):
    """Restore all current data and remove uncommitted history if snapshot storage fails."""
    db, _, storage, ws, *_ = responses
    # Initialize immutable review archives as the reader does on first open.
    assert author.get("regions").status_code == 200
    request, _ = preview(author, body(ws))
    previous = history.current_state_hash(db, ws)
    keys = set(storage.objects)
    upload = storage.upload

    def fail(key, *args, **kwargs):
        if "/regions/snapshots/" in key:
            raise OSError("simulated snapshot error")
        upload(key, *args, **kwargs)

    monkeypatch.setattr(storage, "upload", fail)
    with pytest.raises(OSError, match="simulated snapshot"):
        author.post(URL, json=request)
    db.refresh(ws)
    assert history.current_state_hash(db, ws) == previous
    assert set(storage.objects) == keys


def test_alias_and_legacy_history(manuscript, author):
    """Explicit aliases work even if both human-readable labels are identical."""
    db, _, _, ws, _, first, second = manuscript
    ws.rebuttal_context = {
        **ws.rebuttal_context,
        "intake": {"reviewer_sources": [{"review_id": str(first.id), "reviewer_id": "r1"}]},
        "paper_metadata": {"title": "Keep my title", "origin": "author"},
    }
    db.commit()
    publish(manuscript, reply("r1", "first"))
    publish(manuscript, reply(second.id, "second"))
    db.refresh(ws)
    request, info = preview(author, body(ws, first))
    assert info["reply_count"] == 1
    assert author.post(URL, json=request).status_code == 200
    db.refresh(ws)
    assert ws.rebuttal_context["paper_metadata"]["title"] == "Keep my title"
    assert [entry["id"] for entry in ws.rebuttal_entries] == ["second"]
    nothing, plan = preview(author, body(ws, first))
    assert not plan["has_work"]
    assert author.post(URL, json=nothing).status_code == 409


def test_legacy_full_only_and_unrelated_controls(manuscript, author):
    """A previously compiled response can be removed without touching reviewer input."""
    db, _, _, ws, *_ = manuscript
    ws.rebuttal_context = {
        **ws.rebuttal_context,
        "compliance": {"rendered_text": "Old combined output"},
        "strategy": {"format_plan": {}},
        "research_progress": {"stage": "preserved"},
    }
    db.commit()
    request, info = preview(author, body(ws))
    assert info["has_work"] and info["clears_full"]
    assert author.post(URL, json=request).status_code == 200
    db.refresh(ws)
    assert not {"compliance", "strategy"}.intersection(ws.rebuttal_context)
    assert ws.rebuttal_context["research_progress"] == {"stage": "preserved"}
