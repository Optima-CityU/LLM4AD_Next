"""Isolated service contracts for preservation-aware runtime source setup."""

from __future__ import annotations

import os
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.services import paper_service


@pytest.fixture
def workspace_source(tmp_path, monkeypatch):
    """Use synthetic owned identifiers and filesystem bytes without object storage."""
    workspace = SimpleNamespace(id=uuid4(), user_id=uuid4())
    source = SimpleNamespace(id=uuid4())
    root = tmp_path / "source"
    monkeypatch.setattr(paper_service, "paper_workspace_source_dir", lambda *_args: root)
    return workspace, source, root


def test_runtime_preserves_native_edits_but_explicit_committed_sync_replaces(workspace_source):
    """The new runtime option does not change deliberate committed replacement."""
    workspace, source, root = workspace_source
    entries = [("sections/05.md", b"saved")]
    assert paper_service.sync_paper_workspace_source(workspace, source, entries) == root
    (root / "sections/05.md").write_bytes(b"native unpublished chapter")

    paper_service.sync_paper_workspace_source(workspace, source, entries, preserve_unpublished=True)
    assert (root / "sections/05.md").read_bytes() == b"native unpublished chapter"

    paper_service.sync_paper_workspace_source(workspace, source, entries)
    assert (root / "sections/05.md").read_bytes() == b"saved"


def test_overlapping_saved_changes_produce_actionable_typed_409(workspace_source):
    """Runtime setup surfaces conflicts without erasing source or unrelated files."""
    workspace, source, root = workspace_source
    paper_service.sync_paper_workspace_source(workspace, source, [("draft.md", b"base")])
    (root / "draft.md").write_bytes(b"local")
    (root / "local.md").write_bytes(b"local addition")

    with pytest.raises(HTTPException) as captured:
        paper_service.sync_paper_workspace_source(
            workspace,
            SimpleNamespace(id=uuid4()),
            [("draft.md", b"upstream")],
            preserve_unpublished=True,
        )

    assert captured.value.status_code == 409
    assert captured.value.detail == {
        "code": "WORKSPACE_SOURCE_CONFLICT",
        "message": "Saved source conflicts with unpublished workspace files; resolve the conflict before continuing",
        "retryable": False,
        "paths": ["draft.md"],
        "reason": "overlapping_changes",
    }
    assert (root / "draft.md").read_bytes() == b"local"
    assert (root / "local.md").read_bytes() == b"local addition"


def test_caller_supplied_entries_do_not_download_or_replace_untracked_local_work(
    workspace_source, monkeypatch
):
    """Explicit byte entries bypass storage while migration retains unpublished work."""
    workspace, source, root = workspace_source
    root.mkdir()
    (root / "draft.md").write_bytes(b"pre-marker local work")

    def unexpected_download(_source):
        raise AssertionError("No object storage access is expected")

    monkeypatch.setattr(paper_service, "_source_entries", unexpected_download)

    paper_service.sync_paper_workspace_source(
        workspace, source, [("draft.md", b"saved")], preserve_unpublished=True
    )

    assert (root / "draft.md").read_bytes() == b"pre-marker local work"


def test_omitted_entries_read_original_saved_bytes(workspace_source, monkeypatch):
    """The ordinary service path still reads the requested immutable source once."""
    workspace, source, root = workspace_source
    reads = []

    def source_entries(requested_source):
        reads.append(requested_source.id)
        return [("draft.md", b"saved original bytes")]

    monkeypatch.setattr(paper_service, "_source_entries", source_entries)

    paper_service.sync_paper_workspace_source(workspace, source, preserve_unpublished=True)

    assert reads == [source.id]
    assert (root / "draft.md").read_bytes() == b"saved original bytes"


def test_unsafe_native_symlink_is_actionable_without_touching_target(workspace_source, tmp_path):
    """The public service reports a source conflict rather than following a link."""
    workspace, source, root = workspace_source
    paper_service.sync_paper_workspace_source(workspace, source, [("draft.md", b"base")])
    external = tmp_path / "outside.md"
    external.write_bytes(b"outside")
    try:
        (root / "link.md").symlink_to(external)
    except OSError as exc:
        if os.name == "nt" and exc.winerror in {50, 1314}:
            pytest.skip("Symbolic link creation is unavailable to this Windows process")
        raise

    with pytest.raises(HTTPException) as captured:
        paper_service.sync_paper_workspace_source(
            workspace, source, [("draft.md", b"base")], preserve_unpublished=True
        )

    assert captured.value.status_code == 409
    assert captured.value.detail["code"] == "WORKSPACE_SOURCE_CONFLICT"
    assert captured.value.detail["reason"] == "unsafe_local_file"
    assert captured.value.detail["paths"] == ["link.md"]
    assert external.read_bytes() == b"outside"
    assert (root / "draft.md").read_bytes() == b"base"
