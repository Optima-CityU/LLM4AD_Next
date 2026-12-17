"""Exercise exact annotation batches using isolated regional SQLite fixtures."""

from __future__ import annotations

import copy
import json
import uuid
from urllib.parse import quote

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlmodel import Session, select

from app import models
from app.api import deps
from app.api.llm4ad import paper_regions as routes
from app.schemas import paper_regions as schemas
from app.services import paper_annotation_batches as batches
from app.services import paper_regions, paper_service
from tests.services.test_paper_regions import regions as regions

FIRST = "sections/first.md"
SECOND = "sections/nested/second.md"
UNSELECTED = "sections/untouched.md"
FIRST_TEXT = "# First 😀\r\nIntro unchanged.\r\nold text | old text | old text\r\nTail stays.\r\n"
SECOND_TEXT = "# Second\r\nAlpha keep; beta target; gamma keep.\r\n"
SOURCE_ENTRIES = {
    FIRST: FIRST_TEXT.encode(),
    SECOND: SECOND_TEXT.encode(),
    UNSELECTED: b"\xef\xbb\xbf# Unselected\r\nTrailing spaces stay.  \r\n",
    "assets/figure.png": b"\x89PNG\r\n\x1a\n\x00\xfforiginal-binary",
}


@pytest.fixture
def chapters(regions):
    """Reuse the regional fixture and version exact proposal source files.

    Returns:
        The existing isolated database, owner, workspace, and memory storage tuple.
    """
    db, user, workspace, *_ = regions
    workspace.mode = "proposal"
    db.add(workspace)
    db.commit()
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    paper_service._persist_source_entries(
        db,
        workspace,
        source,
        list(SOURCE_ENTRIES.items()),
        change_summary="Annotation chapter fixture",
    )
    paper_regions.get_snapshot(db, user, workspace.id)
    return regions


def _snapshot(fixture):
    """Read the authoritative owned regional history."""
    db, user, workspace, *_ = fixture
    return paper_regions.get_snapshot(db, user, workspace.id)


def _chapter(fixture, path=FIRST):
    """Resolve a current chapter without inventing its optimistic revision."""
    return next(item for item in _snapshot(fixture).regions if item.id == f"proposal:{path}")


def _selection(content, text, occurrence=0):
    """Capture browser UTF-16 offsets for one exact occurrence.

    Args:
        content: Complete original source text, including CRLF and emoji.
        text: Exact selected passage.
        occurrence: Zero-based occurrence to select when passages repeat.

    Returns:
        Selection data accepted by the existing regional contract.
    """
    start = -1
    for _ in range(occurrence + 1):
        start = content.index(text, start + 1)
    offset = len(content[:start].encode("utf-16-le")) // 2
    return {
        "start": offset,
        "end": offset + len(text.encode("utf-16-le")) // 2,
        "original_text": text,
    }


def _item(target, text=None, occurrence=0, **changes):
    """Build one annotation while preserving its captured target and revision."""
    return {
        "id": str(uuid.uuid4()),
        "region_id": target.id,
        "base_revision": target.revision,
        "instruction": "Clarify this exact passage",
        "selection": None if text is None else _selection(target.content, text, occurrence),
        **changes,
    }


def _two_items(fixture):
    """Select independent passages in two chapters."""
    return [
        _item(_chapter(fixture), "old text", 1),
        _item(_chapter(fixture, SECOND), "beta target"),
    ]


def _request(items, **changes):
    """Build one frozen batch command with a fresh idempotency key."""
    return schemas.PaperAnnotationBatchCreate(
        **{
            "items": items,
            "instruction": "Keep all unrelated prose exactly as written",
            "idempotency_key": str(uuid.uuid4()),
            **changes,
        }
    )


def _create(fixture, items=None, **changes):
    """Create a real durable batch through the production service."""
    db, user, workspace, *_ = fixture
    return batches.create_batch(
        db, user, workspace.id, _request(_two_items(fixture) if items is None else items, **changes)
    )


def _candidate(fixture, batch, replacements=None):
    """Publish complete changes keyed by annotation ID rather than list position."""
    db, user, workspace, *_ = fixture
    replacements = (
        replacements if replacements is not None else [f"Approved change {index}" for index in range(len(batch.items))]
    )
    request = schemas.PaperAnnotationCandidate(
        changes=[
            {"annotation_id": item.id, "replacement_text": replacement, "reason": f"Reason {index}"}
            for index, (item, replacement) in enumerate(zip(batch.items, replacements, strict=True))
        ]
    )
    return batches.propose_candidate(db, user, workspace.id, batch.id, request)


def _apply(fixture, batch, ids=None):
    """Approve an explicit chosen set through the atomic batch boundary."""
    db, user, workspace, *_ = fixture
    return batches.apply_batch(
        db,
        user,
        workspace.id,
        batch.id,
        schemas.PaperAnnotationApply(annotation_ids=[item.id for item in batch.items] if ids is None else ids),
    )


