"""Check publication-time citation resolution against isolated manuscript evidence."""

from __future__ import annotations

import sys
import uuid

import pytest
from pydantic import ValidationError

from app import models
from app.schemas.paper import PaperCitation
from app.schemas.paper_publication import parse_artifact, publication_schemas
from app.schemas.paper_regions import PaperRegionPatch
from app.services import paper_regions, paper_service
from tests.services.test_paper_annotation_batches import _apply, _candidate, _create, _item
from tests.services.test_paper_publication import publication as publication
from tests.services.test_paper_publication_incremental import analysis, publish, reply
from tests.services.test_paper_publication_incremental import manuscript as manuscript
from tests.services.test_paper_rebuttal_flow import author as author

REVIEW = {"source": "review", "quote": "this sample"}
PAPER = {"source": "paper", "quote": "Author paper"}


def _reply(review, *citations, name="one"):
    """Attach quote requests without altering the answer or legacy source references."""
    artifact = reply(review, name)
    artifact["entry"]["citations"] = list(citations)
    return artifact


def _snapshot(manuscript):
    """Load the public snapshot through the normal ownership guard."""
    db, user, _, workspace, *_ = manuscript
    return paper_regions.get_snapshot(db, user, workspace.id)


def _edit(manuscript, region_id, content):
    """Apply an optimistic edit to a canonical region."""
    db, user, _, workspace, *_ = manuscript
    region = next(item for item in _snapshot(manuscript).regions if item.id == region_id)
    paper_regions.patch_region(
        db,
        user,
        workspace.id,
        region_id,
        PaperRegionPatch(base_revision=region.revision, content=content),
    )


def test_publication_schema_is_optional_and_legacy_payloads_are_unchanged():
    """Keep old publication receipts and fingerprints identical without quotes."""
    definitions = publication_schemas()["$defs"]
    for name in (
        "ReviewConcern",
        "ScopedReviewConcern",
        "RebuttalEntry",
        "ScopedRebuttalEntry",
        "ChairRevisionArtifact",
        "RebuttalGlobalResponse",
    ):
        assert definitions[name]["properties"]["citations"]["items"]["$ref"].endswith(
            "/PaperCitation"
        )
        assert "citations" not in definitions[name]["required"]
    old = reply(uuid.uuid4())
    assert parse_artifact(old).model_dump(mode="json") == old
    assert PaperCitation(**PAPER).path == ""
    with pytest.raises(ValidationError):
        PaperCitation(**PAPER, page=0)
    with pytest.raises(ValidationError):
        PaperCitation(**PAPER, status="located", version="fake")


def test_scoped_matches_are_versioned_and_polled_without_relocation(
    manuscript, author, monkeypatch
):
    """Resolve exact review and manuscript quotes once and project them through the API."""
    db, _, storage, workspace, _, first, _ = manuscript
    artifact = _reply(first.id, {**REVIEW, "claim": "Response"}, {**PAPER, "section": "Intro"})
    publish(manuscript, artifact)
    before = author.get("regions").json()
    review, paper = before["citations"]
    assert review["review_id"] == str(first.id)
    assert review["version"] == first.content_hash
    assert review["claim"] == "Response"
    assert (review["start"], review["end"]) == (4, 15)
    assert review["target_id"] == paper["target_id"] == "entry:one"
    assert review["status"] == paper["status"] == "located"
    assert paper["section"] == "Intro" and paper["path"] == "paper.md"
    assert paper["version"] == str(workspace.active_source_version_id)
    assert workspace.rebuttal_entries[0]["response"] == artifact["entry"]["response"]
    assert workspace.rebuttal_entries[0]["source_refs"] == artifact["entry"]["source_refs"]
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    previous = set(storage.objects)
    download = storage.download

    def guarded(key):
        """Polling must not read manuscript bytes to re-run a citation search."""
        assert key != source.object_key
        return download(key)

    monkeypatch.setattr(storage, "download", guarded)
    monkeypatch.setitem(sys.modules, "app.services.paper_citation_locator", None)
    assert author.get("regions").json() == before
    assert set(storage.objects) == previous


