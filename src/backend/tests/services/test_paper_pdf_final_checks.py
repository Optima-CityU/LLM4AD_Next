"""Exercise final manuscript checks with in-memory, synthetic PDFs."""

from __future__ import annotations

import json

import pymupdf
import pytest

from app.services.paper_pdf_checks import validate_pdf

_TITLE = "A synthetic study of continuous measurements"
_DIRECTIONS = [
    "参照以下提纲撰写，要求内容翔实、清晰，层次分明，标题突出。",
    "申请书正文原则上不超过３０页，鼓励简洁表达。",
    "请勿删除或改动下述提纲标题及括号中的文字。",
]
_REFERENCES = ["[1] Alpha, synthetic study.", "[2] Beta, a longer second study.", "[3] Gamma."]


def _pdf(*pages: list[tuple]) -> bytes:
    """Draw text at known first-line positions with built-in PDF fonts."""
    with pymupdf.open() as document:
        for rows in pages:
            page = document.new_page(width=500, height=650)
            for x, y, text, *sizes in rows:
                font = "helv" if text.isascii() else "china-s"
                page.insert_text((x, y), text, fontname=font, fontsize=sizes[0] if sizes else 11)
        return document.tobytes()


def _check(report: dict, code: str) -> dict:
    """Require one specific diagnostic without depending on display ordering."""
    found = [item for item in report["checks"] if item["code"] == code]
    assert len(found) == report["counts"].get(code) == 1, report
    return found[0]


@pytest.mark.parametrize("cover", [True, False])
def test_full_wrapped_opening_title_repeated(cover):
    """Block an immediate second title, including the next page after a cover."""
    first = [(60, 65, "A synthetic study of", 17), (60, 89, "continuous measurements", 17)]
    second = [(60, 140, _TITLE, 16), (60, 184, "Body text")]
    pages = [first + [(245, 625, "1")], second] if cover else [first + second]
    report = validate_pdf(_pdf(*pages), {"document_title": _TITLE})
    assert report["status"] == "failed"
    finding = _check(report, "duplicate_document_title")
    assert finding["page"] == (2 if cover else 1)
    assert finding["bbox"][0] == pytest.approx(60)
    assert _TITLE not in json.dumps(report)


@pytest.mark.parametrize(
    ("title", "pages"),
    [
        (_TITLE, [[(40, 24, _TITLE, 8), (40, 65, _TITLE, 16)], [(40, 24, _TITLE, 8), (40, 65, "Body")]]),
        (_TITLE, [[(40, 65, _TITLE, 16), (40, 110, "Introduction")], [(40, 65, _TITLE, 16)]]),
        (_TITLE, [[(40, 65, _TITLE, 16), (40, 105, _TITLE + " is discussed below.")]]),
        (_TITLE, [[(40, 65, _TITLE, 16), (40, 100, "References"), (40, 150, _TITLE)]]),
        ("正文", [[(40, 65, "正文"), (40, 100, "正文")]]),
        ("AI", [[(40, 65, "AI"), (40, 100, "AI")]]),
    ],
)
def test_running_titles_body_mentions_and_generic_labels_are_not_covers(title, pages):
    """Avoid global occurrence counts and short body-label matches."""
    report = validate_pdf(_pdf(*pages), {"document_title": title})
    assert report["status"] == "passed", report


@pytest.mark.parametrize("footer", ["Preprint. Under review.", "Manuscript for review"])
@pytest.mark.parametrize("missing", [False, True])
def test_isolated_first_page_footer_does_not_interrupt_real_prose(footer, missing):
    """Match text across the first page footer, but fail if a character really is lost."""
    pdf = _pdf(
        [(48, 578, "A scientific observation", 12), (208, 620, footer, 8)],
        [(48, 62, "emains visible" if missing else "remains visible", 12)],
    )
    report = validate_pdf(pdf, {"paragraph_fragments": ["A scientific observation remains visible"]})
    assert report["status"] == ("failed" if missing else "passed"), report
    if missing:
        assert _check(report, "missing_prose_fragment")["severity"] == "error"


def test_short_display_title_uses_font_geometry_and_visible_text():
    """A hidden PDF text layer must not simulate a second visible heading."""
    title = "几何量测"
    rows = [(180, 60, title, 16), (180, 96, title, 16)]
    visible = validate_pdf(_pdf(rows), {"document_title": title})
    assert _check(visible, "duplicate_document_title")["severity"] == "error"
    with pymupdf.open(stream=_pdf(rows[:1]), filetype="pdf") as document:
        document[0].insert_text((180, 96), title, fontname="china-s", fontsize=16, render_mode=3)
        hidden = validate_pdf(document.tobytes(), {"document_title": title})
    assert hidden["status"] == "passed", hidden


