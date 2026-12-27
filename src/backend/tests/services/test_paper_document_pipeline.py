"""Deterministic document assembly and complete offline PDF quality regressions."""

from __future__ import annotations

import copy
import json
import runpy
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.services import paper_document, paper_pdf_checks, paper_templates
from app.services import paper_rendering as rendering
from tests.services.test_paper_rendering import render_store as render_store


def _resources(markdown: str, template_id: str = "nsfc") -> list[tuple[str, bytes]]:
    """Build a synthetic selected template without private manuscript fixtures."""
    item = paper_templates.template_item(template_id, require_verified=False)
    config = {
        "schemaVersion": 1,
        "templateId": template_id,
        "templateVersion": item.version,
        "parameters": {"title": "Deterministic document regression"},
    }
    return [
        ("proposal.md", markdown.encode()),
        ("proposal-layout.json", json.dumps(config).encode()),
        *paper_templates.template_resources(template_id).items(),
    ]


def _dense_table(rows: int = 32) -> str:
    """Reproduce a real-shaped long table with synthetic multilingual content."""
    lines = [
        "# Deterministic chapter",
        "",
        "## 二、文献证据表",
        "",
        "| ID | Evidence | Contribution | Scope | Limitations |",
        "|---|---|---|---|---|",
    ]
    for index in range(rows):
        lines.append(
            f"| [{index + 1}] | Evidence arXiv:2506.{index:05d} | "
            "研究方法与可验证结果，保留原始证据及其适用条件。 | "
            "Synthetic scope with an explicit research boundary. | "
            "尚待独立验证，不能将研究设想写成已经取得的结果。 |"
        )
    return "\n".join(lines) + "\n"


def _pdf_words(pdf: bytes, tmp_path: Path) -> list[list[tuple[float, float, float, float, str]]]:
    """Read real PDF word bounds through an independent installed extractor."""
    source = tmp_path / "render.pdf"
    source.write_bytes(pdf)
    process = subprocess.run(["pdftotext", "-bbox", str(source), "-"], capture_output=True, check=True, timeout=20)
    document = ET.fromstring(process.stdout)
    namespace = "{http://www.w3.org/1999/xhtml}"
    return [
        [
            (
                float(word.attrib["xMin"]),
                float(word.attrib["yMin"]),
                float(word.attrib["xMax"]),
                float(word.attrib["yMax"]),
                "".join(word.itertext()),
            )
            for word in page.iter(namespace + "word")
        ]
        for page in document.iter(namespace + "page")
    ]


def _large_collisions(pages: list) -> list[tuple[int, str, str]]:
    """Find actual large word intersections without masking coordinate shifts."""
    found = []
    for page, words in enumerate(pages, 1):
        for index, first in enumerate(words):
            for second in words[index + 1 :]:
                if len(first[4]) < 2 or len(second[4]) < 2:
                    continue
                width = min(first[2], second[2]) - max(first[0], second[0])
                height = min(first[3], second[3]) - max(first[1], second[1])
                if width >= 10 and height >= 6:
                    found.append((page, first[4], second[4]))
    return found


def test_real_long_table_has_no_piled_or_crossing_words(tmp_path):
    """Paginate the actual Pandoc figure shape and contain long identifiers."""
    result = rendering.render_proposal(_resources(_dense_table()))
    assert result.pdf is not None, result.diagnostics
    collisions = _large_collisions(_pdf_words(result.pdf, tmp_path))
    assert not collisions, collisions[:12]
    assert result.status == "ready", (result.validation, result.diagnostics)
    assert result.validation.status == "passed", result.validation
    assert result.validation.checked_pages == result.validation.page_count > 1
    assert result.validation.counts["table_identifiers_expected"] == 32


@pytest.mark.parametrize("template_id", ["acl", "simple-paper"])
def test_real_authored_heading_numbers_are_not_numbered_twice(tmp_path, template_id):
    """Preserve manual labels while avoiding a second template counter owner."""
    markdown = "# Authored chapter\n\n## 一、研究边界\n\n### 1.1 作者事实\n\nPreserved prose.\n"
    result = rendering.render_proposal(_resources(markdown, template_id))
    assert result.pdf is not None, result.diagnostics
    pages = _pdf_words(result.pdf, tmp_path)
    text = " ".join(word[4] for page in pages for word in page)
    assert "1.1 一、" not in text, text
    assert "1.1.1 1.1" not in text, text
    assert result.validation.status == "passed", result.validation


