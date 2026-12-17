"""Compile visible conversation-authored layout from a guarded workspace scratch file."""

from __future__ import annotations

import os
import stat
from pathlib import Path
from typing import TYPE_CHECKING

from fastapi import HTTPException

from app.services import paper_document, paper_proposal, paper_rendering, paper_service

if TYPE_CHECKING:
    import uuid

    from sqlmodel import Session

    from app import models
    from app.schemas.paper_rendering import PaperRenderResponse


def _read_workspace_file(root: Path, relative: str, limit: int) -> bytes:
    """Read bounded regular files through no-follow directory descriptors."""
    parts = Path(relative).parts
    if not parts or any(part in {"", ".", "..", "/"} for part in parts):
        raise ValueError("Invalid workspace-relative file")
    descriptors = []
    try:
        descriptors.append(os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW))
        for part in parts[:-1]:
            descriptors.append(os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptors[-1]))
        descriptor = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptors[-1])
        descriptors.append(descriptor)
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > limit:
            raise ValueError("Workspace file is not regular or exceeds its allowed size")
        chunks = []
        remaining = limit + 1
        while remaining:
            chunk = os.read(descriptor, min(remaining, 64 * 1024))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        value = b"".join(chunks)
        if len(value) > limit:
            raise ValueError("Workspace file exceeds its allowed size")
        return value
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def _verify_manuscript(root: Path, resources: dict[str, bytes], paths: list[str]) -> None:
    """Require the native reader's Markdown to equal the immutable saved source."""
    try:
        for path in paths:
            if _read_workspace_file(root, f"source/{path}", len(resources[path])) != resources[path]:
                raise ValueError("Manuscript bytes differ")
    except (OSError, ValueError, KeyError) as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "MANUSCRIPT_NOT_SAVED",
                "message": "The workspace manuscript differs from the saved source; save or refresh it before final rendering",
            },
        ) from exc


def render_final_document(
    db: Session,
    user: models.User,
    workspace_id: uuid.UUID,
    source_version_id: uuid.UUID,
    expected_source_hash: str,
    *,
    adapter_path: str | None = None,
    layout_plan: dict | None = None,
) -> PaperRenderResponse:
    """Render a visible native tool candidate without exporting or editing source.

    Args:
        db: Session authorizing the workspace and exact immutable source.
        user: Authenticated owner represented by the private runtime endpoint.
        workspace_id: Owner-scoped native workspace.
        source_version_id: Exact active canonical source reviewed by the author.
        expected_source_hash: Source content hash observed before the tool call.
        adapter_path: The source-bound layout.typ in the existing scratch tree.
        layout_plan: Optional bounded numeric baseline, never manuscript content.

    Returns:
        A checked preview candidate requiring the separate interactive confirmation.
    """
    workspace, source = paper_service._owned_source_version(db, user.id, source_version_id)
    if workspace.id != workspace_id:
        raise HTTPException(status_code=404, detail="Paper source not found")
    if (
        workspace.mode != "proposal"
        or workspace.active_source_version_id != source.id
        or source.content_hash != expected_source_hash
    ):
        raise HTTPException(
            status_code=409,
            detail={"code": "SOURCE_CHANGED", "message": "Review the current saved manuscript before rendering"},
        )
    entries = paper_service._source_entries(source)
    resources = dict(entries)
    paths = [chapter.path for chapter in paper_proposal.chapter_index(entries, workspace.proposal_entry_path)]
    if not paths or any(not path.lower().endswith((".md", ".markdown")) for path in paths):
        raise HTTPException(
            status_code=422, detail="Final document rendering requires saved canonical Markdown chapters"
        )
    root = paper_service.paper_workspace_root(user.id, workspace.id)
    _verify_manuscript(root, resources, paths)
    adapter = None
    if adapter_path is not None:
        relative = f".research/drafts/typesetting/{source.id}/layout.typ"
        if adapter_path != f"/workspace/{relative}":
            raise HTTPException(
                status_code=422, detail="Layout adapter must use this source's typesetting scratch layout.typ path"
            )
        try:
            adapter = _read_workspace_file(root, relative, paper_document.MAX_LAYOUT_ADAPTER_BYTES).decode("utf-8")
        except (OSError, ValueError, UnicodeError) as exc:
            raise HTTPException(
                status_code=422,
                detail="Layout adapter must be a regular, symlink-free UTF-8 presentation file of at most 32 KiB",
            ) from exc
        try:
            paper_document.validate_layout_adapter(adapter)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    result = paper_rendering.render_source_version(
        db,
        user,
        source.id,
        entry_paths=paths,
        expected_source_hash=expected_source_hash,
        layout_plan=layout_plan,
        layout_adapter=adapter,
        register_export=False,
    )
    _verify_manuscript(root, resources, paths)
    return result