def test_legacy_instructions_are_template_only_and_at_the_opening():
    """Separate an injected stock paragraph from retained manuscript content."""
    directions = [(45, 110 + i * 22, text) for i, text in enumerate(_DIRECTIONS)]
    opening = [(200, 60, "报告正文", 16), *directions, (45, 205, "Introduction")]
    report = validate_pdf(_pdf(opening))
    assert report["status"] == "failed"
    assert _check(report, "template_instructions")["page"] == 1
    authored = validate_pdf(_pdf(opening), {"paragraph_fragments": _DIRECTIONS})
    assert authored["status"] == "passed", authored
    for rows in [[(45, 55, "Analysis of an earlier template"), *directions], [directions[0]]]:
        assert validate_pdf(_pdf(rows))["status"] == "passed"


def test_independent_opening_defects_survive_an_unrelated_authored_mention():
    """Report both defects even if the author discusses one instruction later."""
    rows = [(50, 45, _TITLE, 16), (50, 75, _TITLE, 16)]
    rows.extend((45, 110 + i * 22, text) for i, text in enumerate(_DIRECTIONS))
    discussion = "文中讨论参照以下提纲撰写的含义。"
    rows.append((45, 230, discussion))
    report = validate_pdf(_pdf(rows), {"document_title": _TITLE, "paragraph_fragments": [discussion]})
    assert report["status"] == "failed"
    assert _check(report, "duplicate_document_title")["page"] == 1
    assert _check(report, "template_instructions")["page"] == 1


@pytest.mark.parametrize("heading", ["（三）参考资料", "3.4 Works Cited", "Bibliography"])
def test_only_matching_whole_entries_supply_identity_and_alignment(heading):
    """Ignore unrelated numeric mentions even if they share a short prefix."""
    rows = [
        (45, 50, heading, 14),
        (45, 95, "[1] AI"),
        (45, 130, "[2] Beta"),
        (45, 170, "[1] AI is also an abbreviation."),
        (270, 210, "[2] An unrelated note."),
    ]
    report = validate_pdf(_pdf(rows), {"bibliography_entries": ["[1] AI", "[2] Beta"]})
    assert report["status"] == "passed", report
    assert report["counts"]["bibliography_entries_checked"] == 2


def test_incomplete_source_sequence_is_an_uncertain_mapping():
    """Do not fabricate an absent source entry from a non-sequential list."""
    rows = [(45, 50, "References"), (45, 95, _REFERENCES[0]), (45, 130, _REFERENCES[2])]
    report = validate_pdf(_pdf(rows), {"bibliography_entries": _REFERENCES[::2]})
    assert report["status"] == "needs_review"
    assert _check(report, "bibliography_unverified")["severity"] == "warning"


@pytest.mark.parametrize("identifier", ["AB-12", "AB12-"])
def test_inline_hyphens_are_not_discretionary_line_breaks(identifier):
    """Keep printed hyphens unless an entry actually continues on another line."""
    rows = [(45, 50, "References"), (45, 95, f"[1] Synthetic report {identifier}")]
    report = validate_pdf(_pdf(rows), {"bibliography_entries": ["[1] Synthetic report AB12"]})
    assert report["status"] == "needs_review", report
    assert _check(report, "bibliography_unverified")["severity"] == "warning"


def test_a_substring_of_another_entry_cannot_supply_a_missing_short_reference():
    """Require an independent witness for even a very short title."""
    rows = [(45, 50, "References"), (45, 95, "[2] A fair comparison")]
    report = validate_pdf(_pdf(rows), {"bibliography_entries": ["[1] AI", "[2] A fair comparison"]})
    assert report["status"] == "failed"
    assert _check(report, "missing_bibliography_entry")["severity"] == "error"


def test_numbering_added_to_the_next_chapter_still_ends_the_bibliography():
    """A later automatically numbered chapter may quote an entry literally."""
    rows = [
        (45, 50, "4 References", 16),
        (45, 90, _REFERENCES[0]),
        (45, 140, "5 Supplemental material", 16),
        (100, 170, _REFERENCES[0]),
    ]
    expected = {"bibliography_entries": [_REFERENCES[0]], "root_headings": ["References", "Supplemental material"]}
    report = validate_pdf(_pdf(rows), expected)
    assert report["status"] == "passed", report


