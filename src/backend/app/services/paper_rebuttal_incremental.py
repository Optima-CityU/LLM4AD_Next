"""Resolve report ownership and merge scoped manuscript publications."""

from __future__ import annotations

import uuid
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import PurePosixPath

from fastapi import HTTPException
from pydantic import ValidationError
from sqlmodel import Session, select

from app import models
from app.schemas.paper_publication import (
    PaperMetadataRevisionArtifact,
    RebuttalEntryRevisionArtifact,
    ReviewAnalysisRevisionArtifact,
)
from app.schemas.paper_regions import PaperMetadata, PaperMetadataPatch
from app.services.paper_service import PAPER_DIRECTORY_MARKER


def _bound_metadata(workspace: models.PaperWorkspace) -> dict:
    """Resolve facts recorded against the active source only."""
    raw = (workspace.rebuttal_context or {}).get("paper_metadata")
    if (
        workspace.mode != "manuscript"
        or not workspace.active_source_version_id
        or not isinstance(raw, dict)
        or raw.get("source_version_id") != str(workspace.active_source_version_id)
    ):
        return {}
    return raw


def current_metadata(workspace: models.PaperWorkspace) -> PaperMetadata | None:
    """Expose only complete metadata, keeping partial historical records read-only."""
    raw = _bound_metadata(workspace)
    if not raw:
        return None
    try:
        return PaperMetadata.model_validate(raw)
    except ValidationError:
        # Incomplete historical records cannot establish an active primary file.
        return None


def prepare_metadata(
    workspace: models.PaperWorkspace,
    source: models.PaperSourceVersion,
    request: PaperMetadataRevisionArtifact | PaperMetadataPatch,
) -> PaperMetadata:
    """Validate a metadata revision before the caller checkpoints any content.

    Args:
        workspace: Locked manuscript belonging to the caller.
        source: Current immutable source and its saved relative file manifest.
        request: Extracted facts or an explicit author correction.

    Returns:
        Metadata carrying a server-issued origin, source identity and edit token.
    """
    if source.workspace_id != workspace.id or source.id != workspace.active_source_version_id:
        raise HTTPException(status_code=409, detail="The active manuscript changed")
    existing = current_metadata(workspace)
    author = isinstance(request, PaperMetadataPatch)
    if author:
        if request.source_version_id != source.id or request.base_revision != (
            existing.revision if existing else None
        ):
            raise HTTPException(
                status_code=409, detail="Paper metadata changed. Reload before saving."
            )
    elif _bound_metadata(workspace).get("origin") == "author":
        raise HTTPException(
            status_code=409, detail="The author has corrected this paper's metadata"
        )
    if (
        source.manifest.count(request.source_path) != 1
        or PurePosixPath(request.source_path).name == PAPER_DIRECTORY_MARKER
    ):
        raise HTTPException(status_code=422, detail="Select a main file in the active manuscript")

    fields = request.model_dump(
        exclude={"type", "source_version_id", "base_revision"}, exclude_unset=author
    )
    if author and existing:
        fields = {
            **existing.model_dump(exclude={"source_version_id", "revision", "origin"}),
            **fields,
        }
    return PaperMetadata(
        **fields,
        source_version_id=source.id,
        origin="author" if author else "assistant",
        revision=uuid.uuid4().hex,
    )


def reviewer_identities(context: dict, active_review_ids: Iterable[str]) -> dict[str, str]:
    """Resolve platform identities and explicit, unambiguous reviewer aliases.

    Args:
        context: Stored rebuttal context, including any prior baseline intake.
        active_review_ids: Owned report UUID strings for the active source version.

    Returns:
        Reviewer identifiers mapped to their canonical report UUID strings.
        Unknown reports, conflicting mappings and aliases impersonating UUIDs
        are excluded. Display labels never establish ownership.
    """
    active = set(active_review_ids)
    owners = {identity: {identity} for identity in active}
    intake = context.get("intake")
    sources = intake.get("reviewer_sources") if isinstance(intake, dict) else None
    if not isinstance(sources, list):
        sources = []
    for source in sources:
        if not isinstance(source, dict):
            continue
        alias = source.get("reviewer_id")
        if not isinstance(alias, str) or not alias or alias != alias.strip():
            continue
        target = str(source.get("review_id"))
        try:
            identity = str(uuid.UUID(alias))
        except ValueError:
            identity = target
        owners.setdefault(alias, set()).update((identity, target))
    return {
        alias: next(iter(ids)) for alias, ids in owners.items() if len(ids) == 1 and ids <= active
    }


