"""Check actual printed metrics and revision ownership using disposable local data."""

import copy
import json

import pymupdf
import pytest

from app.schemas import paper as schemas
from app.schemas.paper_finalization import ChapterReviewUpdate
from app.schemas.paper_templates import TemplateParameters
from app.services import (
    paper_document,
    paper_finalization,
    paper_proposal,
    paper_rendering,
    paper_revision_history,
    paper_service,
    paper_templates,
)
from tests.services.test_paper_templates import apply
from tests.services.test_paper_templates import template_store as template_store

_TITLE = "面向复杂工作环境的长期科学研究计划与团队协同方法设计（示例）"
_PROSE = "本段用于检验真实的正文行距和中英文混排，并观察较长文本换行时每一行和下一行之间的距离。"
_SAMPLE = f"""# 研究设计

## 一、问题与方法

{_PROSE * 3} LatinText 2026.

{_PROSE}

- 列表内容甲
- 列表内容乙

| 时段 | 拟开展工作 |
|---|---|
| 春季 | 数据核验 |
| 夏季 | 结果整理 |

# 参考文献

[1] WANG X. A long reference for experimental design and implementation in a wide range of simulation environments. Journal of Test Cases, 2025.

[2] ZHANG Y. Another reference. Journal of Test Cases, 2026.
"""


def _sample(language):
    entries = dict(paper_templates.default_template_entries(_TITLE))
    config = json.loads(entries["proposal-layout.json"])
    config["parameters"]["layout_language"] = language
    entries["proposal-layout.json"] = json.dumps(config).encode()
    entries["proposal.md"] = _SAMPLE.encode()
    return entries


def _read_pdf(entries, **kwargs):
    before = copy.deepcopy(entries)
    result = paper_rendering.render_proposal(list(entries.items()), **kwargs)
    assert result.status == "ready", (result.diagnostics, result.validation)
    assert not result.diagnostics
    assert entries == before
    with pymupdf.open(stream=result.pdf, filetype="pdf") as pdf:
        lines = [
            line["spans"]
            for page in pdf
            for block in page.get_text("dict")["blocks"]
            for line in block.get("lines", [])
        ]
    return result, lines


def _span(lines, term):
    return next(s for row in lines for s in row if term in s["text"])


@pytest.mark.parametrize("language", [None, "zh"])
def test_printed_reading_metrics(language):
    """Measure baseline distances and glyphs in a real mixed script PDF."""
    rendered, lines = _read_pdf(_sample(language))
    first = _span(lines, "本段用于")
    assert first["size"] == pytest.approx(12)
    assert "NotoSerifCJKsc" in first["font"]
    assert "Termes" in _span(lines, "LatinText")["font"]
    index = next(i for i, row in enumerate(lines) if first in row)
    second = lines[index + 1][0]
    assert second["origin"][1] - first["origin"][1] == pytest.approx(20, abs=0.15)
    assert first["origin"][0] - second["origin"][0] == pytest.approx(24, abs=0.15)
    assert _span(lines, "研究设计")["size"] == pytest.approx(16)
    assert _span(lines, "一、问题")["size"] == pytest.approx(14)
    assert _span(lines, "春季")["size"] == pytest.approx(10)
    assert _span(lines, "WANG")["size"] == pytest.approx(11)
    assert _span(lines, "WANG")["origin"][0] == pytest.approx(second["origin"][0], abs=0.15)
    next_ref = next(i for i, row in enumerate(lines) if any("ZHANG" in s["text"] for s in row))
    start_y = lines[next_ref][0]["origin"][1]
    last_y = lines[next_ref - 1][0]["origin"][1]
    prior_y = lines[next_ref - 2][0]["origin"][1]
    assert start_y - last_y > last_y - prior_y + 2
    assert rendered.validation.counts["bibliography_entries_checked"] == 2
    titles = ["".join(span["text"] for span in row) for row in lines if row[0]["size"] == 18]
    assert len(titles) == 2 and min(map(len, titles)) >= 10
    assert "".join(titles).replace(" ", "") == _TITLE


def test_reading_adjustment_is_scoped_to_the_request():
    """Allow explicit native leading adjustments without changing the source."""
    entries = _sample("zh")
    result, lines = _read_pdf(entries, layout_adapter="#set par(leading: 13.25pt, spacing: 16.5pt)")
    first = _span(lines, "本段用于")
    index = next(i for i, row in enumerate(lines) if first in row)
    assert lines[index + 1][0]["origin"][1] - first["origin"][1] == pytest.approx(22, abs=0.15)
    english, en = _read_pdf(_sample("en"))
    assert "Libertinus" in _span(en, "LatinText")["font"]
    assert _span(en, "本段用于")["size"] == pytest.approx(11)
    assert result.layout_plan_hash != english.layout_plan_hash
    explicit = dict(
        paper_document.normalize_layout_plan(None), body_font_size=13, table_font_size=9
    )
    custom, custom_lines = _read_pdf(entries, layout_plan=explicit)
    assert custom.layout_plan["body_font_size"] == 13
    assert _span(custom_lines, "春季")["size"] == pytest.approx(9)


