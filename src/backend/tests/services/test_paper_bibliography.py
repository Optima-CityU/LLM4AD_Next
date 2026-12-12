"""Exercise the saved-reference projection through the offline Markdown compiler."""

from __future__ import annotations

import copy
import json
import re
import subprocess

import pymupdf
import pytest

from app.services import paper_document, paper_rendering
from tests.services.test_paper_document_pipeline import _resources

_ENTRIES = "\n\n".join(
    f"[{i}] AUTHOR {i}, B. A sufficiently long title about method {i} "
    "and validation of multilingual research documents with wrapped lines. "
    f"Journal of Test Papers, 2020. DOI:10.1000/example.{i:02}."
    for i in range(1, 17)
)
_NOTES = """# 参考文献

> 本文件记录研究边界、文献证据表与参考文献。

## 一、研究边界与事实来源

### 1.1 已确认的信息

Internal research notes only.

## 二、文献证据表

| 编号 | 证据 |
|---|---|
| [1] | Evidence table only |

## 三、候选研究路线

Do not publish this working note.

## 四、待作者确认的问题

Unconfirmed author questions.

## 五、参考文献

"""


def _ast(text):
    """Parse the same input grammar as the isolated compiler."""
    return json.loads(
        subprocess.run(
            ["pandoc", "--sandbox", f"--from={paper_document.MARKDOWN_READER}", "--to=json"],
            input=text.encode(),
            capture_output=True,
            check=True,
            timeout=15,
        ).stdout
    )


def _proposal(template="nsfc", language="zh"):
    """Use separate source files, including literal citations outside references."""
    entries = dict(_resources("# 引言\n\n普通正文 [1]，第二处引用 [16]。\n", template))
    config = json.loads(entries["proposal-layout.json"])
    config["parameters"]["layout_language"] = language
    entries["proposal-layout.json"] = json.dumps(config).encode()
    entries["references.md"] = (_NOTES + _ENTRIES + "\n").encode()
    entries["methods.md"] = "# 研究方法\n\nFirst paragraph.\n\nSecond paragraph.\n".encode()
    return list(entries.items())


def test_reference_projection_keeps_authored_tree_and_chapter_boundaries():
    """Preserve evidence in the source and attest each displayed reference."""
    doc = _ast("# Intro\n\nSee [1].\n\n" + _NOTES + _ENTRIES + "\n\n# Results\n\nKeep all results.")
    original = copy.deepcopy(doc)
    prepared, checks = paper_document.prepare_document(doc)
    assert doc == original
    assert checks["bibliography_review"] == "bibliography_working_notes"
    assert checks["bibliography_notes_blocks"] > 0
    assert len(checks["bibliography_entries"]) == 16
    assert checks["root_headings"] == ["Intro", "参考文献", "Results"]
    assert len(prepared["blocks"]) == 21
    assert checks["table_count"] == 0
    assert "Keep all results." in paper_document._plain(prepared["blocks"])
    assert "Unconfirmed author questions." not in paper_document._plain(prepared["blocks"])


@pytest.mark.parametrize(
    "changed",
    [
        _NOTES.replace("## 三、候选研究路线", "## 三、模型性能分析") + _ENTRIES,
        _NOTES + _ENTRIES + "\n\n## 附注\n\nKeep this.",
        _NOTES + _ENTRIES + "\n\n## References\n\n[1] Second list.",
        _NOTES + _ENTRIES.replace("[2]", "[3]"),
        _NOTES + _ENTRIES.replace("[4]", "[14]"),
        _NOTES + _ENTRIES + "\n\nUnexpected authored conclusion.",
        _NOTES.replace("## 一、研究边界与事实来源", "Important essay.\n\n## 一、研究边界与事实来源") + _ENTRIES,
    ],
)
def test_ambiguous_reference_sections_are_retained_and_flagged(changed):
    """Do not silently discard unrelated prose or trust ambiguous numbering."""
    doc = _ast(changed)
    prepared, checks = paper_document.prepare_document(doc)
    assert checks["bibliography_review"] == "bibliography_scope_uncertain"
    assert len(prepared["blocks"]) == len(doc["blocks"])
    assert checks["table_count"] == 1
    assert "Internal research notes only." in paper_document._plain(prepared["blocks"])


def test_plain_and_unrelated_numbered_text_stays_in_place():
    """Only attribute standalone bibliography entries under an exact heading."""
    text = (
        "# 正文\n\n[3] Not a bibliography entry.\n\n## References\n\n" + _ENTRIES + "\n\n## Discussion\n\n[8] Example."
    )
    doc = _ast(text)
    prepared, checks = paper_document.prepare_document(doc)
    assert prepared == doc
    assert not checks.get("bibliography_review")
    assert len(checks["bibliography_entries"]) == 16