def retain_reply_basis(
    workspace: models.PaperWorkspace, review: models.PaperReview, previous: str, current: str
) -> None:
    """Remember the previous report for legacy replies when the author changes it.

    Args:
        workspace: Locked workspace containing the saved responses.
        review: Owned report being corrected.
        previous: Content hash of the archived report.
        current: Content hash of the replacement.
    """
    if (
        previous == current
        or workspace.mode != models.ResearchWorkspaceMode.MANUSCRIPT.value
        or review.source_version_id != workspace.active_source_version_id
    ):
        return
    context = workspace.rebuttal_context or {}
    report_id = str(review.id)
    owners = reviewer_identities(context, [report_id])
    entries = [row for row in workspace.rebuttal_entries or [] if isinstance(row, dict)]
    counts = Counter(row["id"] for row in entries if isinstance(row.get("id"), str))
    versions = dict(context.get("reply_review_versions") or {})
    for row in entries:
        entry_id = row.get("id")
        reviewer = row.get("reviewer_id")
        if (
            isinstance(entry_id, str)
            and entry_id.strip()
            and counts[entry_id] == 1
            and isinstance(reviewer, str)
            and owners.get(reviewer) == report_id
        ):
            versions.setdefault(entry_id, previous)
    if versions and versions != context.get("reply_review_versions"):
        workspace.rebuttal_context = {**context, "reply_review_versions": versions}


def mark_needs_assembly(context: dict) -> None:
    """Retain the last submission while marking the current responses unassembled.

    Args:
        context: Caller-owned copy of the rebuttal context to update in place.
    """
    rendered = dict(context.get("rendered") or {})
    if not isinstance(rendered.get("text"), str):
        compliance = context.get("compliance") or {}
        rendered["text"] = compliance.get("rendered_text") or ""
        for field in ("global_response", "findings", "open_placeholders"):
            if field in compliance:
                rendered.setdefault(field, compliance[field])
    plan = (context.get("strategy") or {}).get("format_plan") or {}
    rendered.setdefault("output_format", plan.get("output_format") or "markdown")
    rendered.update(needs_assembly=True, ready_for_submission=False)
    context["rendered"] = rendered


def active_reviews(db: Session, workspace: models.PaperWorkspace) -> dict[str, models.PaperReview]:
    """Refresh current report identities under the caller's workspace lock."""
    reports = db.exec(
        select(models.PaperReview)
        .where(
            models.PaperReview.workspace_id == workspace.id,
            models.PaperReview.source_version_id == workspace.active_source_version_id,
        )
        .execution_options(populate_existing=True)
    ).all()
    return {str(review.id): review for review in reports}


def full_reply_versions(
    context: dict, entries: list[dict], reports: dict[str, models.PaperReview]
) -> dict[str, str]:
    """Record only unambiguous evidence bases for a legacy-compatible full submission."""
    owners = reviewer_identities(context, reports)
    counts = Counter(entry["id"] for entry in entries)
    return {
        entry["id"]: reports[owners[entry["reviewer_id"]]].content_hash
        for entry in entries
        if counts[entry["id"]] == 1 and entry["reviewer_id"] in owners
    }


@dataclass
class ScopedPublication:
    """A validated change applied after checkpointing the original workspace."""

    review_id: str
    context_patch: dict
    entries: list[dict] | None = None


def _replace_report(
    rows: list[dict], replacement: list[dict], owners: dict[str, str], review_id: str
) -> list[dict]:
    """Replace one report in its original position and keep all siblings in order."""
    retained = []
    inserted = False
    for row in rows:
        if owners.get(row.get("reviewer_id")) != review_id:
            retained.append(row)
        elif not inserted:
            retained.extend(replacement)
            inserted = True
    if not inserted:
        retained.extend(replacement)
    return retained


def analysis_patch(context: dict, analysis: dict, entries: list[dict]) -> dict:
    """Flag linked replies when an existing question changes or disappears.

    Args:
        context: Current manuscript evidence and previously recorded flags.
        analysis: Fully merged analysis, even for a single-report revision.
        entries: Existing responses retained by the analysis update.

    Returns:
        The changed context fields. Reordering or adding unrelated questions
        does not invalidate an existing response.
    """
    before = (context.get("analysis") or {}).get("concerns") or []
    after = {item.get("id"): item for item in analysis.get("concerns") or []}
    changed = {item.get("id") for item in before if item != after.get(item.get("id"))}
    patch = {"analysis": analysis}
    if not changed:
        return patch
    affected = set(context.get("reply_concerns_changed") or [])
    for entry in entries:
        if entry.get("id") and not changed.isdisjoint(entry.get("concern_ids") or []):
            affected.add(entry["id"])
    shared = (context.get("rendered") or {}).get("global_response")
    if isinstance(shared, dict) and not changed.isdisjoint(shared.get("concern_ids") or []):
        affected.add("global")
    if affected:
        patch["reply_concerns_changed"] = sorted(affected)
    return patch