def test_scoped_replacement_preserves_other_targets_and_retires_removed_concerns(manuscript):
    """A single analysis cannot relocate another report's matches or strand retired IDs."""
    *_, first, second = manuscript
    for report, identity, quote in [(first, "a", "sample"), (second, "b", "leakage")]:
        artifact = analysis(report.id, identity)
        artifact["concerns"][0]["citations"] = [{**REVIEW, "quote": quote}]
        publish(manuscript, artifact)
    publish(manuscript, _reply(first.id, REVIEW))
    original = {match.target_id: match for match in _snapshot(manuscript).citations}
    assert set(original) == {"concern:a", "concern:b", "entry:one"}
    assert all(match.status == "located" for match in original.values())
    publish(manuscript, analysis(first.id))
    publish(manuscript, _reply(first.id, PAPER, REVIEW))
    matches = _snapshot(manuscript).citations
    assert not any(match.target_id == "concern:a" for match in matches)
    assert original["concern:b"] in matches
    assert original["entry:one"] in matches
    assert len(matches) == 3


def test_foreign_or_mismatched_report_and_invalid_path_stay_unresolved(manuscript):
    """Never substitute a different owned report, unknown alias or arbitrary file."""
    *_, first, second = manuscript
    publish(
        manuscript,
        _reply(
            first.id,
            {**REVIEW, "review_id": str(second.id), "quote": "leakage"},
            {**REVIEW, "review_id": str(uuid.uuid4())},
            {**REVIEW, "review_id": "Reviewer"},
            {**PAPER, "path": "../paper.md"},
            {**PAPER, "path": "/paper.md"},
            {**PAPER, "path": "absent.md"},
            {**PAPER, "claim": "Not in the answer"},
            {**PAPER, "quote": "not in paper"},
            REVIEW,
        ),
    )
    *unresolved, valid = _snapshot(manuscript).citations
    assert len(unresolved) == 8 and valid.status == "located"
    for match in unresolved:
        assert match.status == "missing" and match.start is None and not match.rects
        assert match.review_id in ("", str(first.id))
        assert match.path in ("", "paper.md")


@pytest.mark.parametrize("action", ["author", "batch", "review", "source"])
def test_changes_invalidate_only_affected_citations(manuscript, action):
    """A new response, report body or paper version never silently reanchors a quote."""
    db, user, _, workspace, _, first, second = manuscript
    publish(manuscript, _reply(first.id, REVIEW, PAPER))
    publish(manuscript, _reply(second.id, PAPER, name="sibling"))
    before = _snapshot(manuscript)
    target = "rebuttal:one:response"
    if action == "batch":
        fixture = (db, user, workspace)
        region = next(item for item in before.regions if item.id == target)
        candidate = _candidate(fixture, _create(fixture, [_item(region)]), ["Edited answer"])
        _apply(fixture, candidate)
    elif action == "author":
        _edit(manuscript, target, "Edited answer")
    elif action == "review":
        _edit(manuscript, f"review:{first.id}", "Changed wording with this sample.")
    else:
        source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
        paper_service._create_source_version(
            db,
            workspace,
            [("paper.md", b"Author paper revised")],
            change_summary="Next manuscript",
            parent=source,
        )
    after = _snapshot(manuscript)
    assert len(after.citations) == 3
    assert [item.id for item in before.citations] == [item.id for item in after.citations]
    for item in after.citations:
        if item.target_id == "entry:sibling" and action != "source":
            assert item.status == "located"
        else:
            assert item.status == "stale"
            assert item.start is None and item.end is None and not item.rects


def _replace_source(manuscript, files):
    """Publish the test bundle and move the synthetic conversation to that version."""
    db, _, _, workspace, run, *_ = manuscript
    source = paper_service._create_source_version(
        db,
        workspace,
        files,
        change_summary="Test evidence",
        parent=db.get(models.PaperSourceVersion, workspace.active_source_version_id),
    )
    run.source_version_id = source.id
    db.add(run)
    db.commit()
    return source