def _source_state(fixture):
    """Observe committed canonical bytes and version identities independently."""
    _db, _user, workspace, _review, _storage, engine = fixture
    with Session(engine) as fresh:
        persisted = fresh.get(models.PaperWorkspace, workspace.id)
        source = fresh.get(models.PaperSourceVersion, persisted.active_source_version_id)
        versions = fresh.exec(
            select(models.PaperSourceVersion).where(models.PaperSourceVersion.workspace_id == workspace.id)
        ).all()
        return {
            "source_id": source.id,
            "parent_id": source.parent_version_id,
            "version_ids": {item.id for item in versions},
            "entries": dict(paper_service._source_entries(source)),
        }


def _stored_batch(fixture, batch_id):
    """Read a batch from a separate session to prove durable history."""
    _db, user, workspace, _review, _storage, engine = fixture
    with Session(engine) as fresh:
        snapshot = paper_regions.get_snapshot(fresh, user, workspace.id)
    return next(item for item in snapshot.batches if item.id == batch_id)


def _client(fixture, **kwargs):
    """Mount real author routes with only owned SQLite dependency overrides."""
    db, user, _workspace, *_ = fixture
    app = FastAPI()
    app.include_router(routes.router, prefix="/api/v1/llm4ad")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    return TestClient(app, **kwargs)


def test_public_batch_create_and_dispatch_routes(chapters):
    """Expose one batch and one prompt without publishing candidate source."""
    _db, _user, workspace, *_ = chapters
    root = f"/api/v1/llm4ad/papers/workspaces/{workspace.id}"
    request = _request(_two_items(chapters))
    before = _source_state(chapters)
    with _client(chapters) as client:
        created = client.post(f"{root}/annotation-batches", json=request.model_dump(mode="json"))
        assert created.status_code == 200, created.text
        body = created.json()
        assert body["state"] == "queued"
        assert len(body["items"]) == 2
        assert body["applied_annotation_ids"] == []
        assert client.post(f"{root}/annotation-batches/{body['id']}/dispatch").json()["state"] == "dispatched"
        snapshot = client.get(f"{root}/regions")
        assert snapshot.status_code == 200
        assert [item["id"] for item in snapshot.json()["batches"]] == [body["id"]]
        assert snapshot.json()["requests"] == []
        assert client.post(f"{root}/annotation-batches/{body['id']}/candidate", json={"changes": []}).status_code == 404
    assert _source_state(chapters) == before


def test_same_chapter_ranges_use_utf16_and_original_occurrences(chapters):
    """Apply two disjoint repeats after emoji from the original CRLF source."""
    target = _chapter(chapters)
    items = [_item(target, "old text", 1), _item(target, "old text", 2)]
    before = _source_state(chapters)
    batch = _create(chapters, items)
    assert [item.original_text for item in batch.items] == ["old text", "old text"]
    assert batch.items[0].selection.start > FIRST_TEXT.index("old text", FIRST_TEXT.index("old text") + 1)
    candidate = _candidate(chapters, batch, ["A much longer replacement 😀", "X"])
    assert _source_state(chapters) == before
    applied = _apply(chapters, candidate)
    after = _source_state(chapters)
    assert applied.state == "applied"
    assert after["entries"][FIRST] == (
        "# First 😀\r\nIntro unchanged.\r\nold text | A much longer replacement 😀 | X\r\nTail stays.\r\n".encode()
    )
    assert after["entries"] == {**before["entries"], FIRST: after["entries"][FIRST]}
    assert after["parent_id"] == before["source_id"]
    assert len(after["version_ids"] - before["version_ids"]) == 1


def test_cross_chapter_approval_creates_one_version_and_keeps_all_unselected_bytes(chapters):
    """Publish both chapter edits once and retain unrelated UTF-8 and binary data."""
    before = _source_state(chapters)
    candidate = _candidate(chapters, _create(chapters), ["middle revised", "beta revised"])
    _apply(chapters, candidate)
    after = _source_state(chapters)
    assert after["entries"] == {
        **SOURCE_ENTRIES,
        FIRST: "# First 😀\r\nIntro unchanged.\r\nold text | middle revised | old text\r\nTail stays.\r\n".encode(),
        SECOND: b"# Second\r\nAlpha keep; beta revised; gamma keep.\r\n",
    }
    assert after["parent_id"] == before["source_id"]
    assert after["version_ids"] > before["version_ids"]
    assert len(after["version_ids"]) == len(before["version_ids"]) + 1
    assert _stored_batch(chapters, candidate.id).state == "applied"


def test_adjacent_ranges_and_crlf_spanning_selection_are_valid(chapters):
    """Allow adjacent source spans and preserve CRLF outside their replacements."""
    target = _chapter(chapters)
    items = [
        _item(target, "old text", 2),
        _item(target, "\r\nTail stays."),
    ]
    assert items[0]["selection"]["end"] == items[1]["selection"]["start"]
    candidate = _candidate(chapters, _create(chapters, items), ["last", "\r\nRevised tail."])
    _apply(chapters, candidate)
    assert _source_state(chapters)["entries"][FIRST] == (
        "# First 😀\r\nIntro unchanged.\r\nold text | old text | last\r\nRevised tail.\r\n".encode()
    )


