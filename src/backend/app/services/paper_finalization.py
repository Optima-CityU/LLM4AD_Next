"""Owner acknowledgements and exact-build confirmation without rewriting source."""

from __future__ import annotations

import copy
import hashlib
import uuid
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlmodel import Session, select

from app import models
from app.schemas.paper_finalization import (
    ChapterReviewUpdate,
    FinalizationChapter,
    PaperFinalization,
)
from app.services import paper_proposal, paper_rendering, paper_service, paper_templates

_KEY = "_paper_finalization"
CONFIRM_TOOL = "mcp__llm4ad_stage__confirm_final_document"


def _lock(db: Session, user, workspace_id):
    """Authorize before obtaining the row lock that serializes author actions."""
    paper_service._owned_workspace(db, user.id, workspace_id)
    return db.exec(
        select(models.PaperWorkspace)
        .where(models.PaperWorkspace.id == workspace_id, models.PaperWorkspace.user_id == user.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).one()


def _source(db, workspace):
    """Resolve the active immutable source instead of trusting a supplied path."""
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    if source is None or source.workspace_id != workspace.id or workspace.mode != "proposal":
        raise HTTPException(status_code=409, detail="A saved proposal is required for final review")
    return source


def _state(workspace):
    value = (workspace.rebuttal_context or {}).get(_KEY)
    return copy.deepcopy(value) if isinstance(value, dict) else {}


def _save(db, workspace, state):
    """Persist workflow metadata while preserving all canonical source bytes."""
    workspace.rebuttal_context = {**(workspace.rebuttal_context or {}), _KEY: state}
    db.add(workspace)
    db.commit()


def _guard(source, source_id, source_hash):
    if source.id != source_id or source.content_hash != source_hash:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "SOURCE_CHANGED",
                "message": "Review the current manuscript before continuing",
            },
        )


def _chapters(workspace, entries):
    reviews = _state(workspace).get("reviews", {})
    resources = dict(entries)
    result = []
    for chapter in paper_proposal.chapter_index(entries, workspace.proposal_entry_path):
        digest = hashlib.sha256(resources[chapter.path]).hexdigest()
        mark = reviews.get(chapter.path, {})
        reviewed = bool(
            chapter.has_content and mark.get("content_hash") == digest and mark.get("reviewed")
        )
        result.append(
            FinalizationChapter(
                id=chapter.id,
                title=chapter.title,
                path=chapter.path,
                content_hash=digest,
                has_content=chapter.has_content,
                reviewed=reviewed,
                reviewed_at=mark.get("reviewed_at") if reviewed else None,
            )
        )
    return result


def get_context(db: Session, user, workspace_id: uuid.UUID) -> PaperFinalization:
    """Read current review, template and checked-build evidence without execution."""
    workspace = paper_service._owned_workspace(db, user.id, workspace_id)
    source = _source(db, workspace)
    entries = paper_service._source_entries(source)
    chapters = _chapters(workspace, entries)
    paths = [chapter.path for chapter in chapters]
    template = paper_templates.resolve_template(dict(entries), legacy=not paths)
    result = (
        paper_rendering.get_source_version_render(db, user, source.id, entry_paths=paths)
        if paths
        else None
    )
    receipt = _state(workspace).get("confirmation", {})
    confirmed = bool(
        result
        and result.confirmed
        and result.is_current_build is True
        and receipt.get("build_id") == result.build_id
        and receipt.get("source_hash") == source.content_hash
        and all(chapter.reviewed for chapter in chapters)
        and chapters
    )
    return PaperFinalization(
        workspace_id=workspace.id,
        source_version_id=source.id,
        source_hash=source.content_hash,
        entry_paths=paths,
        chapters=chapters,
        resolved_template=template,
        template_selected=bool(template.config_path or template.legacy),
        result=result,
        confirmed=confirmed,
    )


def review_chapter(db: Session, user, workspace_id: uuid.UUID, body: ChapterReviewUpdate):
    """Acknowledge the exact saved chapter; template-only revisions retain marks."""
    workspace = _lock(db, user, workspace_id)
    source = _source(db, workspace)
    _guard(source, body.expected_source_version_id, body.expected_source_hash)
    chapters = _chapters(workspace, paper_service._source_entries(source))
    chapter = next((chapter for chapter in chapters if chapter.path == body.path), None)
    if (
        chapter is None
        or chapter.content_hash != body.content_hash
        or (body.reviewed and not chapter.has_content)
    ):
        raise HTTPException(
            status_code=409, detail="Chapter changed or has no manuscript to review"
        )
    state = _state(workspace)
    state.setdefault("reviews", {})[body.path] = {
        "content_hash": chapter.content_hash,
        "reviewed": body.reviewed,
        "reviewed_at": datetime.now(UTC).isoformat(),
        "user_id": str(user.id),
    }
    _save(db, workspace, state)
    return get_context(db, user, workspace_id)