def test_real_bundle_pdf_and_text_use_one_index_per_source_and_version(manuscript, monkeypatch):
    """Locate one PDF page and disambiguate UTF-16 text using the surrounding prose."""
    import pymupdf

    from app.services import paper_citation_locator

    with pymupdf.open() as document:
        for _ in range(2):
            document.new_page().insert_text((72, 80), "Repeated paper result.")
        pdf = document.tobytes()
    raw = "😀 First sample.\r\nSecond sample.\r\nThird paragraph."
    path = "project_context/data/evidence.pdf"
    source = _replace_source(manuscript, [("paper.md", raw.encode()), (path, pdf)])
    *_, first, _ = manuscript
    indexed = []
    original = paper_citation_locator.CitationLocator

    def recording(content):
        """Observe real extraction without substituting any search results."""
        indexed.append(content)
        return original(content)

    monkeypatch.setattr(paper_citation_locator, "CitationLocator", recording)
    text = {**PAPER, "quote": "sample"}
    supplement = {"source": "supplement", "path": path, "quote": "paper result"}
    publish(
        manuscript,
        _reply(
            first.id,
            text,
            {**text, "before": "Second", "after": "."},
            supplement,
            {**supplement, "page": 2},
            {**supplement, "page": 3},
        ),
    )
    ambiguous_text, located, ambiguous_pdf, page, missing = _snapshot(manuscript).citations
    assert indexed == [raw, pdf]
    assert ambiguous_text.status == ambiguous_pdf.status == "ambiguous"
    assert ambiguous_text.start is None and not ambiguous_pdf.rects
    assert located.status == "located"
    assert located.start == raw.rindex("sample") + 1
    assert located.end == located.start + len("sample")
    assert located.before.endswith("Second ") and located.after.startswith(".\r\n")
    assert page.path == path and page.version == str(source.id)
    assert page.page == 2 and page.status == "located" and page.rects
    assert all(rect.page == 2 and 0 <= rect.x < rect.x + rect.width <= 1 for rect in page.rects)
    assert missing.status == "missing" and not missing.rects
    _edit(manuscript, "rebuttal:one:response", "New text")
    stale = _snapshot(manuscript).citations[3]
    assert stale.id == page.id and stale.status == "stale"
    assert stale.page is None and stale.start is None and not stale.rects
    assert indexed == [raw, pdf]


def test_full_baseline_submission_and_chair_with_saved_report_alias(manuscript):
    """Match against platform evidence only and keep all four target types independent."""
    _, _, _, workspace, _, first, second = manuscript
    source = {
        "review_id": str(first.id),
        "reviewer_id": "r1",
        "display_label": "Reviewer",
        "review_markdown": "This is fabricated.",
    }
    concern = analysis("r1", "c1")["concerns"][0]
    concern["citations"] = [REVIEW, {**REVIEW, "quote": "fabricated"}]
    publish(
        manuscript,
        {
            "type": "baseline",
            "analysis": {"concerns": [concern]},
            "intake": {"reviewer_sources": [source]},
        },
    )
    entry = _reply("r1", {**REVIEW, "review_id": "r1"}, PAPER)["entry"]
    entry["concern_ids"] = ["c1"]
    shared = {
        "title": "Overview",
        "response": "Shared answer",
        "evidence_status": "verified",
        "concern_ids": ["c1"],
        "citations": [{**REVIEW, "review_id": str(first.id)}],
    }
    draft = {
        "type": "rebuttal",
        "entries": [entry],
        "global_response": shared,
        "rendered_text": "Combined, unchanged.",
    }
    publish(manuscript, draft)
    chair = {
        "type": "ac_summary",
        "message": "Dear AC, see the manuscript.",
        "citations": [
            {**PAPER, "claim": "the manuscript"},
            {**REVIEW, "review_id": str(second.id), "quote": "leakage"},
            REVIEW,
        ],
    }
    publish(manuscript, chair)
    snapshot = _snapshot(manuscript)
    assert len(snapshot.citations) == 8
    groups = {}
    for match in snapshot.citations:
        groups.setdefault(match.target_id, []).append(match)
    assert groups.keys() == {"entry:one", "concern:c1", "shared", "chair"}
    assert [item.status for item in groups["concern:c1"]] == ["located", "missing"]
    assert groups["concern:c1"][0].review_id == str(first.id)
    assert groups["entry:one"][0].review_id == groups["shared"][0].review_id == str(first.id)
    assert [item.status for item in groups["chair"]] == ["located", "located", "missing"]
    assert groups["chair"][1].review_id == str(second.id)
    assert workspace.chair_message == chair["message"]
    assert workspace.rebuttal_output["text"] == draft["rendered_text"]
    _edit(manuscript, "chair:message", "Changed chair message")
    assert all(
        item.status == "stale"
        for item in _snapshot(manuscript).citations
        if item.target_id == "chair"
    )
    publish(manuscript, {"type": "rebuttal", "rendered_text": "New assembled text."})
    assert {item.target_id for item in _snapshot(manuscript).citations} == {"concern:c1", "chair"}


def test_metadata_can_identify_one_primary_in_ambiguous_bundle(manuscript):
    """Never guess a main manuscript from an arbitrary filename or an auxiliary directory."""
    _replace_source(
        manuscript,
        [
            ("draft/a.md", b"Author paper"),
            ("draft/b.md", b"Author paper"),
            ("project_context/extra.md", b"Author paper"),
        ],
    )
    *_, first, _ = manuscript
    artifact = _reply(first.id, PAPER, {**PAPER, "path": "draft/b.md"})
    publish(manuscript, artifact)
    assert [m.status for m in _snapshot(manuscript).citations] == ["missing", "located"]
    publish(manuscript, {"type": "paper_metadata", "title": "Draft", "source_path": "draft/a.md"})
    assert _snapshot(manuscript).citations[0].status == "missing"
    publish(manuscript, artifact)
    main, explicit = _snapshot(manuscript).citations
    assert main.path == "draft/a.md" and explicit.path == "draft/b.md"
    assert main.status == explicit.status == "located"


