"""Locate manuscript quotations once and project their current evidence versions."""

from __future__ import annotations

import hashlib
import io
import uuid
import zipfile
from collections import Counter
from functools import cached_property
from pathlib import PurePosixPath
from typing import TYPE_CHECKING

from pydantic import ValidationError

from app import models
from app.schemas.paper import PaperCitation
from app.schemas.paper_publication import (
    BaselineRevisionArtifact,
    ChairRevisionArtifact,
    PaperMetadataFields,
    RebuttalEntryRevisionArtifact,
    RebuttalRevisionArtifact,
    ResearchRevisionArtifact,
    ReviewAnalysisRevisionArtifact,
)
from app.schemas.paper_regions import PaperCitationMatch
from app.services import paper_service
from app.services.paper_rebuttal_incremental import current_metadata, reviewer_identities

if TYPE_CHECKING:
    from app.services.paper_citation_locator import CitationLocator


def _requests(artifact: ResearchRevisionArtifact) -> dict[str, list[PaperCitation]]:
    """Index only targets replaced by this publication, including explicit removals."""
    if isinstance(artifact, (ReviewAnalysisRevisionArtifact, BaselineRevisionArtifact)):
        analysis = artifact.analysis if isinstance(artifact, BaselineRevisionArtifact) else artifact
        return {f"concern:{item.id}": item.citations for item in analysis.concerns}
    if isinstance(artifact, RebuttalEntryRevisionArtifact):
        return {f"entry:{artifact.entry.id}": artifact.entry.citations}
    if isinstance(artifact, RebuttalRevisionArtifact):
        requests = {f"entry:{entry.id}": entry.citations for entry in artifact.entries}
        if artifact.global_response:
            requests["shared"] = artifact.global_response.citations
        return requests
    if isinstance(artifact, ChairRevisionArtifact):
        return {"chair": artifact.citations}
    return {}


def _targets(workspace: models.PaperWorkspace) -> dict[str, tuple[str, str]]:
    """Resolve unique canonical bodies and their reviewer keys without positional fallbacks."""
    context = workspace.rebuttal_context or {}
    targets = {}
    for prefix, rows, field in (
        ("entry", workspace.rebuttal_entries or [], "response"),
        ("concern", (context.get("analysis") or {}).get("concerns") or [], "concern"),
    ):
        counts = Counter(item.get("id") for item in rows)
        for item in rows:
            key = item.get("id")
            if key and counts[key] == 1 and isinstance(item.get(field), str):
                targets[f"{prefix}:{key}"] = (item[field], item.get("reviewer_id") or "")
    shared = (context.get("rendered") or {}).get("global_response")
    if isinstance(shared, dict) and isinstance(shared.get("response"), str):
        targets["shared"] = (shared["response"], "")
    if workspace.chair_message:
        targets["chair"] = (workspace.chair_message, "")
    return targets


def _shared_reports(context: dict, owners: dict[str, str]) -> set[str] | None:
    """Limit a shared answer with explicit concern links to the associated reports."""
    shared = (context.get("rendered") or {}).get("global_response")
    if not isinstance(shared, dict) or not shared.get("concern_ids"):
        return None
    links = set(shared["concern_ids"])
    concerns = (context.get("analysis") or {}).get("concerns") or []
    counts = Counter(item.get("id") for item in concerns)
    linked = {
        item["id"]: owners[item["reviewer_id"]]
        for item in concerns
        if item.get("id") in links and counts[item["id"]] == 1 and item.get("reviewer_id") in owners
    }
    return set(linked.values()) if linked.keys() == links else set()