def test_batch_lifecycle_is_idempotent_and_survives_independent_sessions(chapters):
    """Retain one prompt and one immutable target set through read and dispatch."""
    db, user, workspace, *_ = chapters
    batch = _create(chapters)
    frozen_items = batch.items
    assert batch.state == "queued"
    assert str(batch.id) in batch.prompt
    assert all(str(item.id) in batch.prompt for item in batch.items)
    assert "read_annotation_batch(request_id)" in batch.prompt
    assert "propose_annotation_batch(request_id, changes=" in batch.prompt
    assert "Dear chair" not in batch.prompt
    dispatched = batches.dispatch_batch(db, user, workspace.id, batch.id)
    assert dispatched.state == "dispatched"
    assert batches.dispatch_batch(db, user, workspace.id, batch.id) == dispatched
    processing = batches.read_batch(db, user, workspace.id, batch.id)
    assert processing.state == "processing"
    assert batches.read_batch(db, user, workspace.id, batch.id) == processing
    assert batches.dispatch_batch(db, user, workspace.id, batch.id) == processing
    restored = _stored_batch(chapters, batch.id)
    assert restored == processing
    assert restored.items == frozen_items
    assert restored.prompt == batch.prompt
    assert len(_snapshot(chapters).batches) == 1


@pytest.mark.parametrize("which", [0, 1])
def test_apply_chosen_subset_preserves_every_unchosen_passage(chapters, which):
    """Write only the selected annotation while retaining both reviewed changes."""
    target = _chapter(chapters)
    items = [_item(target, "old text", 1), _item(target, "old text", 2)]
    candidate = _candidate(chapters, _create(chapters, items), ["middle", "last"])
    before = _source_state(chapters)
    chosen = candidate.items[which].id
    applied = _apply(chapters, candidate, [chosen])
    after = _source_state(chapters)
    assert applied.applied_annotation_ids == [chosen]
    expected = (
        "# First 😀\r\nIntro unchanged.\r\nold text | middle | old text\r\nTail stays.\r\n"
        if which == 0
        else "# First 😀\r\nIntro unchanged.\r\nold text | old text | last\r\nTail stays.\r\n"
    )
    assert after["entries"] == {**before["entries"], FIRST: expected.encode()}
    assert len(after["version_ids"]) == len(before["version_ids"]) + 1
    restored = _stored_batch(chapters, candidate.id)
    assert restored.items == candidate.items
    assert restored.applied_annotation_ids == [chosen]


def test_apply_replay_returns_original_result_and_different_subset_conflicts(chapters):
    """Never create another version or approve an unreviewed remainder on retry."""
    candidate = _candidate(chapters, _create(chapters))
    chosen = [candidate.items[0].id]
    applied = _apply(chapters, candidate, chosen)
    after = _source_state(chapters)
    assert _apply(chapters, candidate, chosen) == applied
    assert _source_state(chapters) == after
    with pytest.raises(HTTPException) as conflict:
        _apply(chapters, candidate, [item.id for item in candidate.items])
    assert conflict.value.status_code == 409
    assert _source_state(chapters) == after
    assert _stored_batch(chapters, candidate.id) == applied


def test_all_selected_ids_replay_in_another_order_is_the_same_subset(chapters):
    """Treat annotation identity sets independently of checkbox ordering."""
    candidate = _candidate(chapters, _create(chapters))
    applied = _apply(chapters, candidate)
    after = _source_state(chapters)
    assert _apply(chapters, candidate, [item.id for item in reversed(candidate.items)]) == applied
    assert _source_state(chapters) == after


@pytest.mark.parametrize("collision", ["same_id", "exact_range", "overlap", "whole_chapter"])
def test_colliding_items_never_create_a_batch_or_change_source(chapters, collision):
    """Reject repeated identities and colliding ranges before history is written."""
    _db, _user, workspace, _review, storage, _engine = chapters
    target = _chapter(chapters)
    first = _item(target, "old text", 1)
    second = _item(target, "old text", 2)
    if collision == "same_id":
        second["id"] = first["id"]
    elif collision == "exact_range":
        second["selection"] = copy.deepcopy(first["selection"])
    elif collision == "overlap":
        second["selection"] = _selection(target.content, "text | old text", 1)
    else:
        second["selection"] = None
    before = _source_state(chapters)
    objects = dict(storage.objects)
    with _client(chapters) as client:
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/annotation-batches",
            json={"items": [first, second], "idempotency_key": f"collision-{collision}"},
        )
    assert response.status_code == 422, response.text
    assert _source_state(chapters) == before
    assert storage.objects == objects
    assert _snapshot(chapters).batches == []


