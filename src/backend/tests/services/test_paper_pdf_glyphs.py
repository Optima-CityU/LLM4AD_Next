"""Check that missing font glyphs block publication without exposing source text."""

import json

import pymupdf
import typst

from app.services.paper_pdf_checks import validate_pdf


def test_real_typst_missing_glyph_blocks_an_otherwise_readable_pdf():
    """Detect a short unsupported label outside the prose sampling window."""
    pdf = typst.compile("First page\n#pagebreak()\nSecret label: 耦".encode(), font_paths=[], ignore_system_fonts=True)
    report = validate_pdf(pdf)
    assert report["status"] == "failed"
    assert report["checked_pages"] == report["page_count"] == 2
    finding = next(item for item in report["checks"] if item["code"] == "missing_glyph")
    assert finding["severity"] == "error"
    assert finding["page"] == 2 and len(finding["bbox"]) == 4
    assert "font" in finding["message"].lower()
    serialized = json.dumps(report, ensure_ascii=False)
    assert "Secret label" not in serialized and "耦" not in serialized


def test_trace_ignores_hidden_text_spacing_and_ligature_continuations(monkeypatch):
    """Treat only visible missing glyphs as defects, independent of text mapping."""
    with pymupdf.open() as document:
        document.new_page().insert_text((30, 70), "Office")
        pdf = document.tobytes()

    def char(character, glyph):
        return (ord(character), glyph, (30, 70), (30, 60, 40, 70))

    visible = [char("f", 1), char("i", -1), char(" ", 0), char("\u200d", 0), char("\ufe0f", 0), char("\t", 0)]
    spans = [
        {"type": 0, "opacity": 1.0, "chars": visible},
        {"type": 3, "opacity": 1.0, "chars": [char("A", 0)]},
        {"type": 0, "opacity": 0.0, "chars": [char("B", 0)]},
    ]
    monkeypatch.setattr(pymupdf.Page, "get_texttrace", lambda self: spans)
    assert validate_pdf(pdf)["status"] == "passed"
    visible.append(char("迭", 0))
    report = validate_pdf(pdf)
    assert report["counts"]["missing_glyph"] == 1
    assert "迭" not in json.dumps(report, ensure_ascii=False)