def _ast(markdown: str) -> dict:
    """Parse actual Pandoc nodes instead of inventing an AST version."""
    process = subprocess.run(
        ["pandoc", "--sandbox", f"--from={paper_document.MARKDOWN_READER}", "--to=json"],
        input=markdown.encode(),
        capture_output=True,
        check=True,
        timeout=15,
    )
    return json.loads(process.stdout)


def _plan(**changes) -> dict:
    """Create a complete strict plan using the public deterministic default."""
    return {**paper_document.normalize_layout_plan(None), **changes}


def test_quoted_headings_preserve_pandoc_delimiters_in_pdf():
    """Check numbered and nested quotes through the real Markdown and PDF pipeline."""
    markdown = (
        "# Results\n\n"
        '## 6.3.3 "测量方法"说明\n\n'
        '### 样本："检查结果"说明\n\n'
        """### Results: "Outer 'inner' term" summary\n\n"""
        "The sample includes two independent measures.\n"
    )
    _, expected = paper_document.prepare_document(_ast(markdown))
    assert [item["text"] for item in expected["headings"]] == [
        "Results",
        "6.3.3 “测量方法”说明",
        "样本：“检查结果”说明",
        "Results: “Outer ‘inner’ term” summary",
    ]
    result = rendering.render_proposal(_resources(markdown, "research-document"))
    assert result.status == "ready", (result.diagnostics, result.validation)
    assert result.validation.status == "passed", result.validation
    assert result.validation.counts["headings_expected"] == 4


def test_cjk_research_vocabulary_survives_in_heading_and_prose():
    """Check regular and bold CJK text with an independent PDF reader."""
    markdown = '# 研究计划\n\n## 1.1 "耦合"与迭代门槛\n\n采用迭代方法评估耦合强度与进入门槛。\n'
    result = rendering.render_proposal(_resources(markdown, "research-document"))
    assert result.status == "ready", (result.diagnostics, result.validation)
    assert result.validation.status == "passed"
    assert not result.validation.counts.get("missing_glyph")
    text = subprocess.run(
        ["pdftotext", "-", "-"], input=result.pdf, capture_output=True, timeout=20, check=True
    ).stdout.decode()
    compact = "".join(text.split())
    assert "“耦合”与迭代门槛" in compact
    assert "采用迭代方法评估耦合强度与进入门槛。" in compact


def test_quoted_heading_requires_the_authored_delimiters():
    """Reject an unquoted substitute even when every heading word is present."""
    _, expected = paper_document.prepare_document(_ast('## Check "quoted" text\n'))
    pdf = _text_pdf([[((48, 64), "Check quoted text")]])
    report = paper_pdf_checks.validate_pdf(pdf, {"headings": expected["headings"]})
    assert report["status"] == "failed"
    assert report["counts"]["missing_heading"] == 1


def test_model_context_exposes_structure_without_paragraphs():
    """Describe actual table shapes and native labels without leaking full prose."""
    secret = "PARAGRAPH_BODY_MUST_NOT_BE_SENT_IN_STRUCTURE"
    entries = [
        ("b.md", b"# Second\n\n$y^2$\n"),
        ("a.md", (_dense_table(2) + f"\n{secret}\n\n$x^2$ [@one; @two]\n").encode()),
    ]
    context = paper_document.document_layout_context(entries, ["a.md", "b.md"])
    assert [heading["text"] for heading in context["headings"]] == ["Deterministic chapter", "二、文献证据表", "Second"]
    assert secret not in json.dumps(context)
    assert context["formula_count"] == 2
    assert context["citation_count"] == 2
    assert context["authored_numbering"] is True
    assert context["tables"][0]["rows"] == 3
    assert context["tables"][0]["columns"] == 5
    assert context["tables"][0]["long_token_count"] == 2