class _Sources:
    """Read only the immutable owned objects selected by this publication."""

    def __init__(
        self,
        workspace: models.PaperWorkspace,
        source: models.PaperSourceVersion,
        reports: dict[str, models.PaperReview],
    ) -> None:
        self.source = source
        self.prefix = f"paper/{workspace.user_id}/{workspace.id}"
        self.reports = {
            key: report
            for key, report in reports.items()
            if key == str(report.id)
            and report.workspace_id == workspace.id
            and report.source_version_id == source.id
        }
        self.owners = reviewer_identities(workspace.rebuttal_context or {}, self.reports)
        self.shared_reports = _shared_reports(workspace.rebuttal_context or {}, self.owners)
        self.locators: dict[tuple[str, str, str], CitationLocator | None] = {}
        metadata = current_metadata(workspace)
        candidates = [
            path
            for path in source.manifest
            if not path.startswith(("project_context/", "materials/"))
            and PurePosixPath(path).suffix.lower() in {".md", ".markdown", ".tex", ".typ", ".pdf"}
        ]
        self.primary = candidates[0] if len(candidates) == 1 else ""
        if metadata:
            self.primary = metadata.source_path

    def path(self, citation: PaperCitation) -> str:
        """Accept canonical manifest members only, with a unique main file as fallback."""
        path = citation.path or (self.primary if citation.source == "paper" else "")
        if not path or self.source.manifest.count(path) != 1:
            return ""
        try:
            PaperMetadataFields.require_relative_file(path)
        except ValueError:
            return ""
        if PurePosixPath(path).name == paper_service.PAPER_DIRECTORY_MARKER:
            return ""
        return path

    @cached_property
    def bundle(self) -> bytes:
        """Fetch at most one immutable manuscript object for all quoted files."""
        source = self.source
        PaperMetadataFields.require_relative_file(source.filename)
        if source.object_key != f"{self.prefix}/sources/{source.id}/current/{source.filename}":
            raise ValueError("Unexpected manuscript location")
        raw = paper_service._storage().download(source.object_key)
        if hashlib.sha256(raw).hexdigest() != source.content_hash:
            raise ValueError("Invalid manuscript hash")
        return raw

    def _content(self, path: str, review_id: str) -> str | bytes:
        """Read one verified report or one exact, bounded manifest member."""
        if review_id:
            report = self.reports[review_id]
            if report.object_key not in {
                f"{self.prefix}/reviews/{review_id}/review.md",
                f"{self.prefix}/regions/reviews/{review_id}/{report.content_hash}.md",
            }:
                raise ValueError("Unexpected report location")
            raw = paper_service._storage().download(report.object_key)
            if hashlib.sha256(raw).hexdigest() != report.content_hash:
                raise ValueError("Invalid report hash")
            return raw.decode("utf-8")

        if self.source.source_kind == models.PaperSourceKind.MARKDOWN.value:
            if self.source.filename != path:
                raise ValueError("Wrong manuscript file")
            raw = self.bundle
        else:
            with zipfile.ZipFile(io.BytesIO(self.bundle)) as archive:
                if archive.namelist().count(path) != 1:
                    raise ValueError("Ambiguous manuscript member")
                if archive.getinfo(path).file_size > paper_service.MAX_PAPER_EXPANDED_BYTES:
                    raise ValueError("Oversized manuscript member")
                raw = archive.read(path)
        if PurePosixPath(path).suffix.lower() == ".pdf":
            return raw
        if b"\x00" in raw:
            raise ValueError("Non-text manuscript member")
        return raw.decode("utf-8")

    def match(
        self,
        citation: PaperCitation,
        target: str,
        text: str,
        owner: str,
        identity: str,
    ) -> PaperCitationMatch:
        """Resolve a single link without allowing a failed extraction to block the draft."""
        requested = self.owners.get(citation.review_id, "") if citation.review_id else owner
        allowed = (not citation.review_id or bool(requested)) and (
            target in {"shared", "chair"} or bool(owner and requested == owner)
        )
        review = citation.source == "review"
        if target == "shared" and review and self.shared_reports is not None:
            if not citation.review_id and len(self.shared_reports) == 1:
                requested = next(iter(self.shared_reports))
            allowed = allowed and requested in self.shared_reports
        review_id = requested if allowed and review else ""
        path = self.path(citation) if allowed and not review else ""
        version = str(self.source.id) if path else ""
        if review_id:
            version = self.reports[review_id].content_hash
        match = PaperCitationMatch(
            id=identity,
            target_id=target,
            source=citation.source,
            review_id=review_id,
            path=path,
            version=version,
            quote=citation.quote,
            section=citation.section,
            claim=citation.claim,
            before="",
            after="",
            status="missing",
        )
        if not version or not citation.quote.strip() or citation.claim not in text:
            return match
        key = (path, review_id, version)
        try:
            if key not in self.locators:
                from app.services.paper_citation_locator import CitationLocator

                self.locators[key] = None
                self.locators[key] = CitationLocator(self._content(path, review_id))
            locator = self.locators[key]
            if locator is None:
                return match
            result = locator.locate(
                quote=citation.quote,
                before=citation.before,
                after=citation.after,
                page=citation.page,
            )
            if result["status"] == "ambiguous":
                return match.model_copy(update={"status": "ambiguous"})
            if result["status"] != "located":
                return match
            return PaperCitationMatch.model_validate({**match.model_dump(), **result})
        except Exception:
            # Source availability and PDF extraction must not govern manuscript persistence.
            return match


