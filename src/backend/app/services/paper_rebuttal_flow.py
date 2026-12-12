"""Source-bound manuscript metadata and author verification of saved responses."""

from __future__ import annotations

import hashlib
import io
import uuid
import zipfile

from fastapi import HTTPException
from sqlmodel import Session

from app import models
from app.schemas import paper_regions as schemas
from app.services import paper_regions, paper_revision_history, paper_service
from app.services.paper_rebuttal_incremental import (
    active_reviews,
    current_metadata,
    prepare_metadata,
    reviewer_identities,
)


def _main_file_hash(source: models.PaperSourceVersion, path: str) -> str | None:
    """Hash only the named member of an intact, immutable source bundle."""
    if source.source_kind == models.PaperSourceKind.MARKDOWN.value:
        return source.content_hash if source.filename == path else None
    try:
        raw = paper_service._storage().download(source.object_key)
        if hashlib.sha256(raw).hexdigest() != source.content_hash:
            return None
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if archive.namelist().count(path) != 1:
                return None
            with archive.open(path) as member:
                return hashlib.file_digest(member, "sha256").hexdigest()
    except (KeyError, OSError, zipfile.BadZipFile):
        return None


def rebind_unchanged_metadata(
    workspace: models.PaperWorkspace,
    parent: models.PaperSourceVersion,
    source: models.PaperSourceVersion,
    payloads: list[tuple[str, bytes]],
) -> None:
    """Retain explicit main-file facts only across byte-identical source transitions.

    Args:
        workspace: Locked manuscript with the previous source still active.
        parent: Immutable source from which the author is editing.
        source: New validated source about to become active.
        payloads: Exact input files used to publish the new source.
    """
    metadata = current_metadata(workspace)
    if (
        metadata is None
        or metadata.source_version_id != parent.id
        or parent.workspace_id != workspace.id
        or source.workspace_id != workspace.id
        or source.parent_version_id != parent.id
    ):
        return
    path = metadata.source_path
    if parent.manifest.count(path) != 1 or source.manifest.count(path) != 1:
        return
    incoming = [raw for name, raw in payloads if name == path]
    if len(incoming) != 1:
        return
    if _main_file_hash(parent, path) != hashlib.sha256(incoming[0]).hexdigest():
        return
    workspace.rebuttal_context = {
        **workspace.rebuttal_context,
        "paper_metadata": {
            **metadata.model_dump(mode="json"),
            "source_version_id": str(source.id),
            "revision": uuid.uuid4().hex,
        },
    }


def _lock_manuscript(
    db: Session, user: models.User, workspace_id: uuid.UUID
) -> tuple[models.PaperWorkspace, models.PaperSourceVersion]:
    """Refresh the owned workspace and require its current manuscript source."""
    workspace = paper_regions._lock(db, user, workspace_id)
    if workspace.mode != models.ResearchWorkspaceMode.MANUSCRIPT.value:
        raise HTTPException(status_code=422, detail="Select a manuscript workspace")
    source = (
        db.get(
            models.PaperSourceVersion, workspace.active_source_version_id, populate_existing=True
        )
        if workspace.active_source_version_id
        else None
    )
    if not source or source.workspace_id != workspace.id:
        raise HTTPException(status_code=409, detail="The active manuscript is unavailable")
    return workspace, source


def patch_paper_metadata(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: schemas.PaperMetadataPatch,
) -> schemas.PaperMetadata:
    """Record an author correction and its before-image in the existing history.

    Args:
        db: Session owning the workspace lock and history transaction.
        current_user: Authenticated author.
        workspace_id: Manuscript workspace to update.
        request: Corrected facts and exact observed metadata revision.

    Returns:
        Saved author metadata with its new revision token.
    """
    workspace, source = _lock_manuscript(db, current_user, workspace_id)
    metadata = prepare_metadata(workspace, source, request)
    paper_revision_history.capture_revision(
        db, workspace, origin="checkpoint", summary="Before paper metadata correction"
    )
    workspace.rebuttal_context = {
        **(workspace.rebuttal_context or {}),
        "paper_metadata": metadata.model_dump(mode="json"),
    }
    paper_revision_history.capture_revision(
        db, workspace, origin="author", summary="Corrected paper metadata", commit=True
    )
    paper_regions.sync_manuscript_context_best_effort(db, workspace)
    return metadata


def set_reply_check(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: schemas.PaperReplyCheck,
) -> schemas.PaperRegionSnapshot:
    """Confirm or revoke one saved response without changing the publication base.

    Args:
        db: Session owning the workspace lock and immutable snapshot pointer.
        current_user: Authenticated author.
        workspace_id: Manuscript workspace containing the response.
        request: Decision pinned to the revision the author reviewed.

    Returns:
        Current editable regions and only the still-valid confirmations.
    """
    workspace, _ = _lock_manuscript(db, current_user, workspace_id)
    state = paper_regions._load(workspace)
    before = paper_regions._digest(state)
    paper_regions._reconcile(db, workspace, state)
    region = paper_regions._target(state, request.region_id, request.base_revision)
    paper_regions._require_response_target(workspace, region)
    if not region["content"].strip():
        raise HTTPException(status_code=422, detail="Select a nonempty response")
    if region["kind"] == "rebuttal_entry":
        entry = workspace.rebuttal_entries[region["target"][1]]
        owners = reviewer_identities(
            workspace.rebuttal_context or {}, active_reviews(db, workspace)
        )
        if entry.get("reviewer_id") not in owners:
            raise HTTPException(
                status_code=422, detail="Select a response linked to an active report"
            )

    if request.checked:
        checks = state.setdefault("reply_checks", {})
        if request.region_id not in checks:
            # Rechecking unchanged text is a new decision, unlike replaying an existing check.
            state.setdefault("reply_check_versions", {})[request.region_id] = uuid.uuid4().hex
            checks[request.region_id] = request.base_revision
    else:
        state.get("reply_checks", {}).pop(request.region_id, None)
        state.get("reply_check_versions", {}).pop(request.region_id, None)
    return paper_regions._finish_snapshot(db, workspace, state, before)