def test_unreadable_extraction_does_not_lose_original_reply(manuscript, monkeypatch):
    """Keep a valid draft and independently resolve other sources after one parser fails."""
    from app.services import paper_citation_locator

    _, _, _, workspace, _, first, _ = manuscript
    locator = paper_citation_locator.CitationLocator
    calls = []

    def failing(content):
        """Fail preparation of just the manuscript index."""
        calls.append(content)
        if content == "Author paper":
            raise ValueError("Private extractor failure")
        return locator(content)

    monkeypatch.setattr(paper_citation_locator, "CitationLocator", failing)
    artifact = _reply(first.id, PAPER, PAPER, REVIEW)
    publish(manuscript, artifact)
    matches = _snapshot(manuscript).citations
    assert [item.status for item in matches] == ["missing", "missing", "located"]
    assert len({item.id for item in matches}) == 3
    assert calls == ["Author paper", "Why this sample?"]
    assert workspace.rebuttal_entries[0]["response"] == artifact["entry"]["response"]
    assert all("Private" not in item.model_dump_json() for item in matches)


def test_republish_without_quotes_drops_only_replaced_references(manuscript):
    """Explicitly replacing a reply must not reattach earlier locations to new prose."""
    _, _, _, workspace, _, first, second = manuscript
    publish(manuscript, _reply(first.id, PAPER))
    publish(manuscript, _reply(second.id, PAPER, name="other"))
    previous, sibling = _snapshot(manuscript).citations
    publish(manuscript, reply(first.id, "one"))
    assert "citations" not in workspace.rebuttal_entries[0]
    assert _snapshot(manuscript).citations == [sibling]
    publish(manuscript, _reply(first.id, PAPER))
    assert _snapshot(manuscript).citations == [previous, sibling]


def test_changed_concern_only_invalidates_its_linked_response(manuscript):
    """A reassessment leaves previous material readable without suggesting it is current."""
    *_, first, second = manuscript
    report = analysis(first.id, "q1")
    publish(manuscript, report)
    linked = _reply(first.id, PAPER)
    linked["entry"]["concern_ids"] = ["q1"]
    publish(manuscript, linked)
    publish(manuscript, _reply(second.id, PAPER, name="other"))
    report["concerns"][0]["concern"] = "Different question"
    publish(manuscript, report)
    outdated, sibling = _snapshot(manuscript).citations
    assert outdated.status == "stale" and sibling.status == "located"
    publish(manuscript, linked)
    assert _snapshot(manuscript).citations[0].status == "located"


def test_review_replacement_requires_new_publication_even_if_quote_still_exists(manuscript):
    """Preserve the old version until a fresh, explicit request against the edited report."""
    *_, first, _ = manuscript
    artifact = _reply(first.id, REVIEW)
    publish(manuscript, artifact)
    previous = _snapshot(manuscript).citations[0]
    _edit(manuscript, f"review:{first.id}", "😀 New report.\r\nWhy this sample?")
    pending = _snapshot(manuscript).citations[0]
    assert pending.version == previous.version
    assert pending.status == "stale" and pending.start is None
    publish(manuscript, artifact)
    fresh = _snapshot(manuscript).citations[0]
    assert fresh.id == previous.id and fresh.version == first.content_hash != previous.version
    assert fresh.start == len("😀 New report.\r\nWhy ".encode("utf-16-le")) // 2
    assert fresh.status == "located"


def test_shared_answer_cannot_borrow_reporting_scope_from_another_branch(manuscript):
    """Limit a shared answer linked only to Q1 to the review that owns Q1."""
    *_, first, second = manuscript
    publish(manuscript, analysis(first.id, "q1"))
    publish(
        manuscript,
        {
            "type": "rebuttal",
            "global_response": {
                "title": "Shared",
                "response": "For this topic",
                "evidence_status": "verified",
                "concern_ids": ["q1"],
                "citations": [
                    {**REVIEW, "review_id": str(first.id)},
                    {**REVIEW, "review_id": str(second.id), "quote": "leakage"},
                    REVIEW,
                ],
            },
            "rendered_text": "Full draft",
        },
    )
    first_match, unrelated, inferred = _snapshot(manuscript).citations
    assert first_match.status == "located"
    assert unrelated.status == "missing" and not unrelated.review_id
    assert inferred.review_id == str(first.id) and inferred.status == "located"