@pytest.mark.parametrize("invalid", ["surrogate", "out_of_bounds", "wrong_text", "codepoint_offsets"])
def test_invalid_exact_ranges_return_conflict_without_partial_batch(chapters, invalid):
    """Refuse invalid UTF-16 boundaries even when another item is valid."""
    target = _chapter(chapters)
    valid, bad = _two_items(chapters)
    bad = {**bad, "region_id": target.id, "base_revision": target.revision}
    selection = _selection(target.content, "old text", 2)
    if invalid == "surrogate":
        offset = len("# First ")
        selection = {"start": offset, "end": offset + 1, "original_text": "😀"}
    elif invalid == "out_of_bounds":
        selection["end"] = 10000
    elif invalid == "wrong_text":
        selection["original_text"] = "not the captured passage"
    else:
        start = target.content.index("old text")
        selection = {"start": start, "end": start + len("old text"), "original_text": "old text"}
    bad["selection"] = selection
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as conflict:
        _create(chapters, [valid, bad])
    assert conflict.value.status_code == 409
    assert _source_state(chapters) == before
    assert _snapshot(chapters).batches == []


@pytest.mark.parametrize("missing", [False, True], ids=["changed_chapter", "removed_chapter"])
def test_one_stale_chapter_prevents_all_selected_source_writes(chapters, missing):
    """Validate every chosen chapter before writing the otherwise valid first edit."""
    db, user, workspace, *_ = chapters
    candidate = _candidate(chapters, _create(chapters))
    target = _chapter(chapters, SECOND)
    if missing:
        source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
        entries = dict(paper_service._source_entries(source))
        del entries[SECOND]
        paper_service._persist_source_entries(
            db, workspace, source, list(entries.items()), change_summary="Author removed an annotated chapter"
        )
    else:
        paper_regions.patch_region(
            db,
            user,
            workspace.id,
            target.id,
            schemas.PaperRegionPatch(base_revision=target.revision, content="Author's newer chapter.\r\n"),
        )
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as conflict:
        _apply(chapters, candidate)
    assert conflict.value.status_code == 409
    assert _source_state(chapters) == before
    assert before["entries"][FIRST] == SOURCE_ENTRIES[FIRST]
    stale = _stored_batch(chapters, candidate.id)
    assert stale.state == "stale"
    assert stale.items == candidate.items
    assert stale.message


def test_chapter_changed_then_restored_does_not_resurrect_old_candidate(chapters):
    """Require the captured revision even when an author restores identical bytes."""
    db, user, workspace, *_ = chapters
    candidate = _candidate(chapters, _create(chapters))
    target = _chapter(chapters)
    changed = paper_regions.patch_region(
        db,
        user,
        workspace.id,
        target.id,
        schemas.PaperRegionPatch(base_revision=target.revision, content="Temporary author edit"),
    )
    restored = paper_regions.patch_region(
        db,
        user,
        workspace.id,
        target.id,
        schemas.PaperRegionPatch(base_revision=changed.revision, content=target.content),
    )
    assert restored.revision != target.revision
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as conflict:
        _apply(chapters, candidate)
    assert conflict.value.status_code == 409
    assert _source_state(chapters) == before
    assert _stored_batch(chapters, candidate.id).state == "stale"


@pytest.mark.parametrize("membership", ["missing", "extra", "foreign", "duplicate"])
def test_candidate_requires_exact_annotation_membership(chapters, membership):
    """Reject incomplete or foreign proposals without publishing any partial diff."""
    db, user, workspace, *_ = chapters
    batch = _create(chapters)
    changes = [
        {"annotation_id": item.id, "replacement_text": f"Change {index}"} for index, item in enumerate(batch.items)
    ]
    if membership == "missing":
        changes.pop()
    elif membership == "extra":
        changes.append({"annotation_id": uuid.uuid4(), "replacement_text": "Unexpected extra"})
    elif membership == "foreign":
        changes[1]["annotation_id"] = uuid.uuid4()
    else:
        changes[1]["annotation_id"] = changes[0]["annotation_id"]
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as invalid:
        batches.propose_candidate(db, user, workspace.id, batch.id, schemas.PaperAnnotationCandidate(changes=changes))
    assert invalid.value.status_code == 422
    assert _source_state(chapters) == before
    restored = _stored_batch(chapters, batch.id)
    assert restored.state == "queued"
    assert all(item.replacement_text is None for item in restored.items)


def test_candidate_exact_ids_reordered_empty_replacement_and_immutable_replay(chapters):
    """Match IDs rather than list order and freeze the entire reviewed candidate."""
    db, user, workspace, *_ = chapters
    batch = _create(chapters)
    request = schemas.PaperAnnotationCandidate(
        changes=[
            {"annotation_id": batch.items[1].id, "replacement_text": "Second replacement", "reason": "Second reason"},
            {"annotation_id": batch.items[0].id, "replacement_text": "", "reason": "Remove obsolete passage"},
        ]
    )
    before = _source_state(chapters)
    candidate = batches.propose_candidate(db, user, workspace.id, batch.id, request)
    assert [item.replacement_text for item in candidate.items] == ["", "Second replacement"]
    assert [item.message for item in candidate.items] == ["Remove obsolete passage", "Second reason"]
    replay = request.model_copy(update={"changes": list(reversed(request.changes))})
    assert batches.propose_candidate(db, user, workspace.id, batch.id, replay) == candidate
    assert _stored_batch(chapters, batch.id) == candidate
    assert _source_state(chapters) == before
    for field, value in (("replacement_text", "Unreviewed overwrite"), ("reason", "Unreviewed reason")):
        changed = request.model_copy(deep=True)
        setattr(changed.changes[0], field, value)
        with pytest.raises(HTTPException) as conflict:
            batches.propose_candidate(db, user, workspace.id, batch.id, changed)
        assert conflict.value.status_code == 409
        assert _stored_batch(chapters, batch.id) == candidate
    _apply(chapters, candidate)
    assert _source_state(chapters)["entries"][FIRST] == (
        "# First 😀\r\nIntro unchanged.\r\nold text |  | old text\r\nTail stays.\r\n".encode()
    )