def test_ast_transform_preserves_author_tree_math_citations_and_order():
    """Apply only table presentation transforms to an independent AST copy."""
    original = _ast(_dense_table(2) + "\nOriginal $x^2$ [@checked].\n\n```python\nx = 2\n```\n")
    before = copy.deepcopy(original)
    prepared, expectations = paper_document.prepare_document(original)
    assert original == before
    original_nodes = list(paper_document._nodes(original))
    output_nodes = list(paper_document._nodes(prepared))
    assert [node for node in output_nodes if node["t"] in {"Math", "Cite", "CodeBlock", "Header"}] == [
        node for node in original_nodes if node["t"] in {"Math", "Cite", "CodeBlock", "Header"}
    ]
    assert paper_document._plain(prepared["blocks"]).replace("\u200b", "") == paper_document._plain(original["blocks"])
    assert expectations["table_identifiers"] == ["arXiv:2506.00000", "arXiv:2506.00001"]
    assert expectations["formula_count"] == expectations["citation_count"] == 1


def test_authored_column_widths_remain_exact_when_requested():
    """A plan can preserve intentional widths without disabling token wrapping."""
    original = _ast(_dense_table(1))
    table = next(node for node in paper_document._nodes(original) if node["t"] == "Table")
    table["c"][2][0][1] = {"t": "ColWidth", "c": 0.08}
    prepared, _ = paper_document.prepare_document(original, _plan(table_width_strategy="authored"))
    actual = next(node for node in paper_document._nodes(prepared) if node["t"] == "Table")
    assert actual["c"][2] == table["c"][2]
    assert "\u200b" in paper_document._plain(actual)


def test_automatic_numbering_conflict_is_actionable_before_compilation():
    """Refuse competing numbering owners without removing authored labels."""
    result = rendering.render_proposal(
        _resources("# Chapter\n\n## 1.1 Authored label\n"), layout_plan=_plan(heading_numbering="automatic")
    )
    assert result.status == "failed"
    assert result.pdf is None
    assert any("authored heading numbers" in item.message for item in result.diagnostics)


@pytest.mark.parametrize(
    "changes",
    [
        {"body_font_size": True},
        {"body_font_size": float("nan")},
        {"body_font_size": 20},
        {"table_font_size": 6},
        {"leading_em": float("inf")},
        {"leading_em": 0.1},
        {"wrap_identifiers": False},
        {"break_tables": "true"},
        {"preserve_template_geometry": 1},
        {"heading_numbering": []},
        {"schema_version": True},
        {"rationale": ""},
        {"typst": "#read(...)"},
    ],
)
def test_plan_rejects_executable_or_out_of_bounds_values(changes):
    """Accept declarative bounded plan fields only, including on cached reads."""
    with pytest.raises(ValueError):
        paper_document.normalize_layout_plan(_plan(**changes))


def _text_pdf(pages: list[list[tuple[tuple, str]]]) -> bytes:
    """Create local deterministic PDF fixtures with known text coordinates."""
    import pymupdf

    with pymupdf.open() as document:
        for lines in pages:
            page = document.new_page(width=400, height=500)
            for point, text in lines:
                page.insert_text(point, text, fontsize=11)
        return document.tobytes()


def test_quality_checks_late_pages_and_rejects_actual_overlapping_words():
    """Do not stop at the first clean page or call a compiled collision ready."""
    pdf = _text_pdf(
        [[((30, 30), "Clean first page")], [((30, 60), "RepeatedCollision"), ((30, 60), "DifferentCollision")]]
    )
    validation = paper_pdf_checks.validate_pdf(pdf)
    assert validation["status"] == "failed"
    assert validation["checked_pages"] == validation["page_count"] == 2
    assert any(item["code"] == "text_overlap" and item["page"] == 2 for item in validation["checks"])


def test_quality_rejects_text_outside_page_even_when_extraction_would_clip():
    """Inspect unclipped word bounds rather than accepting a clean cropped view."""
    pdf = _text_pdf([[((375, 60), "IdentifierOutsideThePage")]])
    validation = paper_pdf_checks.validate_pdf(pdf)
    assert validation["status"] == "failed"
    assert validation["counts"]["outside_page"] > 0


def test_missing_quality_dependency_never_reports_success():
    """Missing production validation is a blocking operational error."""
    with patch.object(paper_pdf_checks.importlib, "import_module", side_effect=ImportError("missing")):
        result = paper_pdf_checks.validate_pdf(b"%PDF-1.7")
    assert result["status"] == "failed"
    assert result["counts"]["validator_unavailable"] == 1
    assert result["checked_pages"] == 0