def approval_matches(
    snapshot: dict, source_id, source_hash, build_id, *, acknowledge_warnings=False
) -> bool:
    """Require a durable user approval from the owning active native turn."""
    active = snapshot.get("active_turn") or {}
    if active.get("state") not in {"accepted", "running"}:
        return False
    for message in snapshot.get("messages", []):
        interaction = message.get("interaction") or {}
        value = interaction.get("input") or {}
        if (
            interaction.get("tool_name") == CONFIRM_TOOL
            and interaction.get("turn_id") == active.get("id", active.get("turn_id"))
            and interaction.get("state") == "answered"
            and (interaction.get("answer") or {}).get("approved") is True
            and value.get("source_version_id") == str(source_id)
            and value.get("expected_source_hash") == source_hash
            and value.get("build_id") == build_id
            and value.get("acknowledge_warnings", False) is acknowledge_warnings
        ):
            return True
    return False


def _confirmation_blockers(
    context: PaperFinalization, build_id: str, acknowledge_warnings: bool
) -> list[str]:
    """Explain unmet approval requirements without quoting manuscript content."""
    blockers = []
    pending = sum(not chapter.reviewed for chapter in context.chapters)
    if not context.chapters:
        blockers.append("No saved chapters are available for review.")
    elif pending:
        blockers.append(f"{pending} of {len(context.chapters)} chapters still need author review.")
    if not context.template_selected:
        blockers.append("Select a template.")

    result = context.result
    if result is None:
        blockers.append("Render the saved chapters before confirming.")
        return blockers
    if result.build_id != build_id or result.is_current_build is not True:
        blockers.append("The PDF build has changed or cannot be verified. Refresh the finalization context.")
        return blockers

    check = result.validation
    if check is None:
        blockers.append("The PDF has no validation report.")
        return blockers
    if check.page_count < 1 or check.checked_pages != check.page_count:
        blockers.append(f"PDF inspection incomplete ({check.checked_pages} of {check.page_count} pages).")
    errors = sorted({item.code for item in check.checks if item.severity == "error"})
    if check.status not in {"passed", "needs_review"} or errors:
        codes = f" ({', '.join(errors)})" if errors else ""
        blockers.append(f"PDF validation failed{codes}. Preserve the saved manuscript.")
        if "missing_glyph" in errors:
            blockers.append("Report the missing font coverage to the operator.")
    elif result.status != "ready":
        blockers.append("The PDF build is not ready.")
    elif not acknowledge_warnings and (
        check.status == "needs_review" or any(item.severity == "warning" for item in check.checks)
    ):
        blockers.append("The author must review and acknowledge the PDF warnings.")
    return blockers


def confirm_build(
    db: Session, user, workspace_id, source_id, source_hash, build_id, *, acknowledge_warnings=False
):
    """Confirm only a checked current build after the caller verifies user approval."""
    workspace = _lock(db, user, workspace_id)
    source = _source(db, workspace)
    _guard(source, source_id, source_hash)
    context = get_context(db, user, workspace_id)
    blockers = _confirmation_blockers(context, build_id, acknowledge_warnings)
    if blockers:
        raise HTTPException(status_code=409, detail=" ".join(blockers))
    result = context.result
    assert result is not None
    from app.services.paper_final_render import _verify_manuscript

    _verify_manuscript(
        paper_service.paper_workspace_root(user.id, workspace_id),
        dict(paper_service._source_entries(source)),
        context.entry_paths,
    )
    storage = paper_service._storage()
    prefix = f"{paper_rendering._render_prefix(user.id, workspace_id, source)}/{build_id}"
    stored = paper_rendering._stored_render(storage, prefix)
    computed = {"expected_build_id", "is_current_build"}
    if stored is None or stored.model_dump(exclude=computed) != result.model_dump(exclude=computed):
        raise HTTPException(
            status_code=409, detail="The checked PDF artifact is unavailable or changed"
        )
    result.confirmation_required = True
    result.confirmed = True
    storage.upload(
        f"{prefix}/manifest.json",
        result.model_dump_json().encode(),
        content_type="application/json",
    )
    paper_rendering._remember_render(
        storage,
        paper_rendering._render_prefix(user.id, workspace_id, source),
        context.entry_paths,
        result,
    )
    paper_rendering._register_export(db, workspace, source, prefix)
    workspace = _lock(db, user, workspace_id)
    _guard(_source(db, workspace), source_id, source_hash)
    state = _state(workspace)
    state["confirmation"] = {
        "source_version_id": str(source_id),
        "source_hash": source_hash,
        "build_id": build_id,
        "confirmed_at": datetime.now(UTC).isoformat(),
        "user_id": str(user.id),
    }
    _save(db, workspace, state)
    return get_context(db, user, workspace_id)