def _prepare_analysis(
    artifact: ReviewAnalysisRevisionArtifact,
    context: dict,
    entries: list[dict],
    owners: dict[str, str],
) -> ScopedPublication:
    """Validate report ownership and replace only its explicitly requested analysis."""
    review_id = str(artifact.review_id)
    card = artifact.reviewer_card
    if (
        owners.get(review_id) != review_id
        or any(owners.get(item.reviewer_id) != review_id for item in artifact.concerns)
        or (card is not None and owners.get(card.reviewer_id) != review_id)
    ):
        raise HTTPException(status_code=422, detail="Analysis must belong to one active report")

    analysis = dict(context.get("analysis") or {})
    concerns = analysis.get("concerns") or []
    ids = {item.id for item in artifact.concerns}
    if any(
        item.get("id") in ids and owners.get(item.get("reviewer_id")) != review_id
        for item in concerns
    ):
        raise HTTPException(
            status_code=409, detail="A concern ID already belongs to another report"
        )
    # A retired ID can still be referenced by a retained response or reviewer card.
    cards = analysis.get("reviewer_cards") or []
    if any(
        not ids.isdisjoint(record.get("concern_ids") or [])
        and owners.get(record.get("reviewer_id")) != review_id
        for record in [*entries, *cards]
    ):
        raise HTTPException(
            status_code=409, detail="A concern ID is still linked to a different report"
        )

    analysis["concerns"] = _replace_report(
        concerns, [item.model_dump(mode="json") for item in artifact.concerns], owners, review_id
    )
    if card is not None:
        analysis["reviewer_cards"] = _replace_report(
            cards, [card.model_dump(mode="json")], owners, review_id
        )
    return ScopedPublication(review_id, analysis_patch(context, analysis, entries))


def prepare_scoped_publication(
    workspace: models.PaperWorkspace,
    artifact: ReviewAnalysisRevisionArtifact | RebuttalEntryRevisionArtifact,
    reports: dict[str, models.PaperReview],
) -> ScopedPublication:
    """Check identities and prepare a scoped merge before writing any objects.

    Args:
        workspace: Locked current manuscript revision.
        artifact: One report analysis or one author-facing response.
        reports: Reports belonging to this workspace and active paper.

    Returns:
        Only the changed context keys and, for a response, the merged entry list.

    Raises:
        HTTPException: A report, concern or entry is unknown or has conflicting ownership.
    """
    context = workspace.rebuttal_context or {}
    entries = list(workspace.rebuttal_entries or [])
    owners = reviewer_identities(context, reports)
    if isinstance(artifact, ReviewAnalysisRevisionArtifact):
        return _prepare_analysis(artifact, context, entries, owners)

    entry = artifact.entry
    review_id = owners.get(entry.reviewer_id)
    if review_id is None:
        raise HTTPException(
            status_code=422, detail="Response requires an active, unambiguous reviewer ID"
        )
    concerns = (context.get("analysis") or {}).get("concerns") or []
    for identity in entry.concern_ids:
        linked = [item for item in concerns if item.get("id") == identity]
        if len(linked) != 1 or owners.get(linked[0].get("reviewer_id")) != review_id:
            raise HTTPException(
                status_code=422, detail="Each response concern must belong to the selected report"
            )

    positions = [index for index, row in enumerate(entries) if row.get("id") == entry.id]
    if len(positions) > 1:
        raise HTTPException(status_code=409, detail="Response ID is ambiguous in the current draft")
    previous = entries[positions[0]] if positions else None
    if previous is not None and owners.get(previous.get("reviewer_id")) != review_id:
        raise HTTPException(
            status_code=409, detail="Response ID already belongs to a different or unknown reviewer"
        )
    replacement = {**(previous or {}), **entry.model_dump(mode="json")}
    if not entry.citations:
        # Empty lists are omitted from legacy-compatible publication payloads.
        replacement.pop("citations", None)
    if positions:
        entries[positions[0]] = replacement
    else:
        entries.append(replacement)

    versions = dict(context.get("reply_review_versions") or {})
    versions[entry.id] = reports[review_id].content_hash
    patch = {"reply_review_versions": versions}
    flagged = context.get("reply_concerns_changed") or []
    if entry.id in flagged:
        patch["reply_concerns_changed"] = [target for target in flagged if target != entry.id]
    if previous != replacement or not context.get("rendered"):
        pending = dict(context)
        mark_needs_assembly(pending)
        patch["rendered"] = pending["rendered"]
    return ScopedPublication(review_id, patch, entries)