def test_quality_detects_missing_original_ids_and_chapter_order():
    """Geometry success cannot hide removed content or reordered chapters."""
    pdf = _text_pdf([[((30, 40), "Second chapter"), ((30, 80), "First chapter")]])
    result = paper_pdf_checks.validate_pdf(
        pdf,
        {
            "root_headings": ["First chapter", "Second chapter"],
            "table_identifiers": ["arXiv:2506.00490"],
        },
    )
    assert result["status"] == "failed"
    assert {item["code"] for item in result["checks"]} >= {"chapter_order", "missing_table_identifier"}


def test_quality_rejects_hidden_prose_when_headings_and_ids_remain():
    """A custom wrapper cannot qualify by retaining headings and IDs alone."""
    pdf = _text_pdf([[((30, 40), "Chapter"), ((30, 80), "arXiv:2506.00490")]])
    result = paper_pdf_checks.validate_pdf(
        pdf,
        {
            "headings": [{"text": "Chapter"}],
            "table_identifiers": ["arXiv:2506.00490"],
            "paragraph_fragments": ["Original scientific prose must remain visible"],
            "formula_count": 2,
            "citation_count": 1,
        },
    )
    assert result["status"] == "failed"
    assert result["counts"]["missing_prose_fragment"] == 1
    assert result["counts"]["ast_formula_nodes_preserved"] == 2
    assert any(item["code"] == "math_citation_check_scope" for item in result["checks"])


def test_quality_rejects_reordered_table_rows_without_dropping_visible_ids():
    """All row labels being present does not prove their authored sequence."""
    pdf = _text_pdf([[((30, 40), "Header"), ((30, 80), "RowBravo"), ((30, 120), "RowAlpha")]])
    result = paper_pdf_checks.validate_pdf(
        pdf, {"tables": [{"header": "Header", "row_anchors": ["RowAlpha", "RowBravo"]}]}
    )
    assert result["status"] == "failed"
    assert result["counts"]["table_row_order"] == 1


def test_plan_and_adapter_are_part_of_the_exact_build_identity(monkeypatch):
    """Plan key order is irrelevant while actual presentation choices change builds."""
    monkeypatch.setattr(rendering, "_renderer_fingerprint", lambda *_: "renderer")
    monkeypatch.setattr(rendering, "_converter_version", lambda: "converter")
    monkeypatch.setattr(rendering, "_font_paths", lambda: [])
    monkeypatch.setattr(paper_templates, "catalog_fingerprint", lambda: "catalog")
    source = SimpleNamespace(content_hash="source")
    first = _plan()
    reversed_keys = dict(reversed(list(first.items())))
    assert rendering._expected_build_id(source, ["a.md"], first) == rendering._expected_build_id(
        source, ["a.md"], reversed_keys
    )
    assert rendering._expected_build_id(source, ["a.md"], first) != rendering._expected_build_id(
        source, ["a.md"], _plan(table_font_size=9)
    )


def test_checking_callback_precedes_real_pdf_validation(monkeypatch):
    """Publish checking only after compilation and before the checker process starts."""
    phases = []
    original = subprocess.Popen

    def observed(*args, **kwargs):
        phases.append("process")
        return original(*args, **kwargs)

    monkeypatch.setattr(rendering.subprocess, "Popen", observed)
    result = rendering.render_proposal(
        _resources("# Callback proof\n\nA preserved paragraph.\n"), on_phase=phases.append
    )
    assert result.validation.status == "passed", result.validation
    assert phases == ["process", "checking", "process"]


def test_running_headers_and_page_numbers_do_not_fake_prose_loss():
    """Recover contiguous body flow across repeated page furniture."""
    pages = [
        [((20, 30), "Repeated research title"), ((20, 200), "Original scientific"), ((195, 480), "1")],
        [((20, 30), "Repeated research title"), ((20, 200), "body remains visible"), ((195, 480), "2")],
    ]
    result = paper_pdf_checks.validate_pdf(
        _text_pdf(pages),
        {
            "paragraph_fragments": ["Original scientific body remains visible"],
        },
    )
    assert result["status"] == "passed", result
    assert result["counts"]["paragraph_fragments_checked"] == 1