@pytest.mark.parametrize("change", ["instruction", "remark", "target", "selection", "parent"])
def test_batch_idempotency_key_cannot_rebind_a_frozen_command(chapters, change):
    """Return the original batch for retries and reject conflicting command data."""
    db, user, workspace, *_ = chapters
    request = _request(_two_items(chapters), idempotency_key="frozen-command")
    original = batches.create_batch(db, user, workspace.id, request)
    assert batches.create_batch(db, user, workspace.id, request) == original
    changed = request.model_dump(mode="json")
    if change == "instruction":
        changed["instruction"] = "A different shared request"
    elif change == "remark":
        changed["items"][0]["instruction"] = "A different per-item request"
    elif change == "target":
        changed["items"][0]["id"] = str(uuid.uuid4())
    elif change == "selection":
        changed["items"][0]["selection"] = _selection(FIRST_TEXT, "old text", 2)
    else:
        changed["parent_batch_id"] = str(uuid.uuid4())
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as conflict:
        batches.create_batch(db, user, workspace.id, schemas.PaperAnnotationBatchCreate(**changed))
    assert conflict.value.status_code == 409
    assert _source_state(chapters) == before
    assert _snapshot(chapters).batches == [original]


def test_create_idempotency_remains_exact_after_target_becomes_stale(chapters):
    """Reconnect to one stale request without silently binding it to a new revision."""
    db, user, workspace, *_ = chapters
    request = _request(_two_items(chapters), idempotency_key="stale-command")
    batch = batches.create_batch(db, user, workspace.id, request)
    target = _chapter(chapters)
    paper_regions.patch_region(
        db,
        user,
        workspace.id,
        target.id,
        schemas.PaperRegionPatch(base_revision=target.revision, content="Newer author chapter"),
    )
    repeated = batches.create_batch(db, user, workspace.id, request)
    assert repeated.id == batch.id
    assert repeated.state == "stale"
    assert repeated.items == batch.items
    assert len(_snapshot(chapters).batches) == 1


@pytest.mark.parametrize("action", ["create", "dispatch", "read", "propose", "apply", "reject"])
def test_every_batch_operation_enforces_workspace_ownership(chapters, action):
    """Hide both batch identity and source bytes from another authenticated user."""
    db, _user, workspace, _review, storage, _engine = chapters
    candidate = _candidate(chapters, _create(chapters))
    stranger = models.User(email="other-annotation-owner@example.com", hashed_password="unused")
    command = _request(_two_items(chapters))
    proposal = schemas.PaperAnnotationCandidate(
        changes=[{"annotation_id": item.id, "replacement_text": "Foreign overwrite"} for item in candidate.items]
    )
    approval = schemas.PaperAnnotationApply(annotation_ids=[item.id for item in candidate.items])
    calls = {
        "create": lambda: batches.create_batch(db, stranger, workspace.id, command),
        "dispatch": lambda: batches.dispatch_batch(db, stranger, workspace.id, candidate.id),
        "read": lambda: batches.read_batch(db, stranger, workspace.id, candidate.id),
        "propose": lambda: batches.propose_candidate(db, stranger, workspace.id, candidate.id, proposal),
        "apply": lambda: batches.apply_batch(db, stranger, workspace.id, candidate.id, approval),
        "reject": lambda: batches.reject_batch(db, stranger, workspace.id, candidate.id),
    }
    before = _source_state(chapters)
    objects = dict(storage.objects)
    with pytest.raises(HTTPException) as denied:
        calls[action]()
    assert denied.value.status_code == 404
    assert _source_state(chapters) == before
    assert storage.objects == objects
    assert _stored_batch(chapters, candidate.id) == candidate


@pytest.mark.parametrize("action", ["dispatch", "read", "propose", "apply", "reject"])
def test_batch_id_is_scoped_to_workspace_even_for_the_same_owner(chapters, action):
    """Refuse a real batch ID supplied through a different owned workspace."""
    db, user, _workspace, *_ = chapters
    candidate = _candidate(chapters, _create(chapters))
    other = models.PaperWorkspace(user_id=user.id, title="Other proposal", mode="proposal")
    db.add(other)
    db.commit()
    request = schemas.PaperAnnotationCandidate(
        changes=[{"annotation_id": item.id, "replacement_text": "Wrong workspace"} for item in candidate.items]
    )
    calls = {
        "dispatch": lambda: batches.dispatch_batch(db, user, other.id, candidate.id),
        "read": lambda: batches.read_batch(db, user, other.id, candidate.id),
        "propose": lambda: batches.propose_candidate(db, user, other.id, candidate.id, request),
        "apply": lambda: batches.apply_batch(
            db, user, other.id, candidate.id, schemas.PaperAnnotationApply(annotation_ids=[candidate.items[0].id])
        ),
        "reject": lambda: batches.reject_batch(db, user, other.id, candidate.id),
    }
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as denied:
        calls[action]()
    assert denied.value.status_code == 404
    assert _source_state(chapters) == before
    assert _stored_batch(chapters, candidate.id) == candidate


