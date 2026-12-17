"""Manuscript response approvals using SQLite and isolated in-memory evidence."""

from __future__ import annotations

import copy
import hashlib
import json
import uuid

import pytest
from fastapi import HTTPException
from sqlmodel import Session

from app import models
from app.schemas import paper_regions as schemas
from app.services import paper_annotation_batches as batches
from app.services import paper_regions as regions_service
from app.services import paper_revision_history as history
from app.services import paper_service
from tests.services.test_paper_annotation_batches import (
    _apply,
    _candidate,
    _client,
    _create,
    _install_history,
    _item,
    _request,
    _snapshot,
    _source_state,
    _stored_batch,
)
from tests.services.test_paper_regions import queue, region
from tests.services.test_paper_regions import regions as regions

ENTRY = "rebuttal:entry-1:response"
SECOND = "rebuttal:entry-2:response"
GLOBAL = "rebuttal:global:response"
FIRST_TEXT = "A😀B old text old text C"
SECOND_TEXT = "R2 response.\r\nMore evidence."
SHARED_TEXT = "Global response"
SUBMISSION = f"Opening.\n{SHARED_TEXT}\n\n{FIRST_TEXT}\n\n{SECOND_TEXT}\nClosing."


@pytest.fixture
def replies(regions):
    """Provide two owned reports, an explicit alias, shared evidence and prior output."""
    db, _user, workspace, first, storage, _engine = regions
    first.content_hash = hashlib.sha256(storage.download(first.object_key)).hexdigest()
    second = models.PaperReview(
        workspace_id=workspace.id,
        source_version_id=workspace.active_source_version_id,
        reviewer_label=first.reviewer_label,
        title="Second report",
        object_key="second.md",
        content_hash=hashlib.sha256(b"Tell us more.").hexdigest(),
    )
    storage.upload(second.object_key, b"Tell us more.")
    entries = copy.deepcopy(workspace.rebuttal_entries)
    entries[0]["concern_ids"] = ["r1-w1"]
    entries.append(
        {
            "id": "entry-2",
            "reviewer_id": "reviewer-B",
            "concern_ids": ["r2-q1"],
            "title": "Evidence",
            "response": SECOND_TEXT,
        }
    )
    context = copy.deepcopy(workspace.rebuttal_context)
    context["intake"]["reviewer_sources"] = [
        {"review_id": str(second.id), "reviewer_id": "reviewer-B"}
    ]
    context["analysis"]["concerns"].append(
        {"id": "r2-q1", "reviewer_id": "reviewer-B", "concern": "Tell us more."}
    )
    context["reply_review_versions"] = {
        "entry-1": first.content_hash,
        "entry-2": second.content_hash,
    }
    context["rendered"].update(text=SUBMISSION, output_format="markdown", ready_for_submission=True)
    context["rendered"]["global_response"]["concern_ids"] = ["r1-w1", "r2-q1"]
    workspace.rebuttal_context = context
    workspace.rebuttal_entries = entries
    workspace.proposal_stage_states = {
        stage: {"status": "ready"} for stage in ("rebuttal_baseline", "autorebuttal", "ac_summary")
    }
    db.add_all([first, second, workspace])
    db.commit()
    _snapshot(regions)
    return regions


def _items(fixture):
    """Select one passage after an emoji, one full answer and one shared response."""
    return [
        _item(region(fixture, ENTRY), "old text", 1),
        _item(region(fixture, SECOND)),
        _item(region(fixture, GLOBAL), SHARED_TEXT),
    ]


def _edit(fixture, target, content):
    """Submit one optimistic author edit at the captured region revision."""
    db, user, workspace, *_ = fixture
    return regions_service.patch_region(
        db,
        user,
        workspace.id,
        target.id,
        schemas.PaperRegionPatch(base_revision=target.revision, content=content),
    )


def _publish(fixture, candidate):
    """Store all suggestions without approving them or opening a live conversation."""
    return _candidate(fixture, candidate, ["new text", "New second", "New shared"])