def test_ai_candidate_cache_keeps_confirmation_gate_and_does_not_register(render_store, monkeypatch):
    """An unconfirmed ready candidate stays previewable without becoming an export."""
    db, user, workspace, sources, storage, _calls = render_store
    original_context = copy.deepcopy(workspace.rebuttal_context)
    calls = []

    def build(_entries, entry_path, **kwargs):
        plan = paper_document.normalize_layout_plan(kwargs.get("layout_plan"))
        calls.append(plan)
        return rendering.RenderedProposal(
            "ready",
            entry_path,
            pdf=b"%PDF-candidate",
            typst=b"= Candidate",
            validation=rendering.PaperRenderValidation(status="passed", page_count=1, checked_pages=1),
            layout_plan=plan,
            layout_plan_hash=paper_document.layout_plan_hash(plan),
            layout_adapter_hash=rendering.hashlib.sha256(paper_document.layout_adapter(plan).encode()).hexdigest(),
        )

    monkeypatch.setattr(rendering, "render_proposal", build)
    with patch.object(rendering, "_register_export", side_effect=AssertionError("candidate exported")):
        first = rendering.render_source_version(db, user, sources[1].id, layout_plan=_plan(), register_export=False)
        cached = rendering.render_source_version(db, user, sources[1].id, layout_plan=_plan(), register_export=False)
        read = rendering.get_source_version_render(db, user, sources[1].id)
    assert len(calls) == 1
    assert first.confirmation_required and not first.confirmed
    assert read == cached == first
    assert read.is_current_build is True
    assert workspace.rebuttal_context == original_context
    assert not storage.captures


def test_confirmed_candidate_is_not_downgraded_on_cached_preview(render_store, monkeypatch):
    """A model retry cannot erase confirmation of the identical immutable build."""
    db, user, workspace, sources, storage, _calls = render_store
    plan = _plan()
    build = rendering._expected_build_id(sources[1], ["proposal.md"], plan)
    prefix = f"{rendering._render_prefix(user.id, workspace.id, sources[1])}/{build}"
    result = rendering.PaperRenderResponse(
        status="ready",
        source_version_id=sources[1].id,
        source_hash=sources[1].content_hash,
        entry_path="proposal.md",
        entry_paths=["proposal.md"],
        build_id=build,
        layout_plan=plan,
        layout_plan_hash=paper_document.layout_plan_hash(plan),
        layout_adapter_hash=rendering.hashlib.sha256(paper_document.layout_adapter(plan).encode()).hexdigest(),
        confirmation_required=True,
        confirmed=True,
    )
    storage.objects[f"{prefix}/manifest.json"] = result.model_dump_json().encode()
    monkeypatch.setattr(
        rendering, "render_proposal", lambda *_args, **_kwargs: pytest.fail("confirmed cache recompiled")
    )
    cached = rendering.render_source_version(db, user, sources[1].id, layout_plan=plan, register_export=False)
    assert cached.confirmation_required and cached.confirmed


def test_corrupt_stored_plan_identity_is_not_trusted(render_store):
    """A stored plan changed independently of its recorded hash is rejected."""
    _db, _user, _workspace, sources, storage, _calls = render_store
    response = rendering.PaperRenderResponse(
        status="ready",
        source_version_id=sources[0].id,
        source_hash=sources[0].content_hash,
        entry_path="proposal.md",
        layout_plan=_plan(body_font_size=13),
        layout_plan_hash=paper_document.layout_plan_hash(_plan(body_font_size=11)),
    )
    storage.objects["corrupt/manifest.json"] = response.model_dump_json().encode()
    assert rendering._stored_render(storage, "corrupt") is None


def test_scalable_math_delimiters_do_not_fake_unrelated_text_collisions():
    """Recognize assembled tall brackets while still checking the actual PDF."""
    markdown = r"""# Mathematical evidence

Preserve the inline prior $f \sim \mathcal{GP}(\mu,k)$.

$$
k(x,x')=\exp\left(-\frac{\|x-x'\|^2}{2\ell^2}\right)
$$
"""
    original = _ast(markdown)
    prepared, _expectations = paper_document.prepare_document(original)
    assert [node for node in paper_document._nodes(prepared) if node["t"] == "Math"] == [
        node for node in paper_document._nodes(original) if node["t"] == "Math"
    ]
    result = rendering.render_proposal(_resources(markdown))
    assert result.status == "ready", (result.diagnostics, result.validation)
    assert result.validation.status == "passed", result.validation
    assert result.validation.counts["assembled_math_delimiter_pairs"] > 0
    assert result.validation.counts["ast_formula_nodes_preserved"] == 2