@pytest.mark.parametrize("target_id", ["chair:message", "baseline:analysis:summary"])
def test_only_saved_proposal_chapters_are_annotation_targets(chapters, target_id):
    """Keep nonchapter regional text available only through its existing API."""
    target = next(item for item in _snapshot(chapters).regions if item.id == target_id)
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as invalid:
        _create(chapters, [_item(target)])
    assert invalid.value.status_code == 422
    assert _source_state(chapters) == before
    assert _snapshot(chapters).batches == []


def test_manuscript_workspace_cannot_create_annotation_batches(regions):
    """Preserve the proposal-only boundary without changing legacy manuscript text."""
    target = next(item for item in _snapshot(regions).regions if item.id == "chair:message")
    before = _source_state(regions)
    with pytest.raises(HTTPException) as invalid:
        _create(regions, [_item(target)])
    assert invalid.value.status_code == 422
    assert _source_state(regions) == before


@pytest.mark.parametrize("failure", ["snapshot", "source"])
def test_publication_failure_rolls_back_pointer_source_and_candidate(chapters, monkeypatch, failure):
    """Retain all committed state if either approval artifact cannot be published."""
    db, _user, workspace, _review, storage, _engine = chapters
    candidate = _candidate(chapters, _create(chapters))
    before = _source_state(chapters)
    pointer = copy.deepcopy(workspace.rebuttal_context["_paper_regions"])
    objects = dict(storage.objects)
    upload = storage.upload

    def failing_upload(key, data, **kwargs):
        """Fail one approval boundary while leaving immutable existing bytes alone."""
        if (failure == "snapshot" and "/regions/snapshots/" in key) or (failure == "source" and "/sources/" in key):
            raise OSError(f"Unavailable {failure} storage")
        return upload(key, data, **kwargs)

    monkeypatch.setattr(storage, "upload", failing_upload)
    with pytest.raises(OSError, match=f"Unavailable {failure} storage"):
        _apply(chapters, candidate)
    db.rollback()
    db.refresh(workspace)
    assert workspace.rebuttal_context["_paper_regions"] == pointer
    assert _source_state(chapters) == before
    assert all(storage.objects[key] == raw for key, raw in objects.items())
    assert _stored_batch(chapters, candidate.id) == candidate
    monkeypatch.setattr(storage, "upload", upload)
    applied = _apply(chapters, candidate)
    assert applied.state == "applied"
    assert len(_source_state(chapters)["version_ids"]) == len(before["version_ids"]) + 1


def test_rejected_batch_retains_reviewed_diff_and_refuses_apply_or_new_candidate(chapters):
    """Retain rejected history without allowing a late model write or approval."""
    db, user, workspace, *_ = chapters
    candidate = _candidate(chapters, _create(chapters))
    before = _source_state(chapters)
    rejected = batches.reject_batch(db, user, workspace.id, candidate.id)
    assert rejected.state == "rejected"
    assert rejected.items == candidate.items
    assert batches.reject_batch(db, user, workspace.id, candidate.id) == rejected
    with pytest.raises(HTTPException) as apply_conflict:
        _apply(chapters, candidate)
    assert apply_conflict.value.status_code == 409
    with pytest.raises(HTTPException) as candidate_conflict:
        _candidate(chapters, candidate)
    assert candidate_conflict.value.status_code == 409
    assert _stored_batch(chapters, candidate.id) == rejected
    assert _source_state(chapters) == before


def test_successful_follow_up_supersedes_parent_only_after_durable_creation(chapters):
    """Keep both immutable rounds and prevent approval of a superseded candidate."""
    db, user, workspace, *_ = chapters
    parent = _candidate(chapters, _create(chapters))
    before = _source_state(chapters)
    request = _request(
        _two_items(chapters),
        instruction="Refine the reviewed proposal using this newly captured instruction",
        parent_batch_id=parent.id,
        idempotency_key="follow-up-command",
    )
    child = batches.create_batch(db, user, workspace.id, request)
    assert child.id != parent.id
    assert child.state == "queued"
    assert child.parent_batch_id == parent.id
    assert child.instruction == request.instruction
    assert batches.create_batch(db, user, workspace.id, request) == child
    superseded = _stored_batch(chapters, parent.id)
    assert superseded.state == "stale"
    assert superseded.message
    assert superseded.items == parent.items
    assert superseded.prompt == parent.prompt
    assert {item.id for item in _snapshot(chapters).batches} == {parent.id, child.id}
    with pytest.raises(HTTPException) as conflict:
        _apply(chapters, parent)
    assert conflict.value.status_code == 409
    assert _source_state(chapters) == before


