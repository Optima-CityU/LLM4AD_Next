"""Citation matching against original text and real, in-memory PDF documents."""

from __future__ import annotations

import sys
from unittest.mock import patch

import pymupdf
import pytest

from app.services import paper_citation_locator as locator


def _pdf(*pages: str, rotation: int = 0, emoji: bool = False) -> bytes:
    """Create cropped pages, optionally with an astral Unicode character mapping."""
    with pymupdf.open() as document:
        for text in pages:
            page = document.new_page(width=480, height=610)
            if text:
                page.insert_text((91, 130), text, fontsize=15)
            page.set_cropbox(pymupdf.Rect(37, 41, 430, 560))
            page.set_rotation(rotation)
        if emoji:
            # Map X to U+1F600 without a system font or external fixture.
            font = document.get_page_fonts(0)[0][0]
            cmap = document.get_new_xref()
            document.update_object(cmap, "<<>>")
            document.update_stream(
                cmap,
                b"""/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CMapName /TestMap def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
1 beginbfchar <58> <D83DDE00> endbfchar
endcmap CMapName currentdict /CMap defineresource pop end end""",
            )
            document.xref_set_key(font, "ToUnicode", f"{cmap} 0 R")
        return document.tobytes()


def _assert_range(result: dict, original: str, expected: str) -> None:
    """Verify the exclusive range directly in browser UTF-16 units."""
    assert result["status"] == "located"
    assert result["quote"] == expected
    encoded = original.encode("utf-16-le")
    assert encoded[2 * result["start"] : 2 * result["end"]].decode("utf-16-le") == expected


def _assert_unresolved(result: dict, status: str, requested: str) -> None:
    """Unresolved evidence must not have a plausible-looking location."""
    assert result["status"] == status
    assert result["quote"] == requested
    assert result["start"] is result["end"] is result["page"] is None
    assert result["rects"] == []
    assert result["before"] == result["after"] == ""


def test_whitespace_mapping_preserves_original_offsets_and_excerpt() -> None:
    """Multiple collapsed gaps before and inside the match must round-trip."""
    prefix = "首😀\r\n   例\t"
    excerpt = "α\t  😀\r\n结果\u00a0ok"
    suffix = "  后\r\n"
    original = prefix + excerpt + suffix
    result = locator.locate_citation(original, quote="α 😀 结果 ok")
    _assert_range(result, original, excerpt)
    assert result["before"] == prefix
    assert result["after"] == suffix
    assert result["page"] is None and result["rects"] == []


def test_context_requires_both_adjacent_sides_and_keeps_absolute_offset() -> None:
    """A distant context fragment must not select an unrelated occurrence."""
    original = "😀 first text one. second text two. second\r\n text\t one."
    index = locator.CitationLocator(original)
    for hints in ({}, {"before": "second"}, {"after": "one."}):
        _assert_unresolved(index.locate(quote="text", **hints), "ambiguous", "text")
    result = index.locate(quote="text", before="second ", after=" one.")
    _assert_range(result, original, "text")
    assert result["start"] == original.rindex("text") + 1
    _assert_unresolved(index.locate(quote="text", before="first", after="two."), "missing", "text")


def test_explicit_quote_boundaries_are_not_discarded() -> None:
    """Requested spaces may change width but cannot disappear inside a word."""
    original = "retesting\r\n test\t end"
    index = locator.CitationLocator(original)
    result = index.locate(quote=" test ")
    _assert_range(result, original, "\r\n test\t ")
    assert result["before"] == "retesting" and result["after"] == "end"
    _assert_unresolved(index.locate(quote=" test ", after="ing"), "missing", " test ")


@pytest.mark.parametrize(
    ("content", "quote", "status"),
    [
        ("aaaa", "aaa", "ambiguous"),
        ("one two and one\r\ntwo", "one two", "ambiguous"),
        ("café", "cafe\u0301", "missing"),
        ("prefix", "Prefix", "missing"),
        ("exact. text", "exact text", "missing"),
        ("one two", "onetwo", "missing"),
        ("hy-\nphen", "hyphen", "missing"),
        ("", "needle", "missing"),
        ("a\t b", " \r\n", "missing"),
        ("a", "", "missing"),
    ],
)
def test_no_guessed_matches(content: str, quote: str, status: str) -> None:
    """Neither textual approximations nor the first of two matches count."""
    _assert_unresolved(locator.locate_citation(content, quote=quote), status, quote)


def test_bounded_context_and_edge_offsets() -> None:
    """Returned excerpts stay inside the source, including at either edge."""
    original = "start" + "a" * 500 + "needle" + "z" * 500 + "end"
    index = locator.CitationLocator(original)
    for quote in ("start", "needle", "end"):
        result = index.locate(quote=quote)
        _assert_range(result, original, quote)
        assert len(result["before"]) <= 200 and len(result["after"]) <= 200
        assert result["before"] + quote + result["after"] in original
    assert index.locate(quote="start")["start"] == 0
    assert index.locate(quote="end")["end"] == len(original)


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_pdf_partial_lines_use_rotated_cropped_viewport(rotation: int) -> None:
    """PDF.js uses the displayed crop, unlike unrotated extracted glyph boxes."""
    pdf = _pdf("before start\nend after", rotation=rotation)
    result = locator.locate_citation(pdf, quote="start end")
    with pymupdf.open(stream=pdf, filetype="pdf") as document:
        page = document[0]
        _assert_range(result, page.get_text(), "start\nend")
        assert result["page"] == 1
        assert len(result["rects"]) == 2
        for rect, term in zip(result["rects"], ["start", "end"], strict=True):
            expected = page.search_for(term)[0] * page.rotation_matrix
            assert rect["page"] == 1
            assert rect["x"] == pytest.approx(expected.x0 / page.rect.width, abs=1e-6)
            assert rect["y"] == pytest.approx(expected.y0 / page.rect.height, abs=1e-6)
            assert rect["width"] == pytest.approx(expected.width / page.rect.width, abs=1e-6)
            assert rect["height"] == pytest.approx(expected.height / page.rect.height, abs=1e-6)