def test_authored_reference_introduction_stays_outside_the_entries():
    """Keep the author's unnumbered preface without a scope warning."""
    doc = _ast("# References\n\nAn introduction to the list.\n\n[1] A paper.\n\n[2] A book.")
    prepared, checks = paper_document.prepare_document(doc)
    assert prepared == doc
    assert "bibliography_review" not in checks
    assert checks["bibliography_indices"] == [2, 3]
    assert checks["bibliography_entries"] == ["[1] A paper.", "[2] A book."]


def test_newline_separated_references_preserve_inline_links_and_wrapped_lines():
    """Split numbered lines without flattening a URL or a continuation line."""
    doc = _ast("# References\n\n[1] *Alpha* [DOI](https://example.test/one)\ncontinued.\n[2] Beta.\n")
    prepared, checks = paper_document.prepare_document(doc)
    assert checks["bibliography_entries"] == ["[1] Alpha DOI continued.", "[2] Beta."]
    assert len(prepared["blocks"]) == 3
    assert [n["c"][2][0] for n in paper_document._nodes(prepared) if n["t"] == "Link"] == ["https://example.test/one"]
    assert len(doc["blocks"]) == 2


@pytest.mark.parametrize("body", ["[2] First entry.", "[1] First. [2] Second.", "[1] First.\n[3] Third."])
def test_suspect_numbering_keeps_notes_and_all_original_text(body):
    """Avoid removing any worksheet section when labels cannot be verified."""
    doc = _ast(_NOTES + body)
    prepared, checks = paper_document.prepare_document(doc)
    assert checks["bibliography_review"] == "bibliography_scope_uncertain"
    assert checks["bibliography_notes_blocks"] == 0
    assert paper_document._plain(prepared["blocks"]) == paper_document._plain(doc["blocks"])


def test_short_evidence_rows_keep_identifiers_and_conclusions_on_the_same_page():
    """Allow a long table to paginate between complete short rows."""
    rows = "\n".join(
        f"| row-{i:02} | 实验证据和数据格式说明 | 每一行的第一列需要紧随 | 文献作者备注测试文字 | "
        + "测试行跨页验证数据" * (4 + (i % 3) * 2)
        + f"end-{i:02} |"
        for i in range(24)
    )
    text = "# A\n\n| Number | 摘要 | 数据 | 检查条件 | 最后结论 |\n|---|---|---|---|---|\n" + rows
    result = paper_rendering.render_proposal(_resources(text))
    assert result.pdf and result.status == "ready", result.diagnostics
    with pymupdf.open(stream=result.pdf, filetype="pdf") as doc:
        pages = [p.get_text().replace("\u200b", "") for p in doc]
    assert len(pages) > 1
    for i in range(24):
        assert sum(f"row-{i:02}" in p and f"end-{i:02}" in p for p in pages) == 1


@pytest.mark.parametrize(("template", "language"), [("nsfc", "zh"), ("research-document", "en"), ("nsfc", None)])
def test_actual_reference_output_is_separate_hanging_and_acknowledged(template, language):
    """Check the actual PDF for alignment, exact entries, and preserved following text."""
    entries = _proposal(template, language)
    before = copy.deepcopy(entries)
    result = paper_rendering.render_proposal(entries, entry_paths=["proposal.md", "references.md", "methods.md"])
    assert entries == before
    assert result.pdf is not None, result.diagnostics
    assert result.status == "ready", (result.diagnostics, result.validation)
    assert result.validation.status == "needs_review"
    assert any(c.code == "bibliography_working_notes" and c.severity == "warning" for c in result.validation.checks)
    with pymupdf.open(stream=result.pdf, filetype="pdf") as pdf:
        lines = [
            (line["bbox"][0], "".join(s["text"] for s in line["spans"]).strip())
            for page in pdf
            for block in page.get_text("dict")["blocks"]
            for line in block.get("lines", [])
        ]
    text = "".join(t for _, t in lines)
    assert "Evidence table only" not in text and "Internal research notes" not in text
    assert text.count("参考文献") == 1
    assert "普通正文" in text and "Second paragraph." in text
    starts = [(idx, x, m[1]) for idx, (x, t) in enumerate(lines) if (m := re.match(r"^\[(\d+)\]\s*AUTHOR", t))]
    assert [int(n) for _, _, n in starts] == list(range(1, 17))
    assert max(x for _, x, _ in starts) - min(x for _, x, _ in starts) < 1
    assert all(lines[idx + 1][0] > x + 9 for idx, x, _ in starts)
    if language == "zh":
        offsets = [x for x, t in lines if t in {"First paragraph.", "Second paragraph."}]
        assert offsets[1] > offsets[0] + 16


def test_repeated_template_adapter_does_not_create_a_second_cover():
    """Reject wrapper reapplication while allowing unrelated style-only adapters."""
    code = '#import "/styles/templates/nsfc/markdown.typ": render-document\n#show: render-document.with(title: "Duplicate cover")'
    result = paper_rendering.render_proposal(_resources("# Title\n\nChapter text."), layout_adapter=code)
    assert result.status == "failed"
    assert any("wrapper" in item.message.lower() for item in result.diagnostics)