@pytest.mark.parametrize("failure", ["overlap", "stale_base", "snapshot"])
def test_failed_follow_up_keeps_the_parent_candidate_available(chapters, failure):
    """Reject invalid or unpublished children without consuming the reviewed parent."""
    db, user, workspace, _review, storage, _engine = chapters
    parent = _candidate(chapters, _create(chapters))
    items = _two_items(chapters)
    if failure == "overlap":
        items[1] = {**copy.deepcopy(items[0]), "id": str(uuid.uuid4())}
    elif failure == "stale_base":
        items[1]["base_revision"] = "not-the-current-revision"
    request = _request(items, parent_batch_id=parent.id)
    before = _source_state(chapters)
    pointer = copy.deepcopy(workspace.rebuttal_context["_paper_regions"])
    if failure == "snapshot":
        storage.fail_snapshots = True
        with pytest.raises(OSError, match="Storage unavailable"):
            batches.create_batch(db, user, workspace.id, request)
        storage.fail_snapshots = False
    else:
        with pytest.raises(HTTPException) as conflict:
            batches.create_batch(db, user, workspace.id, request)
        assert conflict.value.status_code == (422 if failure == "overlap" else 409)
    db.rollback()
    db.refresh(workspace)
    assert workspace.rebuttal_context["_paper_regions"] == pointer
    assert _snapshot(chapters).batches == [parent]
    assert _source_state(chapters) == before
    assert _apply(chapters, parent).state == "applied"


@pytest.mark.parametrize("state", ["queued", "rejected", "applied", "stale"])
def test_follow_up_requires_a_current_candidate_in_the_same_workspace(chapters, state):
    """Refuse a parent that is not a current proposal awaiting author review."""
    db, user, workspace, *_ = chapters
    parent = _create(chapters)
    if state != "queued":
        parent = _candidate(chapters, parent)
    if state == "rejected":
        batches.reject_batch(db, user, workspace.id, parent.id)
    elif state == "applied":
        _apply(chapters, parent)
    elif state == "stale":
        target = _chapter(chapters)
        paper_regions.patch_region(
            db,
            user,
            workspace.id,
            target.id,
            schemas.PaperRegionPatch(base_revision=target.revision, content="New current chapter"),
        )
    request = _request([_item(_chapter(chapters)), _item(_chapter(chapters, SECOND))], parent_batch_id=parent.id)
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as conflict:
        batches.create_batch(db, user, workspace.id, request)
    assert conflict.value.status_code == 409
    assert len(_snapshot(chapters).batches) == 1
    assert _source_state(chapters) == before


def test_parent_batch_from_another_owned_workspace_is_not_a_follow_up_target(chapters):
    """Resolve parent identity inside the destination workspace rather than globally."""
    db, user, workspace, *_ = chapters
    parent = _candidate(chapters, _create(chapters))
    other = models.PaperWorkspace(user_id=user.id, title="Second proposal", mode="proposal")
    db.add(other)
    db.commit()
    paper_service._create_source_version(
        db, other, list(SOURCE_ENTRIES.items()), change_summary="Second proposal source"
    )
    snapshot = paper_regions.get_snapshot(db, user, other.id)
    target = next(item for item in snapshot.regions if item.id == f"proposal:{FIRST}")
    request = _request([_item(target, "old text")], parent_batch_id=parent.id)
    before = _source_state(chapters)
    with pytest.raises(HTTPException) as missing:
        batches.create_batch(db, user, other.id, request)
    assert missing.value.status_code == 404
    assert _stored_batch(chapters, parent.id) == parent
    assert _source_state(chapters) == before
    assert paper_regions.get_snapshot(db, user, other.id).batches == []
    assert workspace.id != other.id


def _install_history(fixture, state):
    """Seed an imported snapshot without overwriting any immutable old artifact."""
    db, _user, workspace, _review, storage, _engine = fixture
    revision = uuid.uuid4().hex
    key = f"imported-regions/{revision}.json"
    storage.upload(key, json.dumps(state, ensure_ascii=False).encode())
    context = copy.deepcopy(workspace.rebuttal_context)
    context["_paper_regions"] = {"object_key": key, "revision": revision}
    workspace.rebuttal_context = context
    db.add(workspace)
    db.commit()
    return key