@pytest.mark.parametrize("rotation", [90, 180, 270])
def test_scaled_pdf_user_unit_does_not_move_highlights(rotation: int) -> None:
    """A different physical page size must leave the relative location intact."""
    original = _pdf("before term after", rotation=rotation)
    with pymupdf.open(stream=original, filetype="pdf") as document:
        document.xref_set_key(document[0].xref, "UserUnit", "2")
        scaled = document.tobytes()
    original_box = locator.locate_citation(original, quote="term")["rects"][0]
    scaled_box = locator.locate_citation(scaled, quote="term")["rects"][0]
    assert scaled_box == pytest.approx(original_box, abs=1e-6)


def test_cross_page_utf16_with_page_hint_and_blank_page() -> None:
    """Offsets include earlier pages, and hints constrain only the first glyph."""
    pdf = _pdf("X prior", "", "before X start", "end here", emoji=True)
    with pymupdf.open(stream=pdf, filetype="pdf") as document:
        original = "".join(page.get_text() for page in document)
    index = locator.CitationLocator(pdf)
    quote = "😀 start end"
    result = index.locate(quote=quote, page=3)
    _assert_range(result, original, "😀 start\nend")
    assert result["page"] == 3
    assert [r["page"] for r in result["rects"]] == [3, 4]
    for wrong_page in (0, 1, 2, 4, 5):
        _assert_unresolved(index.locate(quote=quote, page=wrong_page), "missing", quote)


def test_pdf_repeated_passages_and_context_box_identity() -> None:
    """The second identical phrase must refer to its own box only."""
    pdf = _pdf("first term then term.", "next term.")
    with patch.object(pymupdf, "open", wraps=pymupdf.open) as opened:
        index = locator.CitationLocator(pdf)
        _assert_unresolved(index.locate(quote="term"), "ambiguous", "term")
        _assert_unresolved(index.locate(quote="term", page=1), "ambiguous", "term")
        result = index.locate(quote="term", before="then", after=".")
        assert index.locate(quote="term", page=2)["page"] == 2
        assert opened.call_count == 1
    with pymupdf.open(stream=pdf, filetype="pdf") as document:
        page = document[0]
        assert result["start"] == page.get_text().rindex("term")
        assert len(result["rects"]) == 1
        assert result["rects"][0]["x"] == pytest.approx(
            page.search_for("term")[1].x0 / page.rect.width
        )


@pytest.mark.parametrize("data", [b"", b"plain text", b"%PDF-1.7\ncorrupt", _pdf("")])
def test_invalid_bytes_and_empty_pages(data: bytes) -> None:
    """Unknown bytes cannot be treated as raw manuscript text."""
    _assert_unresolved(locator.locate_citation(data, quote="text"), "missing", "text")


def test_encrypted_pdf_is_unavailable() -> None:
    """The locator must never attempt to guess a document password."""
    with pymupdf.open(stream=_pdf("private"), filetype="pdf") as document:
        data = document.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="local-test")
    _assert_unresolved(locator.locate_citation(data, quote="private"), "missing", "private")


def test_text_does_not_require_pdf_library(monkeypatch: pytest.MonkeyPatch) -> None:
    """Missing PDF support must leave ordinary reports usable."""
    data = _pdf("term")
    monkeypatch.setitem(sys.modules, "pymupdf", None)
    _assert_unresolved(locator.locate_citation(data, quote="term"), "missing", "term")
    _assert_range(locator.locate_citation("term", quote="term"), "term", "term")


def test_rectangles_are_bounded_and_never_truncated(monkeypatch: pytest.MonkeyPatch) -> None:
    """An oversized highlight cannot silently drop the end of the quotation."""
    monkeypatch.setattr(locator, "_MAX_RECTS", 1)
    index = locator.CitationLocator(_pdf("part one\npart two"))
    quote = "part one part two"
    _assert_unresolved(index.locate(quote=quote), "missing", quote)
    assert len(index.locate(quote="part two")["rects"]) == 1


def test_limits_never_return_a_false_unique_prefix(monkeypatch: pytest.MonkeyPatch) -> None:
    """A partially indexed document cannot establish uniqueness."""
    pdf = _pdf("match", "another match")
    for key, budget in [
        ("_MAX_PDF_BYTES", 5),
        ("_MAX_PAGES", 1),
        ("_MAX_CHARS", 10),
        ("_MAX_PAGE_CHARS", 10),
    ]:
        with monkeypatch.context() as scoped:
            scoped.setattr(locator, key, budget)
            _assert_unresolved(locator.locate_citation(pdf, quote="match"), "missing", "match")
