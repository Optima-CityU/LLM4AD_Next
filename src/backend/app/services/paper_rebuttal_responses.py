"""Assemble reviewer responses from reconciled, author-confirmed manuscript regions."""

from __future__ import annotations

import uuid
from collections import Counter

from fastapi import HTTPException

from app import models
from app.schemas.paper_publication import ReviewerResponseRevisionArtifact
from app.schemas.paper_regions import PaperReviewerResponse
from app.services.paper_rebuttal_incremental import ScopedPublication, reviewer_identities


def _reports(state: dict) -> dict[str, dict]:
    """Resolve active reports from the same reconciliation that verified the checks."""
    return {
        region["review_id"]: region
        for region in state["regions"].values()
        if region["kind"] == "review_original"
    }


def _compose(
    workspace: models.PaperWorkspace,
    state: dict,
    reports: dict[str, dict],
    review_id: str,
    opening: str,
) -> dict | None:
    """Return the complete ordered response, or no result for incomplete evidence.

    Args:
        workspace: Owned manuscript under the caller's lock.
        state: Reconciled regional snapshot with current author decisions.
        reports: Original reports for the active source.
        review_id: Stable platform UUID of the report.
        opening: Assistant-authored opening supplied separately from the answers.

    Returns:
        Verbatim text and its exact provenance, or None if assembly is unsafe.
    """
    context = workspace.rebuttal_context or {}
    owners = reviewer_identities(context, reports)
    if owners.get(review_id) != review_id or not workspace.active_source_version_id:
        return None
    concerns = (context.get("analysis") or {}).get("concerns") or []
    counts = Counter(item.get("id") for item in concerns)
    order = {}
    for item in concerns:
        if owners.get(item.get("reviewer_id")) != review_id:
            continue
        identity = item.get("id")
        if not identity or counts[identity] != 1 or not (item.get("concern") or "").strip():
            return None
        order[identity] = len(order)

    entries = workspace.rebuttal_entries or []
    entry_counts = Counter(item.get("id") for item in entries)
    selected = []
    covered = set()
    shared = (context.get("rendered") or {}).get("global_response")
    for entry in [*entries, shared]:
        if not entry:
            continue
        links = entry.get("concern_ids") or []
        if entry is shared:
            # A shared reply belongs here only through explicit links to this report.
            links = [key for key in links if key in order]
            if not links:
                continue
            if entry_counts["global"]:
                return None
            identity = "global"
        else:
            if owners.get(entry.get("reviewer_id")) != review_id:
                continue
            identity = entry.get("id")
            if (
                not identity
                or identity == "global"
                or entry_counts[identity] != 1
                or any(key not in order for key in links)
            ):
                return None
        region_id = f"rebuttal:{identity}:response"
        region = state["regions"].get(region_id)
        revision = state.get("reply_checks", {}).get(region_id)
        if (
            not region
            or not revision
            or revision != region["revision"]
            or not region["content"].strip()
            or region["content"] != entry.get("response")
        ):
            return None
        covered.update(links)
        # Match the reviewer's question order and preserve saved order for ties.
        rank = order[links[0]] if links else len(order)
        answer = {
            "id": identity,
            "revision": revision,
            "confirmation": state.get("reply_check_versions", {}).get(region_id, revision),
        }
        selected.append((rank, answer, region["content"]))

    if not selected or covered != order.keys():
        return None
    selected.sort(key=lambda row: row[0])
    return {
        "source_version_id": str(workspace.active_source_version_id),
        "review_id": review_id,
        "review_revision": reports[review_id]["review_revision"],
        "opening": opening,
        "text": "\n\n".join([opening, *(body for _, _, body in selected)]),
        "answers": [answer for _, answer, _ in selected],
    }


def prepare_response(
    workspace: models.PaperWorkspace, state: dict, artifact: ReviewerResponseRevisionArtifact
) -> ScopedPublication:
    """Build one complete branch without replacing other reports or author decisions."""
    review_id = str(artifact.review_id)
    reports = _reports(state)
    response = _compose(workspace, state, reports, review_id, artifact.opening)
    if response is None:
        raise HTTPException(
            status_code=409,
            detail="Every question needs a saved answer and every answer needs current author confirmation",
        )
    response["revision"] = uuid.uuid4().hex
    previous = (workspace.rebuttal_context or {}).get("reviewer_responses") or {}
    return ScopedPublication(review_id, {"reviewer_responses": {**previous, review_id: response}})


def _project(
    workspace: models.PaperWorkspace, state: dict
) -> tuple[dict[str, PaperReviewerResponse], dict[str, str] | None]:
    """Keep prior drafts readable and return AC sources only for a complete active set."""
    saved = (workspace.rebuttal_context or {}).get("reviewer_responses") or {}
    if workspace.mode != "manuscript" or not isinstance(saved, dict) or not saved:
        return {}, None
    reports = _reports(state)
    responses = {}
    sources = {}
    for identity, record in saved.items():
        if not isinstance(record, dict) or not isinstance(record.get("text"), str):
            continue
        opening = record.get("opening")
        revision = record.get("revision")
        expected = (
            _compose(workspace, state, reports, identity, opening)
            if isinstance(opening, str) and opening.strip()
            else None
        )
        current = bool(
            expected
            and isinstance(revision, str)
            and revision
            and all(record.get(key) == value for key, value in expected.items())
        )
        responses[identity] = PaperReviewerResponse(
            opening=opening if isinstance(opening, str) else "",
            text=record["text"],
            revision=revision if isinstance(revision, str) else "",
            current=current,
        )
        if current:
            sources[identity] = revision
    return responses, sources if sources and sources.keys() == reports.keys() else None


def chair_sources(workspace: models.PaperWorkspace, state: dict) -> dict[str, str]:
    """Require the current summary revision for every report in a branch-based letter."""
    _, sources = _project(workspace, state)
    if not sources:
        raise HTTPException(
            status_code=409, detail="A current response is required for each reviewer"
        )
    return sources


def snapshot(
    workspace: models.PaperWorkspace, state: dict
) -> tuple[dict[str, PaperReviewerResponse], bool | None]:
    """Compute freshness on read, keeping old or standalone letters unverified."""
    context = workspace.rebuttal_context or {}
    responses, sources = _project(workspace, state)
    prior = context.get("ac_summary_sources")
    if not prior or not workspace.chair_message:
        return responses, None
    return responses, sources == prior