def test_bibliography_scopes_ids_checks_marker_edges_and_ignores_wrapped_text():
    """Ignore repeated IDs in other sections and use each first visible marker."""
    first = [
        (45, 55, "References", 15),
        (45, 95, "Working notes", 14),
        (100, 130, _REFERENCES[0]),
        (90, 170, _REFERENCES[1]),
        (45, 235, "五、参考文献", 14),
        (45, 270, "［ １ ］"),
        (115, 270, "Alpha, synthetic study."),
        (45, 310, "[2] Beta, a lon-"),
        (72, 335, "ger second study."),
    ]
    second = [(45, 65, _REFERENCES[2]), (45, 120, "Appendix"), (145, 160, _REFERENCES[2])]
    expectations = {
        "headings": [{"text": name} for name in ("References", "Working notes", "五、参考文献", "Appendix")],
        "bibliography_entries": _REFERENCES,
    }
    report = validate_pdf(_pdf(first, second), expectations)
    assert report["status"] == "passed", report
    assert report["counts"]["bibliography_entries_expected"] == report["counts"]["bibliography_entries_checked"] == 3


@pytest.mark.parametrize("title_page", [True, False])
def test_actual_table_duplicates_are_not_standalone_references(title_page):
    """A table counts as page content, but its cells are not standalone entries."""
    with pymupdf.open() as document:
        page = document.new_page(width=500, height=650)
        page.insert_text((45, 50), _TITLE if title_page else "References", fontsize=16)
        for y in (80, 110, 140):
            page.draw_line((45, y), (430, y))
        for x in (45, 330, 430):
            page.draw_line((x, 80), (x, 140))
        for i, reference in enumerate(_REFERENCES[:2]):
            page.insert_text((55, 100 + 30 * i), reference)
            page.insert_text((340, 100 + 30 * i), "Evidence")
        if title_page:
            page = document.new_page(width=500, height=650)
            page.insert_text((45, 50), _TITLE, fontsize=16)
            page.insert_text((45, 90), "References")
        for i, reference in enumerate(_REFERENCES):
            page.insert_text((45, 180 + 30 * i), reference)
        expected = {"document_title": _TITLE, "table_count": 1, "bibliography_entries": _REFERENCES}
        report = validate_pdf(document.tobytes(), expected)
    assert report["counts"]["table_fragments_checked"] == 1
    assert report["status"] == "passed", report
    assert report["counts"]["bibliography_entries_checked"] == 3


@pytest.mark.parametrize(
    ("indices", "code"),
    [
        ([0, 2], "missing_bibliography_entry"),
        ([0, 1, 1, 2], "duplicate_bibliography_entry"),
        ([0, 2, 1], "bibliography_order"),
    ],
)
def test_confirmed_bibliography_defects_are_blocking(indices, code):
    """An unrelated exact occurrence cannot supply the missing reference."""
    rows = [(65, 45, _REFERENCES[1]), (45, 95, "References", 14)]
    rows.extend((45, 140 + 30 * i, _REFERENCES[index]) for i, index in enumerate(indices))
    report = validate_pdf(_pdf(rows), {"bibliography_entries": _REFERENCES})
    assert report["status"] == "failed", report
    assert _check(report, code)["severity"] == "error"
    assert "synthetic study" not in json.dumps(report)


@pytest.mark.parametrize("indent", ["position", "spaces"])
def test_measure_numbered_first_line_not_text_box_or_continuation(indent):
    """Report an actionable warning for a first-line indent in one column."""
    second = (67, 120, _REFERENCES[1]) if indent == "position" else (45, 120, "       " + _REFERENCES[1])
    rows = [(45, 40, "五、参考文献", 14), (45, 80, _REFERENCES[0]), second, (67, 160, _REFERENCES[2])]
    report = validate_pdf(_pdf(rows), {"bibliography_entries": _REFERENCES})
    assert report["status"] == "needs_review", report
    finding = _check(report, "bibliography_alignment")
    assert finding["severity"] == "warning"
    assert finding["page"] == 1 and finding["bbox"]


@pytest.mark.parametrize(
    "rows",
    [
        [(45, 50, "A numbered to-do list"), (45, 85, _REFERENCES[0])],
        [(45, 50, "References"), (45, 85, _REFERENCES[0]), (45, 120, "[2] Unclear"), (45, 160, _REFERENCES[2])],
        [(45, 50, "References"), (45, 85, _REFERENCES[0]), (45, 120, _REFERENCES[1]), (270, 85, _REFERENCES[2])],
    ],
)
def test_ambiguous_scope_partial_identity_or_columns_need_review(rows):
    """Uncertain identity or reading order cannot establish a blocking error."""
    report = validate_pdf(_pdf(rows), {"bibliography_entries": _REFERENCES})
    assert report["status"] == "needs_review", report
    assert _check(report, "bibliography_unverified")["severity"] == "warning"
    assert "bibliography_alignment" not in report["counts"]