def test_manuscript_routes_and_runtime_use_one_receipt_without_publishing(replies):
    """Queue a single typed batch, claim it and return one candidate per immutable ID."""
    db, user, workspace, *_ = replies
    root = f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/annotation-batches"
    payload = _request(_items(replies)).model_dump(mode="json")
    original = copy.deepcopy(workspace.rebuttal_entries)
    before = history.get_history(db, user, workspace.id)
    with _client(replies) as client:
        created = client.post(root, json=payload)
        assert created.status_code == 200, created.text
        batch = created.json()
        assert json.loads(batch["prompt"].split("\n")[-1])["request_id"] == batch["id"]
        assert "read_annotation_batch(request_id)" in batch["prompt"]
        assert "propose_annotation_batch(request_id, changes=" in batch["prompt"]
        assert "chapter" not in batch["prompt"]
        assert "Dear chair" not in batch["prompt"]
        assert [item["original_text"] for item in batch["items"]] == [
            "old text",
            SECOND_TEXT,
            SHARED_TEXT,
        ]
        assert client.post(root, json=payload).json() == batch
        assert client.post(root, json={**payload, "instruction": "Other"}).status_code == 409
        assert client.post(f"{root}/{batch['id']}/dispatch").json()["state"] == "dispatched"
        claimed = regions_service.runtime_operation(
            db, user, workspace.id, "read_batch", batch["id"]
        )
        assert claimed["state"] == "processing"
        changes = [
            schemas.PaperAnnotationChange(annotation_id=item["id"], replacement_text=f"new-{i}")
            for i, item in enumerate(batch["items"])
        ]
        result = regions_service.runtime_operation(
            db, user, workspace.id, "propose_batch", batch["id"], changes=changes[::-1]
        )
        assert result["state"] == "candidate"
        assert [item["replacement_text"] for item in result["items"]] == ["new-0", "new-1", "new-2"]
        assert (
            regions_service.runtime_operation(
                db, user, workspace.id, "propose_batch", batch["id"], changes=changes
            )
            == result
        )
        assert history.get_history(db, user, workspace.id) == before
        assert workspace.rebuttal_entries == original
        assert client.post(f"{root}/{batch['id']}/reject").json()["state"] == "rejected"
        with pytest.raises(HTTPException) as late:
            regions_service.runtime_operation(
                db, user, workspace.id, "propose_batch", batch["id"], changes=changes
            )
        assert late.value.status_code == 409
    assert len(_snapshot(replies).batches) == 1
    assert workspace.rebuttal_context["rendered"]["text"] == SUBMISSION


def test_approval_is_one_author_revision_with_exact_original_offsets(replies, monkeypatch):
    """Use original offsets across response bodies without cascading replacement text."""
    db, user, workspace, first, storage, *_ = replies
    original_source = _source_state(replies)
    evidence = storage.download(first.object_key)
    initial = copy.deepcopy(workspace.rebuttal_context)
    items = [*_items(replies), _item(region(replies, ENTRY), "old text", 0)]
    candidate = _candidate(
        replies, _create(replies, items), [SECOND_TEXT, "New R2", "New global", "X😀"]
    )
    before = history.get_history(db, user, workspace.id)

    def forbid_source_writes(*_args, **_kwargs):
        """Fail any attempt to use the source mutation or source mirror path."""
        pytest.fail("A response edit must never write manuscript sources")

    monkeypatch.setattr(paper_service, "_persist_source_entries", forbid_source_writes)
    monkeypatch.setattr(
        paper_service, "_sync_paper_workspace_source_best_effort", forbid_source_writes
    )
    monkeypatch.setattr(paper_service, "sync_paper_workspace_source", forbid_source_writes)
    applied = _apply(replies, candidate)
    assert applied.state == "applied"
    assert applied.items == candidate.items
    assert _apply(replies, candidate, [item.id for item in reversed(candidate.items)]) == applied
    after = history.get_history(db, user, workspace.id)
    assert len(after.revisions) == len(before.revisions) + 1
    assert after.current_revision_id != before.current_revision_id
    assert (
        history.get_file(
            db, user, workspace.id, before.current_revision_id, "outputs/rebuttal.md"
        ).content
        == SUBMISSION
    )
    assert _source_state(replies) == original_source
    assert storage.download(first.object_key) == evidence
    assert [entry["response"] for entry in workspace.rebuttal_entries] == [
        f"A😀B X😀 {SECOND_TEXT} C",
        "New R2",
    ]
    rendered = workspace.rebuttal_context["rendered"]
    assert (
        rendered["text"] == f"Opening.\nNew global\n\nA😀B X😀 {SECOND_TEXT} C\n\nNew R2\nClosing."
    )
    assert not rendered.get("needs_assembly")
    assert rendered["global_response"]["response"] == "New global"
    for key in ("analysis", "reply_review_versions", "chair_message", "baseline", "intake"):
        assert workspace.rebuttal_context[key] == initial[key]
    assert workspace.proposal_stage_states["rebuttal_baseline"]["status"] == "ready"
    assert workspace.proposal_stage_states["autorebuttal"]["status"] == "stale"
    path = (
        paper_service.paper_workspace_root(user.id, workspace.id)
        / ".research/rebuttal/context.json"
    )
    assert json.loads(path.read_text())["entries"] == workspace.rebuttal_entries