@pytest.mark.parametrize("unsupported", [None, True, float("nan"), float("inf"), 80, "10pt"])
def test_template_type_scale_is_bounded(unsupported):
    """Validate template values before interpolating any compiler declarations."""
    entries = _sample("zh")
    plan = paper_document.normalize_layout_plan(None)
    plan.update(
        paper_templates.typography_defaults(paper_templates.resolve_template(entries), entries)
    )
    plan["type_scale"]["heading_1_pt"] = unsupported
    with pytest.raises(ValueError, match="heading_1_pt"):
        paper_document.normalize_layout_plan(plan)


@pytest.mark.parametrize("action", ["chapter", "template", "language", "spacing"])
def test_revise_approved_proposal_and_retrieve_original(template_store, action):
    """Keep the original approved file through a revision and a new approval."""
    db, user, workspace, parent, _storage = template_store
    workspace.proposal_entry_path = paper_proposal.DEFAULT_PROPOSAL_ENTRY
    db.add(workspace)
    entries = dict(paper_proposal.default_sectioned_proposal("Demo", None))
    for _number, title, path in paper_proposal.PROPOSAL_CHAPTERS:
        entries[path] = f"# {title}\n\n用于离线排版核对的示例段落。\n".encode()
    entries.update(paper_templates.default_template_entries("Demo"))
    source = paper_service._create_source_version(
        db, workspace, list(entries.items()), parent=parent, change_summary="Initial proposal"
    )

    def context():
        return paper_finalization.get_context(db, user, workspace.id)

    def review_remaining():
        current = context()
        for chapter in current.chapters:
            if not chapter.reviewed:
                paper_finalization.review_chapter(
                    db,
                    user,
                    workspace.id,
                    ChapterReviewUpdate(
                        expected_source_version_id=current.source_version_id,
                        expected_source_hash=current.source_hash,
                        path=chapter.path,
                        content_hash=chapter.content_hash,
                        reviewed=True,
                    ),
                )

    def render_and_approve(adapter):
        current = context()
        proof = paper_rendering.render_source_version(
            db,
            user,
            current.source_version_id,
            entry_paths=current.entry_paths,
            register_export=False,
            layout_adapter=adapter,
        )
        assert proof.status == "ready", proof.diagnostics
        assert not context().confirmed
        confirmed = paper_finalization.confirm_build(
            db,
            user,
            workspace.id,
            current.source_version_id,
            current.source_hash,
            proof.build_id,
            acknowledge_warnings=True,
        )
        assert confirmed.confirmed and confirmed.result.confirmed
        return proof.build_id

    assert len(context().chapters) == 9
    review_remaining()
    adapter = "#set par(justify: true)"
    original = render_and_approve(adapter)
    pdf = b"".join(paper_rendering.rendered_source_file(db, user, source.id, f"{original}.pdf")[0])
    assert pdf.startswith(b"%PDF")
    assert context().confirmed
    if action == "chapter":
        path = context().chapters[1].path
        paper_service.update_source_file(
            db,
            user,
            source.id,
            schemas.PaperSourceFileUpdateRequest(
                path=path, content=entries[path].decode() + "\n补充研究背景。\n"
            ),
        )
    elif action == "template":
        apply(template_store, "simple-paper")
    elif action == "language":
        apply(
            template_store,
            "research-document",
            parameters=TemplateParameters(title="Demo", layout_language="en"),
        )
    else:
        adapter = "#set par(leading: 13.25pt, spacing: 16.5pt)"
    changed = context()
    assert (changed.source_version_id == source.id) is (action == "spacing")
    assert changed.confirmed is (action == "spacing")
    assert sum(chapter.reviewed for chapter in changed.chapters) == (
        8 if action == "chapter" else 9
    )
    review_remaining()
    assert render_and_approve(adapter) != original
    history = paper_revision_history.get_history(db, user, workspace.id)
    before = next(item for item in history.revisions if item.source_version_id == source.id)
    file_path = f"exports/{original}/proposal.pdf"
    assert (
        paper_revision_history.download_file(db, user, workspace.id, before.id, file_path)[0] == pdf
    )