def test_references_begin_at_the_foot_of_a_right_column_and_continue_after_a_running_title():
    """A single label on one page does not imply single-column reading order."""
    left = [(45, 70 + 20 * i, f"Earlier passage {i}.") for i in range(11)]
    right = [(270, 70 + 20 * i, f"More prose {i}.") for i in range(8)]
    right.extend([(270, 230, "References"), (270, 250, "[1] Alpha,"), (270, 270, "synthetic")])
    continuation = [(130, 35, _TITLE), (45, 75, "study."), (45, 95, _REFERENCES[1]), (45, 115, _REFERENCES[2])]
    report = validate_pdf(
        _pdf(left + right, continuation), {"document_title": _TITLE, "bibliography_entries": _REFERENCES}
    )
    assert report["counts"]["bibliography_entries_checked"] == 3, report
    assert report["status"] == "passed", report


@pytest.mark.parametrize("separate", [False, True])
def test_full_width_quote_kerning_requires_a_single_typeset_run(separate):
    """Distinguish adjacent quotes inside a CJK text run from two overlaid lines."""
    with pymupdf.open() as document:
        page = document.new_page()
        page.insert_text((50, 100), "本”" if separate else "本”“待核", fontname="china-s", fontsize=11)
        if separate:
            page.insert_text((62.1, 100), "“待核", fontname="china-s", fontsize=11)
        else:
            # Apply a pair adjustment of 0.9 em to adjacent full-width quotes in one TJ instruction.
            stream = page.read_contents().replace(b"201d201c", b"201d>900<201c")
            document.update_stream(page.get_contents()[0], stream)
        words = page.get_text("words")
        assert len(words) == 2 and words[0][2] - words[1][0] > 9
        report = validate_pdf(document.tobytes(), {})
    assert report["counts"].get("text_overlap", 0) == int(separate), report


@pytest.mark.parametrize("offset", [0, 16])
@pytest.mark.parametrize("with_authors", [False, True])
def test_gutter_and_repeated_reference_edges_determine_column_reading_order(offset, with_authors):
    """Match complete entries per column and compare the starts within each column."""
    entries = [f"[{i}] Study {i} continued." for i in range(1, 7)]
    rows = [(130, 45, _TITLE), (180, 110, "Anonymous conference submission")] if with_authors else []
    rows.append((45, 150, "References"))
    for i in range(6):
        x = 45 if i < 3 else 270
        y = 190 + (i % 3) * 60
        rows.extend([(x + (offset if i == 4 else 0), y, f"[{i + 1}] Study {i + 1}"), (x + 12, y + 18, "continued.")])
    report = validate_pdf(_pdf(rows), {"document_title": _TITLE, "bibliography_entries": entries})
    assert report["counts"]["bibliography_entries_checked"] == 6
    if offset:
        assert _check(report, "bibliography_alignment")["severity"] == "warning"
    else:
        assert report["status"] == "passed", report


@pytest.mark.parametrize("key", ["bibliography_working_notes", "bibliography_scope_uncertain"])
def test_projection_review_is_explicit_and_cannot_hide_prior_failures(key):
    """Keep source warnings separate from missing blocks and word collisions."""
    expected = {"bibliography_review": key, "bibliography_notes_blocks": 3}
    report = validate_pdf(_pdf([(45, 50, "Manuscript")]), expected)
    assert report["status"] == "needs_review", report
    assert _check(report, key)["severity"] == "warning"
    assert report["counts"]["bibliography_notes_blocks"] == 3
    report = validate_pdf(
        _pdf([(45, 50, "Repeated text"), (45, 50, "Repeated text")]),
        {**expected, "canonical_blocks_expected": ["block"]},
    )
    assert report["status"] == "failed"
    assert report["counts"]["text_overlap"] > 0
    assert report["counts"]["canonical_block_missing"] == 2
    assert _check(report, key)["severity"] == "warning"


def test_bibliography_checks_require_explicit_source_evidence():
    """Unknown metadata and ordinary ID lists must not add diagnostics."""
    report = validate_pdf(
        _pdf([(45, 50, "References"), (45, 95, _REFERENCES[2]), (100, 135, _REFERENCES[0])]),
        {"bibliography_review": "unsupported", "bibliography_notes_blocks": 0},
    )
    assert report["status"] == "passed", report
    assert "bibliography_notes_blocks" not in report["counts"]
