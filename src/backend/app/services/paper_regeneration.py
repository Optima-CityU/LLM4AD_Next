"""Prepare a recoverable manuscript scope before the author requests a fresh draft."""

from __future__ import annotations

import uuid

from fastapi import HTTPException
from sqlmodel import Session

from app import models
from app.schemas.paper_regions import PaperRegenerationRequest, PaperRegenerationResult
from app.services import paper_regions, paper_revision_history
from app.services.paper_rebuttal_flow import _lock_manuscript
from app.services.paper_rebuttal_incremental import active_reviews, reviewer_identities

_STAGES = {"rebuttal_baseline", "autorebuttal", "ac_summary"}
_DERIVED = {
    "analysis",
    "baseline",
    "strategy",
    "draft",
    "compliance",
    "rendered",
    "reviewer_responses",
    "ac_summary_sources",
    "chair_message",
    "reply_review_versions",
    "reply_concerns_changed",
    "citation_matches",
}


def _plan(workspace, reports, review_id, revision):
    """Project the exact result without changing SQL rows, files or consent."""
    context = workspace.rebuttal_context or {}
    owners = reviewer_identities(context, reports)
    entire = review_id is None

    def selected(row):
        return entire or owners.get(row.get("reviewer_id")) == review_id

    analysis = context.get("analysis") or {}
    concerns = analysis.get("concerns") or []
    cards = analysis.get("reviewer_cards") or []
    entries = workspace.rebuttal_entries or []
    removed_concerns = [row for row in concerns if selected(row)]
    removed_entries = [row for row in entries if selected(row)]
    keep = [row for row in entries if not selected(row)]
    keep_concerns = [row for row in concerns if not selected(row)]
    concern_ids = {row.get("id") for row in removed_concerns}
    entry_ids = {row.get("id") for row in removed_entries}
    if not entire and (
        any(row.get("id") in entry_ids for row in keep) or any(row.get("id") in concern_ids for row in keep_concerns)
    ):
        raise HTTPException(status_code=409, detail="Overlapping legacy response identities")

    summaries = context.get("reviewer_responses") or {}
    rendered = context.get("rendered") or context.get("compliance") or {}
    shared = rendered.get("global_response")
    links = (shared or {}).get("concern_ids") or []
    changed = bool(shared and (entire or not concern_ids.isdisjoint(links)))
    full = bool(rendered.get("text") or rendered.get("rendered_text"))
    previous = bool(
        removed_entries
        or removed_concerns
        or any(selected(card) for card in cards)
        or review_id in summaries
        or changed
        or (
            entire
            and (
                any(context.get(key) for key in _DERIVED) or _STAGES.intersection(workspace.proposal_stage_states or {})
            )
        )
    )
    plan = PaperRegenerationResult(
        revision=revision,
        review_ids=sorted(reports) if entire else [review_id],
        concern_count=len(removed_concerns),
        reply_count=len(removed_entries),
        summary_count=len(summaries) if entire else int(review_id in summaries),
        shared_changed=changed,
        clears_chair=bool(workspace.chair_message),
        clears_full=full,
        has_work=previous,
    )
    # Only derived writing is disposable. Keep source facts, constraints and control pointers.
    updated = {k: v for k, v in context.items() if k not in _DERIVED}
    if entire:
        return plan, updated, keep

    updated["analysis"] = {
        "concerns": keep_concerns,
        "reviewer_cards": [row for row in cards if not selected(row)],
    }
    for key, remove in (
        ("reviewer_responses", {review_id}),
        ("reply_review_versions", entry_ids),
    ):
        remaining = {k: v for k, v in (context.get(key) or {}).items() if k not in remove}
        if remaining:
            updated[key] = remaining

    obsolete = {"chair", *(f"entry:{key}" for key in entry_ids), *(f"concern:{key}" for key in concern_ids)}
    flagged = set(context.get("reply_concerns_changed") or []) - entry_ids
    if changed:
        obsolete.add("shared")
        remaining_links = [key for key in links if key not in concern_ids]
        # A shared response still belongs to the other linked reviewers. Retain
        # its text as a draft, but do not carry its old evidence or consent over.
        if remaining_links:
            shared = {**shared, "concern_ids": remaining_links, "citations": []}
            flagged.add("global")
        else:
            shared = None
            flagged.discard("global")
    if flagged:
        updated["reply_concerns_changed"] = sorted(flagged)
    matches = {k: v for k, v in (context.get("citation_matches") or {}).items() if k not in obsolete}
    if matches:
        updated["citation_matches"] = matches
    if keep or shared:
        updated["rendered"] = {
            "output_format": rendered.get("output_format", "markdown"),
            "text": "",
            "ready_for_submission": False,
            "needs_assembly": True,
            "global_response": shared,
        }
    return plan, updated, keep


def regenerate(
    db: Session, user: models.User, workspace_id: uuid.UUID, request: PaperRegenerationRequest
) -> PaperRegenerationResult:
    """Preview a scope or checkpoint and reconcile a confirmed regeneration atomically.

    Args:
        db: Author request session.
        user: Authenticated owner.
        workspace_id: Manuscript workspace to lock.
        request: Explicit source, scope and optional confirmation token.

    Returns:
        Impact counts, precise assistant scope and the saved checkpoint on success.
    """
    workspace, source = _lock_manuscript(db, user, workspace_id)
    if request.source_version_id != source.id:
        raise HTTPException(status_code=409, detail="The source has changed")
    reports = active_reviews(db, workspace)
    review_id = str(request.review_id) if request.review_id else None
    if not reports or (review_id is not None and review_id not in reports):
        raise HTTPException(status_code=409, detail="Select current reviewer reports")
    context = workspace.rebuttal_context or {}
    revision = paper_regions._digest(
        [
            str(workspace.id),
            str(request.source_version_id),
            review_id,
            paper_revision_history.current_state_hash(db, workspace),
            (context.get("_paper_history") or {}).get("revision"),
            (context.get("_paper_regions") or {}).get("revision"),
        ]
    )
    if request.base_revision is not None and request.base_revision != revision:
        raise HTTPException(status_code=409, detail="The preview has changed")
    result, updated, entries = _plan(workspace, reports, review_id, revision)
    if request.base_revision is None:
        return result
    if not result.has_work:
        raise HTTPException(status_code=409, detail="No generated content in this scope")
    state = paper_regions._load(workspace)
    checkpoint = paper_revision_history.capture_revision(
        db, workspace, origin="checkpoint", summary="Before regenerating reviewer replies"
    )
    if not checkpoint:
        raise HTTPException(status_code=409, detail="Cannot preserve the current version")
    updated["_paper_history"] = workspace.rebuttal_context["_paper_history"]
    workspace.rebuttal_context = updated
    workspace.rebuttal_entries = entries
    workspace.proposal_stage_states = {
        k: v for k, v in (workspace.proposal_stage_states or {}).items() if k not in _STAGES
    }
    paper_regions._save(db, workspace, state)
    paper_regions.sync_manuscript_context_best_effort(db, workspace)
    return result.model_copy(update={"checkpoint_id": checkpoint.id})