def publish_matches(
    workspace: models.PaperWorkspace,
    source: models.PaperSourceVersion,
    reports: dict[str, models.PaperReview],
    artifact: ResearchRevisionArtifact,
) -> None:
    """Merge server-issued locations into the same canonical revision as the new prose.

    Args:
        workspace: Locked manuscript after merging the publication.
        source: Owned active source version at publication time.
        reports: Refreshed review records for that version.
        artifact: Exact scoped or full publication accepted by the server.
    """
    if (
        workspace.mode != "manuscript"
        or source.workspace_id != workspace.id
        or source.id != workspace.active_source_version_id
    ):
        return
    context = workspace.rebuttal_context or {}
    existing = context.get("citation_matches") or {}
    requests = _requests(artifact)
    if not existing and not any(requests.values()):
        return
    targets = _targets(workspace)
    saved = {
        key: value for key, value in existing.items() if key in targets and key not in requests
    }
    sources = _Sources(workspace, source, reports)
    for key, citations in requests.items():
        if not citations or key not in targets:
            continue
        text, reviewer = targets[key]
        owner = sources.owners.get(reviewer, "")
        occurrences: Counter[str] = Counter()
        matches = []
        for citation in citations:
            raw = citation.model_dump_json()
            identity = uuid.uuid5(workspace.id, f"{key}:{occurrences[raw]}:{raw}").hex
            match = sources.match(citation, key, text, owner, identity)
            occurrences[raw] += 1
            saved_match = match.model_dump(mode="json")
            if match.review_id and citation.review_id and citation.review_id != match.review_id:
                saved_match["review_alias"] = citation.review_id
            matches.append(saved_match)
        saved[key] = {
            "source_version_id": str(source.id),
            "review_id": owner,
            "review_hash": sources.reports[owner].content_hash if owner else "",
            "response_hash": hashlib.sha256(text.encode()).hexdigest(),
            "matches": matches,
        }
    if saved != existing:
        updated = dict(context)
        if saved:
            updated["citation_matches"] = saved
        else:
            updated.pop("citation_matches", None)
        workspace.rebuttal_context = updated


def snapshot(
    workspace: models.PaperWorkspace, state: dict, ac_current: bool | None
) -> list[PaperCitationMatch]:
    """Project saved locations without opening source files or rewriting regional snapshots.

    Args:
        workspace: Current canonical response and manuscript metadata.
        state: Reconciled regions with authenticated current review references.
        ac_current: Whether the saved chair message still reflects confirmed replies.

    Returns:
        Current matches and stale records stripped of their highlight geometry.
    """
    context = workspace.rebuttal_context or {}
    saved = context.get("citation_matches")
    if workspace.mode != "manuscript" or not isinstance(saved, dict) or not saved:
        return []
    reports = {
        region["review_id"]: ref["version"]
        for region in state["regions"].values()
        if region["kind"] == "review_original"
        for ref in region["source_refs"]
        if ref["status"] == "current"
    }
    owners = reviewer_identities(context, reports)
    shared_reports = _shared_reports(context, owners)
    source_id = str(workspace.active_source_version_id)
    changed = set(context.get("reply_concerns_changed") or [])
    result = []
    for key, (text, reviewer) in _targets(workspace).items():
        record = saved.get(key)
        if not isinstance(record, dict):
            continue
        owner = owners.get(reviewer, "")
        stale = (
            record.get("source_version_id") != source_id
            or record.get("response_hash") != hashlib.sha256(text.encode()).hexdigest()
            or record.get("review_id") != owner
            or record.get("review_hash") != reports.get(owner, "")
            or (key == "chair" and ac_current is False)
            or (key == "shared" and "global" in changed)
            or (key.startswith("entry:") and key.removeprefix("entry:") in changed)
        )
        for raw in record.get("matches") or []:
            try:
                match = PaperCitationMatch.model_validate(raw)
            except ValidationError:
                continue
            if match.target_id != key:
                continue
            version = reports.get(match.review_id) if match.source == "review" else source_id
            alias = raw.get("review_alias")
            if (
                stale
                or (match.version and version != match.version)
                or (alias and owners.get(alias) != match.review_id)
                or (
                    key == "shared"
                    and match.review_id
                    and shared_reports is not None
                    and match.review_id not in shared_reports
                )
            ):
                match = match.model_copy(
                    update={
                        "status": "stale",
                        "page": None,
                        "start": None,
                        "end": None,
                        "rects": [],
                    }
                )
            result.append(match)
    return result