def test_selective_approval_retains_unchosen_annotations_and_exact_replays(replies):
    """Retain all candidate work while saving only the authorized response once."""
    db, user, workspace, *_ = replies
    second = region(replies, SECOND)
    request = _request(_items(replies))
    batch = batches.create_batch(db, user, workspace.id, request)
    candidate = _publish(replies, batch)
    chosen = [batch.items[0].id]
    root = f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/annotation-batches/{batch.id}"
    with _client(replies) as client:
        response = client.post(f"{root}/apply", json={"annotation_ids": [str(chosen[0])]})
        assert response.status_code == 200, response.text
    receipt = _stored_batch(replies, batch.id)
    assert receipt.applied_annotation_ids == chosen
    assert receipt.items == candidate.items
    assert _apply(replies, candidate, chosen) == receipt
    assert batches.create_batch(db, user, workspace.id, request) == receipt
    with pytest.raises(HTTPException) as conflict:
        _apply(replies, candidate, [candidate.items[1].id])
    assert conflict.value.status_code == 409
    assert region(replies, ENTRY).content == "A😀B old text new text C"
    assert region(replies, SECOND) == second
    assert region(replies, GLOBAL).content == SHARED_TEXT
    assert _create(replies, [_item(second)]).state == "queued"


@pytest.mark.parametrize("change", ["edit", "delete", "reassign", "report", "basis"])
def test_stale_sibling_rejects_whole_selection_but_preserves_current_item(replies, change):
    """Refuse stale, removed or reassigned targets while allowing a valid sibling."""
    db, user, workspace, *_ = replies
    candidate = _publish(replies, _create(replies, _items(replies)))
    if change == "edit":
        _edit(replies, region(replies, SECOND), "Author's latest")
    elif change == "report":
        review_id = workspace.rebuttal_context["intake"]["reviewer_sources"][0]["review_id"]
        _edit(replies, region(replies, f"review:{review_id}"), "Changed second report")
        assert region(replies, GLOBAL).revision != candidate.items[2].base_revision
    else:
        entries = copy.deepcopy(workspace.rebuttal_entries)
        if change == "delete":
            entries.pop()
        elif change == "reassign":
            entries[1]["reviewer_id"] = entries[0]["reviewer_id"]
        else:
            context = copy.deepcopy(workspace.rebuttal_context)
            context["reply_review_versions"]["entry-2"] = "another-base"
            workspace.rebuttal_context = context
        workspace.rebuttal_entries = entries
        db.add(workspace)
        db.commit()
    stored = _stored_batch(replies, candidate.id)
    assert stored.state == "candidate"
    before = history.get_history(db, user, workspace.id)
    with pytest.raises(HTTPException) as conflict:
        _apply(replies, candidate, [item.id for item in candidate.items[:2]])
    assert conflict.value.status_code == 409
    assert history.get_history(db, user, workspace.id) == before
    assert region(replies, ENTRY).content == FIRST_TEXT
    current = copy.deepcopy(workspace.rebuttal_entries)
    receipt = _apply(replies, candidate, [candidate.items[0].id])
    assert receipt.state == "applied"
    assert receipt.items == candidate.items
    assert workspace.rebuttal_entries[1:] == current[1:]