def test_true_overlaid_mathematical_expressions_are_still_blocked():
    """A math font or legitimate formula does not exempt an entire math region."""
    source = b"""#set page(width: 300pt, height: 200pt, margin: 20pt)
#place(top + left)[$frac(x + y, z)$]
#place(top + left)[$frac(a + b, c)$]
"""
    result = rendering.render_proposal([("math.typ", source)], "math.typ")
    assert result.pdf is not None, result.diagnostics
    assert result.status == "failed"
    assert result.validation.counts["text_overlap"] > 0


def test_equation_elsewhere_does_not_exempt_actual_prose_collision():
    """A source with math still rejects independently overlapping prose."""
    import pymupdf

    markdown = "# Math and prose\n\nKeep the equation $x+y$ and this original prose.\n"
    result = rendering.render_proposal(_resources(markdown))
    assert result.validation.status == "passed", result.validation
    _, expectations = paper_document.prepare_document(_ast(markdown))
    assert expectations["formula_count"] == 1
    with pymupdf.open(stream=result.pdf, filetype="pdf") as document:
        document[0].insert_text((70, 500), "FirstActualCollision", fontsize=11)
        document[0].insert_text((70, 500), "SecondActualCollision", fontsize=11)
        collided = document.tobytes()
    validation = paper_pdf_checks.validate_pdf(collided, expectations)
    assert validation["status"] == "failed"
    assert validation["counts"]["text_overlap"] > 0


@pytest.mark.parametrize("body_font_size", [8, 11, 14])
def test_heading_readability_keeps_real_five_point_gap_across_plan_fonts(body_font_size):
    """Check glyph gaps against the existing threshold, including following lists."""
    markdown = "# Geometry\n\n## 段落标题甲\n\n段落正文甲用于实测字形净距。\n\n## 列表标题乙\n\n- 列表正文乙用于实测字形净距。\n"
    result = rendering.render_proposal(_resources(markdown), layout_plan=_plan(body_font_size=body_font_size))
    assert result.status == "ready", (result.diagnostics, result.validation)
    helper = runpy.run_path(str(rendering._STYLE_PATH.parent / "proposal_templates/nsfc/validate_sample.py"))
    measured = helper["measure_boundaries"](result.pdf, [("段落标题甲", "段落正文甲"), ("列表标题乙", "列表正文乙")])
    assert all(boundary["gap_pt"] >= 5 for boundary in measured), measured
    assert all(boundary["heading_page"] == boundary["body_page"] for boundary in measured), measured


@pytest.mark.parametrize("template_id", paper_templates._TEMPLATE_IDS)
def test_layout_language_real_mixed_script_pdf(tmp_path, template_id):
    """Compile both conventions without changing or translating saved body text."""
    markdown = (
        "# 研究设计\n\nBaseline results 与研究设计。\n\n"
        "Analysis of the experimental evidence and its limitations.\n"
    )
    resources = dict(_resources(markdown, template_id))
    config = json.loads(resources["proposal-layout.json"])
    proofs = {}
    for language in ("zh", "en"):
        config["parameters"]["layout_language"] = language
        resources["proposal-layout.json"] = json.dumps(config).encode()
        result = rendering.render_proposal(
            list(resources.items()), layout_adapter='#set text(size: 10pt, lang: "de")'
        )
        assert result.pdf and result.typst, result.diagnostics
        assert result.validation.status == "passed", result.validation
        assert result.typst.rfind(f'lang: "{language}"'.encode()) > result.typst.rfind(b'lang: "de"')
        assert resources["proposal.md"] == markdown.encode()
        text = "".join(word[4] for page in _pdf_words(result.pdf, tmp_path) for word in page)
        assert "研究设计" in text and "Baseline" in text and "experimental" in text
        proofs[language] = result.pdf
    assert proofs["zh"] != proofs["en"]