@pytest.mark.parametrize("explicit", [False, True])
def test_review_alias_reassignment_cannot_move_a_saved_quote_to_another_owner(manuscript, explicit):
    """Resolve aliases through the active intake again without touching the saved anchor."""
    *_, first, second = manuscript
    baseline = {
        "type": "baseline",
        "intake": {
            "reviewer_sources": [
                {"review_id": str(first.id), "reviewer_id": "alias", "display_label": "Reviewer"},
            ]
        },
    }
    publish(manuscript, baseline)
    if explicit:
        publish(manuscript, _reply(first.id, {**REVIEW, "review_id": "alias"}))
    else:
        publish(manuscript, _reply("alias", REVIEW))
    old = _snapshot(manuscript).citations[0]
    baseline["intake"]["reviewer_sources"][0]["review_id"] = str(second.id)
    publish(manuscript, baseline)
    stale = _snapshot(manuscript).citations[0]
    assert stale.status == "stale"
    assert stale.id == old.id and stale.review_id == old.review_id == str(first.id)
    assert stale.start is stale.end is None


def test_wrong_storage_namespace_is_never_downloaded_by_resolver(manuscript, monkeypatch):
    """Reject cross-workspace object pointers before any citation-specific storage I/O."""
    from app.services import paper_citations

    db, _, storage, workspace, _, first, _ = manuscript
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    request = parse_artifact(_reply(first.id, PAPER, REVIEW))
    workspace.rebuttal_entries = [request.entry.model_dump(mode="json")]
    first.object_key = "paper/someone-else/reviews/another.md"
    source.object_key = "paper/someone-else/sources/paper.md"

    def forbid_read(key):
        """Any read here is an ownership violation."""
        pytest.fail(f"Unexpected read of {key}")

    monkeypatch.setattr(storage, "download", forbid_read)
    paper_citations.publish_matches(workspace, source, {str(first.id): first}, request)
    record = workspace.rebuttal_context["citation_matches"]["entry:one"]
    assert [item["status"] for item in record["matches"]] == ["missing", "missing"]


def test_versioned_summary_reuses_answers_without_duplicate_anchors(manuscript, author):
    """Expose one set of exact answer anchors and retire AC highlights on consent withdrawal."""
    from tests.services.test_paper_reviewer_responses import check, summary

    db, _, _, workspace, _, first, second = manuscript
    for name, report in (("one", first), ("two", second)):
        publish(manuscript, _reply(report.id, PAPER, name=name))
        check(author, name)
        db.refresh(workspace)
        publish(manuscript, summary(report.id))
    publish(manuscript, {"type": "ac_summary", "message": "To the AC", "citations": [PAPER]})
    snapshot = _snapshot(manuscript)
    assert snapshot.ac_current is True
    assert [item.target_id for item in snapshot.citations] == ["entry:one", "entry:two", "chair"]
    assert all(item.status == "located" for item in snapshot.citations)
    updated = check(author, "one", checked=False)
    assert updated["ac_current"] is False
    assert [item["status"] for item in updated["citations"]] == ["located", "located", "stale"]


def test_failed_commit_rolls_back_anchors_and_retry_is_idempotent(manuscript, monkeypatch):
    """Publication history and the corresponding matches must advance together."""
    from app.services.paper_publication import publish_revision
    from tests.services.test_paper_publication import request_for

    db, _, storage, workspace, run, first, _ = manuscript
    publish(manuscript, _reply(first.id, REVIEW))
    initial = _snapshot(manuscript)
    request = request_for(db, workspace, _reply(first.id, PAPER))
    previous = dict(storage.objects)
    upload = storage.upload

    def interrupted(key, data, **kwargs):
        """Raise after the attempted history object has been written."""
        upload(key, data, **kwargs)
        if "/history/revisions/" in key:
            raise OSError("Interrupted citation history")

    with monkeypatch.context() as interrupted_upload:
        interrupted_upload.setattr(storage, "upload", interrupted)
        with pytest.raises(OSError, match="Interrupted citation history"):
            publish_revision(db, workspace, run, request)
    db.expire_all()
    assert _snapshot(manuscript).citations == initial.citations
    assert storage.objects == previous
    receipt = publish_revision(db, workspace, run, request)
    current = _snapshot(manuscript).citations
    assert current[0].source == "paper" and current[0].status == "located"
    monkeypatch.setitem(sys.modules, "app.services.paper_citation_locator", None)
    assert publish_revision(db, workspace, run, request) == receipt
    assert _snapshot(manuscript).citations == current