def test_reorder_keeps_stable_identity_and_approves_original_target(replies):
    """Resolve an answer by ID under lock even when its array position changes."""
    db, _user, workspace, *_ = replies
    candidate = _candidate(replies, _create(replies, _items(replies)[:1]), ["Edited"])
    workspace.rebuttal_entries = workspace.rebuttal_entries[::-1]
    db.add(workspace)
    db.commit()
    _apply(replies, candidate)
    assert workspace.rebuttal_entries[0]["response"] == SECOND_TEXT
    assert workspace.rebuttal_entries[1]["response"] == "A😀B old text Edited C"


@pytest.mark.parametrize("action", ["patch", "candidate"])
def test_report_change_blocks_stale_local_response_and_preserves_review_basis(replies, action):
    """Require current evidence and keep the prior basis when editing the new version."""
    db, user, workspace, first, *_ = replies
    old = region(replies, ENTRY)
    versions = copy.deepcopy(workspace.rebuttal_context["reply_review_versions"])
    request = queue(replies, old)
    regions_service.propose_candidate(db, user, workspace.id, request.id, "old response")
    second = region(replies, SECOND)
    _edit(replies, region(replies, f"review:{first.id}"), "Updated first report")
    with pytest.raises(HTTPException) as conflict:
        if action == "patch":
            _edit(replies, old, "old edit")
        else:
            regions_service.apply_request(
                db,
                user,
                workspace.id,
                request.id,
                schemas.PaperRegionApply(base_revision=old.revision),
            )
    assert conflict.value.status_code == 409
    assert region(replies, SECOND) == second
    current = region(replies, ENTRY)
    assert current.revision != old.revision
    assert current.content == FIRST_TEXT
    _edit(replies, current, "Author's own reply")
    assert workspace.rebuttal_context["reply_review_versions"] == versions