def test_legacy_snapshot_without_batches_and_single_region_api_remain_compatible(chapters):
    """Load pre-batch history and approve one legacy request without losing batches."""
    db, user, workspace, _review, storage, _engine = chapters
    legacy = paper_regions._load(workspace)
    legacy.pop("batches", None)
    legacy_key = _install_history(chapters, legacy)
    legacy_bytes = storage.objects[legacy_key]
    assert _snapshot(chapters).batches == []
    assert schemas.PaperRegionSnapshot.model_validate({"regions": [], "requests": []}).batches == []
    batch = _create(chapters)
    target = _chapter(chapters, UNSELECTED)
    root = f"/api/v1/llm4ad/papers/workspaces/{workspace.id}"
    with _client(chapters) as client:
        created = client.post(
            f"{root}/regions/{quote(target.id, safe='')}/requests",
            json={
                "base_revision": target.revision,
                "instruction": "A legacy single edit",
                "idempotency_key": "legacy-single",
            },
        )
        assert created.status_code == 200, created.text
        request_id = uuid.UUID(created.json()["id"])
        dispatched = client.post(f"{root}/region-requests/{request_id}/dispatch")
        assert dispatched.status_code == 200
        assert dispatched.json()["state"] == "dispatched"
        paper_regions.propose_candidate(db, user, workspace.id, request_id, "Legacy single replacement\r\n")
        applied = client.post(f"{root}/region-requests/{request_id}/apply", json={"base_revision": target.revision})
        assert applied.status_code == 200
        assert applied.json()["state"] == "applied"
        snapshot = client.get(f"{root}/regions").json()
        assert snapshot["batches"][0]["id"] == str(batch.id)
        assert snapshot["batches"][0]["state"] == "queued"
        assert snapshot["requests"][0]["id"] == str(request_id)
    assert _source_state(chapters)["entries"][UNSELECTED] == b"Legacy single replacement\r\n"
    assert storage.objects[legacy_key] == legacy_bytes


@pytest.mark.parametrize("corruption", ["not_list", "missing_fields", "invalid_state"])
def test_malformed_batch_history_fails_actionably_without_discarding_it(chapters, corruption):
    """Refuse incomplete history instead of clearing it or overwriting its pointer."""
    db, _user, workspace, _review, storage, _engine = chapters
    _create(chapters)
    state = paper_regions._load(workspace)
    if corruption == "not_list":
        state["batches"] = {"unreadable": "history"}
    elif corruption == "missing_fields":
        state["batches"] = [{}]
    else:
        state["batches"][0]["state"] = "silently-unknown-state"
    key = _install_history(chapters, state)
    pointer = copy.deepcopy(workspace.rebuttal_context["_paper_regions"])
    before = _source_state(chapters)
    objects = dict(storage.objects)
    with _client(chapters, raise_server_exceptions=False) as client:
        response = client.get(f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/regions")
    assert response.status_code == 503, response.text
    assert response.json()["detail"]
    db.refresh(workspace)
    assert workspace.rebuttal_context["_paper_regions"] == pointer
    assert storage.objects == objects
    assert json.loads(storage.objects[key])["batches"] == state["batches"]
    assert _source_state(chapters) == before


@pytest.mark.parametrize("invalid", ["empty", "duplicate", "foreign"])
def test_invalid_apply_selection_never_writes_any_source(chapters, invalid):
    """Reject missing, repeated, or foreign approval IDs at the author boundary."""
    _db, _user, workspace, *_ = chapters
    candidate = _candidate(chapters, _create(chapters))
    selected = []
    if invalid == "duplicate":
        selected = [str(candidate.items[0].id)] * 2
    elif invalid == "foreign":
        selected = [str(candidate.items[0].id), str(uuid.uuid4())]
    before = _source_state(chapters)
    with _client(chapters) as client:
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/annotation-batches/{candidate.id}/apply",
            json={"annotation_ids": selected},
        )
    assert response.status_code == 422, response.text
    assert _source_state(chapters) == before
    assert _stored_batch(chapters, candidate.id) == candidate


@pytest.mark.parametrize("count", [0, 51])
def test_batch_item_limits_are_enforced_before_any_persistence(chapters, count):
    """Require one through fifty frozen annotations in a submitted batch."""
    target = _chapter(chapters)
    items = [_item(target) for _ in range(count)]
    before = _source_state(chapters)
    with pytest.raises(ValidationError):
        _request(items)
    assert _source_state(chapters) == before
    assert _snapshot(chapters).batches == []


def test_public_apply_and_reject_routes_keep_candidates_internal(chapters):
    """Expose explicit author approval and rejection without adding a public propose API."""
    _db, _user, workspace, *_ = chapters
    first = _candidate(chapters, _create(chapters), ["Author chose this", "Unchosen result"])
    second = _candidate(chapters, _create(chapters), ["Rejected first", "Rejected second"])
    root = f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/annotation-batches"
    before = _source_state(chapters)
    with _client(chapters) as client:
        rejected = client.post(f"{root}/{second.id}/reject")
        assert rejected.status_code == 200
        assert rejected.json()["state"] == "rejected"
        assert _source_state(chapters) == before
        applied = client.post(f"{root}/{first.id}/apply", json={"annotation_ids": [str(first.items[0].id)]})
        assert applied.status_code == 200, applied.text
        assert applied.json()["state"] == "applied"
        assert applied.json()["applied_annotation_ids"] == [str(first.items[0].id)]
        replay = client.post(f"{root}/{first.id}/apply", json={"annotation_ids": [str(first.items[1].id)]})
        assert replay.status_code == 409
        assert client.post(f"{root}/{first.id}/propose", json={"changes": []}).status_code == 404
    assert _source_state(chapters)["entries"][SECOND] == SOURCE_ENTRIES[SECOND]