@pytest.mark.parametrize("failure", ["snapshot", "history"])
def test_failed_receipt_or_revision_rolls_back_all_responses(replies, monkeypatch, failure):
    """Rollback must preserve the candidate, revision and every canonical field."""
    db, user, workspace, _review, storage, engine = replies
    candidate = _publish(replies, _create(replies, _items(replies)))
    original = copy.deepcopy(workspace.rebuttal_entries)
    context = copy.deepcopy(workspace.rebuttal_context)
    workspace_id = workspace.id
    upload = storage.upload

    def fail_upload(key, data, **kwargs):
        """Simulate a failure at one immutable publication boundary."""
        if ("/history/revisions/" if failure == "history" else "/regions/snapshots/") in key:
            raise OSError("Offline")
        upload(key, data, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(storage, "upload", fail_upload)
        with pytest.raises(OSError, match="Offline"):
            _apply(replies, candidate)
    with Session(engine) as fresh:
        actual = fresh.get(models.PaperWorkspace, workspace_id)
        assert actual.rebuttal_entries == original
        assert actual.rebuttal_context == context
        assert regions_service.get_snapshot(fresh, user, workspace_id).batches == [candidate]
    assert _apply(replies, candidate).state == "applied"


@pytest.mark.parametrize(
    "invalid", ["title", "shared_title", "full", "review", "chair", "concern", "unknown"]
)
def test_only_saved_manuscript_response_bodies_can_be_batched(replies, invalid):
    """Reject nonresponse targets even alongside a legitimate annotation."""
    _db, _user, _workspace, review, *_ = replies
    identity = {
        "title": "rebuttal:entry-1:title",
        "shared_title": "rebuttal:global:title",
        "full": "rebuttal:rendered",
        "review": f"review:{review.id}",
        "chair": "chair:message",
        "concern": "concern:r1-w1:concern",
        "unknown": ENTRY,
    }[invalid]
    item = _item(region(replies, identity))
    if invalid == "unknown":
        item["region_id"] = "proposal:paper.md"
    with pytest.raises(HTTPException) as error:
        _create(replies, [_item(region(replies, SECOND)), item])
    assert error.value.status_code == (404 if invalid == "unknown" else 422)
    assert _snapshot(replies).batches == []


@pytest.mark.parametrize("invalid", ["split", "wrong", "overlap", "whole"])
def test_response_selection_rejects_imprecise_or_overlapping_utf16(replies, invalid):
    """A bad span prevents the entire batch from entering the conversation."""
    target = region(replies, ENTRY)
    bad = _item(target, "old text")
    if invalid == "split":
        bad["selection"] = {"start": 1, "end": 2, "original_text": "😀"}
    elif invalid == "wrong":
        bad["selection"]["original_text"] = "stale"
    elif invalid == "overlap":
        bad = _item(target, "text old")
    else:
        bad["selection"] = None
    with pytest.raises(HTTPException) as error:
        _create(replies, [_item(target, "old text", 1), bad])
    assert error.value.status_code == (409 if invalid in {"split", "wrong"} else 422)
    assert not _snapshot(replies).batches


def test_other_owner_or_workspace_cannot_claim_or_apply(replies):
    """Hide all private items even if a valid batch ID or revision was copied."""
    db, user, workspace, *_ = replies
    stranger = models.User(email="outsider@example.com", hashed_password="unused")
    other = models.PaperWorkspace(title="Unrelated", user_id=user.id, mode="manuscript")
    db.add(other)
    db.commit()
    candidate = _publish(replies, _create(replies, _items(replies)))
    for owner, identity in [(stranger, workspace.id), (user, other.id)]:
        with pytest.raises(HTTPException) as missing:
            batches.read_batch(db, owner, identity, candidate.id)
        assert missing.value.status_code == 404
        with pytest.raises(HTTPException) as missing:
            batches.apply_batch(
                db,
                owner,
                identity,
                candidate.id,
                schemas.PaperAnnotationApply(annotation_ids=[candidate.items[0].id]),
            )
        assert missing.value.status_code == 404
    assert _stored_batch(replies, candidate.id) == candidate


@pytest.mark.parametrize("failure", ["missing", "repeated", "already_stale", "same_body", "nested"])
def test_ambiguous_assembly_never_partially_rewrites_old_submission(replies, failure):
    """Preserve the complete last submission if a single mapping is uncertain."""
    db, _user, workspace, *_ = replies
    context = copy.deepcopy(workspace.rebuttal_context)
    rendered = context["rendered"]
    if failure == "missing":
        rendered["text"] = SUBMISSION.replace(SECOND_TEXT, "")
    elif failure == "repeated":
        rendered["text"] += SECOND_TEXT
    elif failure == "already_stale":
        rendered["needs_assembly"] = True
    elif failure == "same_body":
        rendered["global_response"]["response"] = FIRST_TEXT
    else:
        rendered["global_response"]["response"] = "old text old text"
    workspace.rebuttal_context = context
    db.add(workspace)
    db.commit()
    items = [_item(region(replies, ENTRY), "old text", 1), _item(region(replies, SECOND))]
    candidate = _candidate(replies, _create(replies, items), ["revised", "New"])
    _apply(replies, candidate)
    assert workspace.rebuttal_context["rendered"] == {**rendered, "needs_assembly": True}
    assert region(replies, ENTRY).content == "A😀B old text revised C"
    assert region(replies, SECOND).content == "New"


def test_review_sources_include_owned_archives_without_reading_history_on_poll(
    replies, monkeypatch
):
    """Keep the current version first and do not hydrate prior reports on every poll."""
    _db, _user, workspace, review, storage, *_ = replies
    target = region(replies, f"review:{review.id}")
    contents = [target.content, "Second version", "Third version"]
    for body in contents[1:]:
        target = _edit(replies, target, body)
    refs = target.source_refs
    assert [ref.status for ref in refs] == ["current", "archived", "archived"]
    assert refs[0].version == hashlib.sha256(contents[-1].encode()).hexdigest()
    expected = {hashlib.sha256(value.encode()).hexdigest(): value for value in contents}
    assert {ref.version for ref in refs} == set(expected)
    assert "object_key" not in target.model_dump_json()
    prefix = f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/region-review-sources/{review.id}"
    with _client(replies) as client:
        for ref in refs:
            assert ref.path == f"{prefix}/{ref.version}"
            assert client.get(ref.path).text == expected[ref.version]
    read_keys = []
    download = storage.download

    def record_download(key):
        """Record accesses to verify that archived bodies are loaded only on demand."""
        read_keys.append(key)
        return download(key)

    monkeypatch.setattr(storage, "download", record_download)
    assert region(replies, target.id) == target
    assert all(
        not any(version in key for key in read_keys)
        for version in expected
        if version != refs[0].version
    )


def test_label_change_invalidates_review_revision_even_with_a_title(replies):
    """Changing hidden metadata must block a stale report edit against the same body."""
    db, _user, _workspace, first, *_ = replies
    first.title = "Unchanged title"
    db.add(first)
    db.commit()
    old = region(replies, f"review:{first.id}")
    first.reviewer_label = "Different alias"
    db.add(first)
    db.commit()
    assert region(replies, old.id).revision != old.revision
    with pytest.raises(HTTPException) as conflict:
        _edit(replies, old, "Attempted stale edit")
    assert conflict.value.status_code == 409


def test_private_archive_links_cannot_cross_review_or_workspace_boundaries(replies):
    """Reject copied version pointers and foreign reads without leaking private paths."""
    db, user, workspace, review, _storage, _engine = replies
    target = region(replies, f"review:{review.id}")
    version = target.source_refs[0].version
    state = regions_service._load(workspace)
    second = workspace.rebuttal_context["intake"]["reviewer_sources"][0]["review_id"]
    foreign_version, wrong_record = next(iter(state["review_versions"][second].items()))
    state["review_versions"][str(review.id)][foreign_version] = wrong_record
    _install_history(replies, state)
    assert region(replies, target.id).source_refs == target.source_refs
    stranger = models.User(email="private@example.com", hashed_password="unused")
    for owner, identity, requested in [
        (user, review.id, foreign_version),
        (user, uuid.UUID(second), version),
        (stranger, review.id, version),
        (user, uuid.uuid4(), version),
    ]:
        with pytest.raises(HTTPException) as denied:
            regions_service.get_review_source(db, owner, workspace.id, identity, requested)
        assert denied.value.status_code == 404
        assert wrong_record["object_key"] not in str(denied.value.detail)


def test_switching_active_paper_expires_all_candidates_even_when_prose_matches(replies):
    """Never carry author approval to another paper version with identical replies."""
    db, _user, workspace, _first, storage, _engine = replies
    candidate = _publish(replies, _create(replies, _items(replies)))
    source = models.PaperSourceVersion(
        workspace_id=workspace.id,
        version=2,
        source_kind="markdown",
        filename="paper.md",
        object_key="second-paper.md",
        content_hash="second",
        content_size=5,
        manifest=["paper.md"],
    )
    storage.upload(source.object_key, b"Next.")
    workspace.active_source_version_id = source.id
    db.add_all([workspace, source])
    db.commit()
    assert _stored_batch(replies, candidate.id).state == "stale"
    with pytest.raises(HTTPException) as conflict:
        _apply(replies, candidate)
    assert conflict.value.status_code == 409
    assert workspace.rebuttal_context["rendered"]["text"] == SUBMISSION
    assert storage.download("paper.md") == b"Original."
    assert storage.download(source.object_key) == b"Next."


@pytest.mark.parametrize("invalid", ["missing", "duplicate", "reserved"])
def test_ambiguous_entry_ids_never_authorize_a_positional_batch(replies, invalid):
    """Reject generated indexes and collisions with another entry or shared reply."""
    db, _user, workspace, *_ = replies
    entries = copy.deepcopy(workspace.rebuttal_entries)
    if invalid == "missing":
        del entries[0]["id"]
        identity = "rebuttal:legacy-0:response"
    elif invalid == "duplicate":
        entries[1]["id"] = entries[0]["id"]
        identity = ENTRY
    else:
        entries[0]["id"] = "global"
        identity = GLOBAL
    workspace.rebuttal_entries = entries
    db.add(workspace)
    db.commit()
    with pytest.raises(HTTPException) as invalid_target:
        _create(replies, [_item(region(replies, identity))])
    assert invalid_target.value.status_code == 422
    assert not _snapshot(replies).batches


def test_local_edit_without_current_rendered_text_preserves_legacy_copy(replies):
    """Keep the only previous submission available until an explicit assembly."""
    db, _user, workspace, *_ = replies
    context = copy.deepcopy(workspace.rebuttal_context)
    del context["rendered"]
    context["compliance"] = {"rendered_text": "Legacy final", "findings": ["Keep this"]}
    workspace.rebuttal_context = context
    db.add(workspace)
    db.commit()
    _edit(replies, region(replies, ENTRY), "Author correction")
    assert workspace.rebuttal_context["compliance"] == context["compliance"]
    assert workspace.rebuttal_output["text"] == "Legacy final"
    assert workspace.rebuttal_output["needs_assembly"] is True
    assert not workspace.rebuttal_output["ready_for_submission"]


@pytest.mark.parametrize("identity", [ENTRY, GLOBAL])
@pytest.mark.parametrize("invalid", ["", "z" * 100_001], ids=["empty", "too_long"])
def test_approval_cannot_leave_a_response_outside_the_saved_workspace_schema(
    replies, identity, invalid
):
    """A body must still satisfy the workspace response contract after splicing."""
    target = region(replies, identity)
    candidate = _candidate(replies, _create(replies, [_item(target)]), [invalid])
    with pytest.raises(HTTPException) as error:
        _apply(replies, candidate)
    assert error.value.status_code == 422
    assert region(replies, identity) == target
    assert _stored_batch(replies, candidate.id) == candidate


def test_deleting_only_a_passage_is_a_valid_edit(replies):
    """A replacement may be empty when the approved result is still a valid response."""
    candidate = _candidate(
        replies, _create(replies, [_item(region(replies, ENTRY), "old text ", 0)]), [""]
    )
    _apply(replies, candidate)
    assert region(replies, ENTRY).content == "A😀B old text C"


@pytest.mark.parametrize("identity", ["rebuttal:entry-1:title", "rebuttal:global:title"])
def test_edited_title_cannot_silently_claim_a_current_submission(replies, identity):
    """Titles have no exact body mapping, so keep the last submission for review."""
    _db, _user, workspace, *_ = replies
    _edit(replies, region(replies, identity), "New heading")
    assert workspace.rebuttal_context["rendered"]["text"] == SUBMISSION
    assert workspace.rebuttal_context["rendered"]["needs_assembly"] is True


def test_cached_reader_resolves_a_new_owned_archive_after_a_concurrent_save(replies):
    """Use a fresh owned pointer when opening a newly linked evidence version."""
    _db, user, workspace, first, _storage, engine = replies
    with Session(engine, expire_on_commit=False) as reader:
        old = reader.get(models.PaperWorkspace, workspace.id)
        reader.commit()
        current = _edit(replies, region(replies, f"review:{first.id}"), "New report")
        assert (
            old.rebuttal_context["_paper_regions"] != workspace.rebuttal_context["_paper_regions"]
        )
        assert (
            regions_service.get_review_source(
                reader, user, workspace.id, first.id, current.source_refs[0].version
            )
            == "New report"
        )


@pytest.mark.parametrize("corrupt", [False, True], ids=["missing", "digest_mismatch"])
def test_unavailable_archive_never_exposes_bytes_or_a_storage_location(replies, corrupt):
    """Fail safely when an immutable archive disappears or no longer matches its hash."""
    _db, _user, workspace, review, storage, _engine = replies
    target = region(replies, f"review:{review.id}")
    old = target.source_refs[0]
    _edit(replies, target, "Current report")
    versions = regions_service._load(workspace)["review_versions"][str(review.id)]
    key = versions[old.version]["object_key"]
    if corrupt:
        storage.upload(key, b"Unrelated content")
    else:
        storage.delete(key)
    with _client(replies) as client:
        response = client.get(old.path)
        assert response.status_code == 503
        assert key not in response.text
        assert "Unrelated content" not in response.text
