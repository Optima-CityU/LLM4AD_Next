"""Regression coverage for explicit template upgrades and truthful render identity."""

from __future__ import annotations

import copy
import hashlib
import json
import runpy
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlmodel import select

from app import models
from app.api import deps
from app.api.llm4ad.paper_rendering import router
from app.schemas.paper_rendering import PaperRenderResponse
from app.schemas.paper_templates import (
    ResolvedTemplate,
    TemplateApplyRequest,
    TemplateCatalogResponse,
)
from app.services import paper_rendering as rendering
from app.services import paper_service
from app.services import paper_templates as templates
from tests.services.test_paper_rendering import render_store as render_store
from tests.services.test_paper_templates import template_store as template_store

V1_SHA256 = "43ee3fc7f0d800b7bb645a43ea01c82de88ccc34a75eb2cbb1250f45471dfbea"
V1_STYLE = """// LLM4AD NSFC proposal presentation layer.
//
// Layout parameters are adapted from Readon/NSFC-application-template-typst
// at commit 39e6baf84a3db6691c2e3c95134a7dbb97f1de6b:
// https://github.com/Readon/NSFC-application-template-typst
// The upstream 2023 outline was intentionally not copied. LLM4AD supplies the
// current outline in proposal.typ so content structure can evolve independently
// from this presentation layer. The remote cuti package was also removed so the
// template compiles in the browser without package-network access.

#let nsfc-blue = rgb("#0070c0")
#let nsfc-body-font = ("Libertinus Serif", "Noto Serif CJK SC")
#let nsfc-heading-font = ("Noto Serif CJK SC", "Libertinus Serif")

#let nsfc-fixed-heading(body) = block(
  above: 18.2pt,
  below: 7pt,
  breakable: false,
)[
  #set text(size: 14pt, font: nsfc-heading-font, weight: "bold", fill: nsfc-blue)
  #set par(first-line-indent: 21pt, justify: true)
  #body
]

#let nsfc-proposal(title: "报告正文", body) = {
  set document(title: title)
  set page(
    paper: "a4",
    margin: (top: 2.78cm, bottom: 2.5cm, left: 3cm, right: 3cm),
    numbering: none,
  )
  set text(size: 11.8pt, font: nsfc-body-font, lang: "zh", region: "cn")
  set par(leading: 14.5pt, first-line-indent: 24pt, justify: true)
  set par(spacing: 14.2pt)
  set heading(numbering: none)

  show heading.where(level: 1): it => nsfc-fixed-heading(it.body)
  show heading.where(level: 2): it => block(
    above: 12pt,
    below: 4pt,
    breakable: false,
  )[
    #set text(size: 11.8pt, font: nsfc-heading-font, weight: "bold")
    #set par(first-line-indent: 24pt, justify: true)
    #it.body
  ]

  align(center)[
    #text(size: 15.5pt, font: nsfc-heading-font, weight: "bold")[报告正文]
  ]
  v(16.5pt)
  set text(size: 14pt, font: nsfc-heading-font)
  set par(leading: 13pt, first-line-indent: 28pt, justify: true)
  [参照以下提纲撰写，要求内容翔实、清晰，层次分明，标题突出。申请书正文原则上不超过30页，鼓励简洁表达。]
  text(weight: "bold", fill: nsfc-blue)[请勿删除或改动下述提纲标题及括号中的文字。]

  set text(size: 11.8pt, font: nsfc-body-font, lang: "zh", region: "cn")
  set par(leading: 14.5pt, first-line-indent: 24pt, justify: true)
  body
}

// MIT License
//
// Copyright (c) 2024 Readon
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
""".encode()


def _client(fixture):
    """Mount actual owned routes without production startup or network access."""
    db, user, *_ = fixture
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/llm4ad")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    return TestClient(app)


def _stock_source(fixture, **extra):
    """Save a real legacy stock style without changing any author prose."""
    db, _user, workspace, parent, _storage = fixture
    resources = dict(paper_service._source_entries(parent))
    resources[templates._NSFC_STYLE] = V1_STYLE
    resources.update(extra)
    return paper_service._create_source_version(
        db,
        workspace,
        list(resources.items()),
        parent=parent,
        change_summary="Legacy stock template fixture",
    )


def test_saved_template_get_is_read_only_and_exposes_known_stock_upgrade(template_store):
    """Describe the exact saved template independently of any old render manifest."""
    _db, _user, _workspace, _parent, storage = template_store
    source = _stock_source(template_store)
    before = dict(storage.objects)
    with (
        _client(template_store) as client,
        patch("subprocess.Popen", side_effect=AssertionError("GET compiled")),
    ):
        response = client.get(f"/api/v1/llm4ad/papers/source-versions/{source.id}/template")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["id"] == "nsfc"
    assert body["style_hash"] == V1_SHA256
    assert body["upgrade_available"] is True
    assert body["upgrade_to_version"] == "3"
    assert body["customized"] is False
    assert storage.objects == before


def test_explicit_stock_upgrade_publishes_one_guarded_version(template_store):
    """Upgrade only recognized stock v1 bytes through the existing apply endpoint."""
    db, _user, workspace, _parent, storage = template_store
    source = _stock_source(template_store)
    original = storage.objects[source.object_key]
    with _client(template_store) as client:
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template",
            json={
                "template_id": "nsfc",
                "expected_source_version_id": str(source.id),
                "expected_source_hash": source.content_hash,
                "upgrade_compatibility_style": True,
            },
        )
    assert response.status_code == 200, response.text
    assert response.json()["template"]["version"] == "3"
    updated = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    assert updated.parent_version_id == source.id
    resources = dict(paper_service._source_entries(updated))
    assert hashlib.sha256(resources[templates._NSFC_STYLE]).hexdigest() != V1_SHA256
    assert storage.objects[source.object_key] == original


def test_get_marks_old_renderer_result_stale_without_rebuilding(render_store, monkeypatch):
    """Keep an old artifact downloadable while identifying the current expected build."""
    db, user, workspace, sources, storage, calls = render_store
    first = rendering.render_source_version(db, user, sources[0].id)
    before = dict(storage.objects)
    context = copy.deepcopy(workspace.rebuttal_context)
    monkeypatch.setattr(rendering, "_renderer_fingerprint", lambda *_args: "renderer-v2")
    monkeypatch.setattr(
        rendering, "render_proposal", lambda *_args, **_kwargs: pytest.fail("GET compiled")
    )
    result = rendering.get_source_version_render(db, user, sources[0].id)
    assert result is not None
    value = result.model_dump(mode="json")
    assert value.get("is_current_build") is False
    assert value.get("build_id") == first.pdf_url.rsplit("/", 1)[-1].removesuffix(".pdf")
    assert value.get("expected_build_id") != value.get("build_id")
    assert len(value.get("expected_build_id") or "") == 64
    assert result.pdf_url == first.pdf_url
    assert storage.objects == before and workspace.rebuttal_context == context
    assert len(calls) == 1


@pytest.mark.parametrize("kind", ["native", "markdown"])
def test_nsfc_headings_have_measured_space_before_paragraphs_and_lists(tmp_path, kind):
    """Require real CJK heading separation rather than merely a successful PDF."""
    if sys.platform != "linux" or not shutil.which("pandoc") or not rendering._font_paths():
        pytest.skip("Real geometry requires Linux, Pandoc, and the pinned bundled fonts")
    pytest.importorskip("typst")
    if kind == "native":
        entry = "geometry.typ"
        body = (
            '#import "/styles/nsfc-proposal.typ": nsfc-proposal\n'
            '#show: nsfc-proposal.with(title: "Geometry fixture")\n'
            "= 几何检查\n\n== 段落标题甲\n\n"
            "段落正文甲这是标题之后的第一行正文，用来验证真实字体边界。\n\n"
            "== 列表标题乙\n\n- 列表正文乙这是标题之后的第一条列表。\n"
        ).encode()
    else:
        entry = "geometry.md"
        body = (
            "# 几何检查\n\n## 段落标题甲\n\n"
            "段落正文甲这是标题之后的第一行正文，用来验证真实字体边界。\n\n"
            "## 列表标题乙\n\n- 列表正文乙这是标题之后的第一条列表。\n"
        ).encode()
    result = rendering.render_proposal(
        [(entry, body), (templates._NSFC_STYLE, rendering._STYLE_PATH.read_bytes())], entry
    )
    assert result.status == "ready", result.diagnostics
    pdf = tmp_path / "geometry.pdf"
    pdf.write_bytes(result.pdf)
    xml = subprocess.check_output(["pdftotext", "-bbox-layout", str(pdf), "-"], text=True)
    document = ET.fromstring(xml)
    lines = [node for node in document.iter() if node.tag.rsplit("}", 1)[-1] == "line"]
    measured = []
    for heading, following in (("段落标题甲", "段落正文甲"), ("列表标题乙", "列表正文乙")):
        top = next(line for line in lines if heading in "".join(line.itertext()))
        bottom = next(line for line in lines if following in "".join(line.itertext()))
        gap = float(bottom.attrib["yMin"]) - float(top.attrib["yMax"])
        measured.append({"heading": heading, "gap_pt": gap})
    assert all(item["gap_pt"] >= 5 for item in measured), measured


def test_additive_contracts_keep_legacy_payloads_readable():
    """Load old manifests and fixtures without inventing current-build evidence."""
    source_id = "a1e19ed6-f79e-4c64-95a8-037086c4cf00"
    render = PaperRenderResponse.model_validate(
        {
            "status": "ready",
            "source_version_id": source_id,
            "source_hash": "legacy",
            "entry_path": "proposal.md",
        }
    )
    assert render.build_id is render.expected_build_id is render.is_current_build is None
    resolved = ResolvedTemplate(
        id="legacy-typst", name="Legacy Typst", version="source", legacy=True
    )
    assert resolved.style_hash is resolved.upgrade_to_version is None
    assert resolved.upgrade_available is False
    assert TemplateCatalogResponse(items=[]).fingerprint == ""
    with pytest.raises(ValidationError):
        TemplateApplyRequest(
            template_id="nsfc",
            expected_source_version_id=source_id,
            expected_source_hash="legacy",
            upgrade_compatibility_style="true",
        )


def test_catalog_publishes_its_exact_fingerprint_without_compiling(template_store):
    """Return catalog identity without recursion, converter discovery, or writes."""
    *_rest, storage = template_store
    before = dict(storage.objects)
    with (
        _client(template_store) as client,
        patch("subprocess.Popen", side_effect=AssertionError("Catalog compiled")),
        patch.object(
            rendering, "_converter_version", side_effect=AssertionError("Catalog discovered tools")
        ),
    ):
        response = client.get("/api/v1/llm4ad/papers/templates")
    assert response.status_code == 200
    assert response.json()["fingerprint"] == templates.catalog_fingerprint()
    assert len(response.json()["fingerprint"]) == 64
    assert storage.objects == before


@pytest.mark.parametrize("reset", [False, True])
def test_explicit_nsfc_save_and_reset_upgrade_known_v1_without_rewriting_history(template_store, reset):
    """Use current stock on explicit save while preserving the original archive."""
    db, _user, workspace, _parent, storage = template_store
    assert hashlib.sha256(V1_STYLE).hexdigest() == V1_SHA256
    source = _stock_source(template_store)
    old_archive = storage.objects[source.object_key]
    expected_version = "3"
    expected_style = rendering._STYLE_PATH.read_bytes()
    with _client(template_store) as client:
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template",
            json={
                "template_id": "nsfc",
                "expected_source_version_id": str(source.id),
                "expected_source_hash": source.content_hash,
                "reset_customizations": reset,
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["template"]["version"] == expected_version
        assert response.json()["template"]["customized"] is False
        current = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
        resolved = client.get(f"/api/v1/llm4ad/papers/source-versions/{current.id}/template")
    assert dict(paper_service._source_entries(current))[templates._NSFC_STYLE] == expected_style
    assert resolved.json()["version"] == expected_version
    assert resolved.json()["upgrade_available"] is False
    assert resolved.json()["style_hash"] == hashlib.sha256(expected_style).hexdigest()
    assert storage.objects[source.object_key] == old_archive
    assert dict(paper_service._source_entries(source))[templates._NSFC_STYLE] == V1_STYLE


@pytest.mark.parametrize("reset", [False, True])
def test_explicit_upgrade_cannot_overwrite_genuine_author_style(template_store, reset):
    """Preserve custom bytes even when both upgrade and reset are requested."""
    db, _user, workspace, source, storage = template_store
    objects = dict(storage.objects)
    original = dict(paper_service._source_entries(source))[templates._NSFC_STYLE]
    count = len(db.exec(select(models.PaperSourceVersion)).all())
    with _client(template_store) as client:
        resolved = client.get(f"/api/v1/llm4ad/papers/source-versions/{source.id}/template")
        assert resolved.status_code == 200
        assert resolved.json()["customized"] is True
        assert resolved.json()["style_hash"] == hashlib.sha256(original).hexdigest()
        assert resolved.json()["upgrade_available"] is False
        assert resolved.json()["upgrade_to_version"] is None
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template",
            json={
                "template_id": "nsfc",
                "expected_source_version_id": str(source.id),
                "expected_source_hash": source.content_hash,
                "reset_customizations": reset,
                "upgrade_compatibility_style": True,
            },
        )
    assert response.status_code == 409
    assert "custom" in response.json()["detail"]
    assert workspace.active_source_version_id == source.id
    assert len(db.exec(select(models.PaperSourceVersion)).all()) == count
    assert storage.objects == objects


@pytest.mark.parametrize("override_title", [False, True])
def test_upgrade_preserves_prose_other_files_history_and_omitted_metadata(
    template_store, override_title
):
    """Create one immutable style revision and preserve metadata unless explicitly supplied."""
    db, _user, workspace, _parent, storage = template_store
    config = {
        "schemaVersion": 1,
        "templateId": "nsfc",
        "templateVersion": "1",
        "parameters": {"title": "Author's saved title"},
    }
    source = _stock_source(
        template_store,
        **{
            "proposal-layout.json": json.dumps(config).encode(),
            "assets/data.png": b"\x89PNG\x00\xffuntouched",
            "notes.md": b"Exact notes.\r\n",
        },
    )
    entries = dict(paper_service._source_entries(source))
    previous = dict(storage.objects)
    count = len(db.exec(select(models.PaperSourceVersion)).all())
    body = {
        "template_id": "nsfc",
        "expected_source_version_id": str(source.id),
        "expected_source_hash": source.content_hash,
        "upgrade_compatibility_style": True,
    }
    if override_title:
        body["parameters"] = {"title": "Explicitly chosen title"}
    with _client(template_store) as client:
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template", json=body
        )
        assert response.status_code == 200, response.text
        current = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
        resolved = client.get(f"/api/v1/llm4ad/papers/source-versions/{current.id}/template").json()
    assert current.parent_version_id == source.id and current.id != source.id
    assert len(db.exec(select(models.PaperSourceVersion)).all()) == count + 1
    actual = dict(paper_service._source_entries(current))
    for path, content in entries.items():
        if path not in {templates._NSFC_STYLE, "proposal-layout.json"}:
            assert actual[path] == content
    assert actual[templates._NSFC_STYLE] == rendering._STYLE_PATH.read_bytes()
    expected_title = "Explicitly chosen title" if override_title else "Author's saved title"
    assert json.loads(actual["proposal-layout.json"])["parameters"]["title"] == expected_title
    assert resolved["parameters"]["title"] == expected_title
    assert resolved["version"] == "3" and resolved["customized"] is False
    assert resolved["upgrade_available"] is False and resolved["upgrade_to_version"] is None
    assert resolved["style_hash"] == hashlib.sha256(rendering._STYLE_PATH.read_bytes()).hexdigest()
    assert all(storage.objects[key] == content for key, content in previous.items())


@pytest.mark.parametrize("stale", ["hash", "source_id"])
def test_upgrade_checks_observed_source_before_reading_or_writing_assets(template_store, stale):
    """Reject stale upgrade commands without bypassing the ordinary source guard."""
    db, _user, workspace, _parent, storage = template_store
    source = _stock_source(template_store)
    if stale == "source_id":
        paper_service._create_source_version(
            db,
            workspace,
            [*paper_service._source_entries(source), ("later.md", b"Author saved newer work")],
            parent=source,
            change_summary="Newer source",
        )
    before = dict(storage.objects)
    storage.reads.clear()
    with _client(template_store) as client:
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template",
            json={
                "template_id": "nsfc",
                "expected_source_version_id": str(source.id),
                "expected_source_hash": "wrong" if stale == "hash" else source.content_hash,
                "upgrade_compatibility_style": True,
            },
        )
    assert response.status_code == 409
    assert storage.reads == [] and storage.objects == before


def test_template_get_enforces_ownership_before_source_reads(template_store):
    """Do not disclose a foreign project's template or style fingerprint."""
    db, _user, _workspace, source, storage = template_store
    stranger = models.User(email="foreign-template-reader@example.com", hashed_password="unused")
    before = dict(storage.objects)
    storage.reads.clear()
    with _client(template_store) as client:
        client.app.dependency_overrides[deps.get_current_user] = lambda: stranger
        response = client.get(f"/api/v1/llm4ad/papers/source-versions/{source.id}/template")
    assert response.status_code == 404
    assert storage.reads == [] and storage.objects == before
    assert db.get(models.PaperSourceVersion, source.id) is not None


@pytest.mark.parametrize(
    "layout",
    [b"{broken", b'{"schemaVersion":2}', b'{"templateId":"not-a-template","templateVersion":"1"}'],
)
def test_template_get_reports_invalid_saved_config_instead_of_inventing_default(
    template_store, layout
):
    """Retain malformed configuration and return an actionable error without writes."""
    *_rest, storage = template_store
    source = _stock_source(template_store, **{"proposal-layout.json": layout})
    before = dict(storage.objects)
    with _client(template_store) as client:
        response = client.get(f"/api/v1/llm4ad/papers/source-versions/{source.id}/template")
    assert response.status_code == 422
    assert "Cannot resolve" in response.json()["detail"]
    assert storage.objects == before


def test_native_typst_template_get_ignores_irrelevant_markdown_config(template_store):
    """Preserve native imports and avoid claiming a catalog upgrade for legacy Typst."""
    db, _user, workspace, parent, storage = template_store
    source = paper_service._create_source_version(
        db,
        workspace,
        [("native.typ", b"= Exact native body"), ("proposal-layout.json", b"{broken")],
        parent=parent,
        change_summary="Legacy native source",
    )
    workspace.proposal_entry_path = "native.typ"
    db.add(workspace)
    db.commit()
    before = dict(storage.objects)
    with _client(template_store) as client:
        response = client.get(f"/api/v1/llm4ad/papers/source-versions/{source.id}/template")
    assert response.status_code == 200
    assert response.json()["id"] == "legacy-typst" and response.json()["legacy"] is True
    assert response.json()["style_hash"] is None and response.json()["upgrade_available"] is False
    assert storage.objects == before


def test_failed_current_build_is_terminal_and_get_does_not_write(render_store, monkeypatch):
    """Expose current failed-build evidence for lost-response recovery without replay."""
    db, user, workspace, sources, storage, _calls = render_store
    monkeypatch.setattr(
        rendering,
        "render_proposal",
        lambda _entries, entry, **_kwargs: rendering.RenderedProposal(
            "failed", entry, typst=b"partial generated body"
        ),
    )
    result = rendering.render_source_version(db, user, sources[0].id)
    assert result.status == "failed" and result.is_current_build is True
    assert result.build_id == result.expected_build_id and len(result.build_id) == 64
    before = dict(storage.objects)
    context = copy.deepcopy(workspace.rebuttal_context)
    monkeypatch.setattr(
        rendering, "render_proposal", lambda *_args, **_kwargs: pytest.fail("GET compiled")
    )
    assert rendering.get_source_version_render(db, user, sources[0].id) == result
    assert storage.objects == before and workspace.rebuttal_context == context


def test_legacy_manifest_can_infer_build_from_artifact_url_without_rewriting_it(render_store):
    """Read the immutable legacy format while projecting newly computed provenance."""
    db, user, workspace, sources, storage, _calls = render_store
    first = rendering.render_source_version(db, user, sources[0].id)
    prefix = rendering._selection_prefix(
        rendering._render_prefix(user.id, workspace.id, sources[0]), ["proposal.md"]
    )
    key = f"{prefix}/manifest.json"
    data = json.loads(storage.objects[key])
    for field in ("build_id", "expected_build_id", "is_current_build"):
        data.pop(field)
    storage.objects[key] = json.dumps(data).encode()
    before = dict(storage.objects)
    read = rendering.get_source_version_render(db, user, sources[0].id)
    assert read.build_id == first.build_id and read.expected_build_id == first.expected_build_id
    assert read.is_current_build is True
    assert storage.objects == before


def test_incomplete_or_conflicting_build_evidence_never_claims_current(render_store):
    """Keep legacy artifacts visible without fabricating a current attempt acknowledgement."""
    db, user, workspace, sources, storage, _calls = render_store
    first = rendering.render_source_version(db, user, sources[0].id)
    key = f"{rendering._selection_prefix(rendering._render_prefix(user.id, workspace.id, sources[0]), ['proposal.md'])}/manifest.json"
    for data in (
        {**first.model_dump(mode="json"), "build_id": "a" * 64},
        {
            **first.model_dump(mode="json"),
            "build_id": None,
            "pdf_url": None,
            "typst_url": None,
            "files": [],
        },
    ):
        storage.objects[key] = json.dumps(data).encode()
        before = dict(storage.objects)
        read = rendering.get_source_version_render(db, user, sources[0].id)
        assert read is not None
        assert read.build_id is None and read.is_current_build is None
        assert read.expected_build_id == first.expected_build_id
        assert storage.objects == before


def test_stock_bundle_measures_table_wrapped_heading_and_page_boundaries(tmp_path):
    """Keep table, wrapped-heading, and page-edge geometry under the real compiler."""
    pytest.importorskip("typst")
    assets = rendering._STYLE_PATH.parent / "proposal_templates" / "nsfc"
    helper = runpy.run_path(str(assets / "validate_sample.py"))
    assert (assets / "nsfc-proposal.typ").read_bytes() == rendering._STYLE_PATH.read_bytes()
    result = rendering.render_proposal(
        [
            ("geometry.typ", (assets / "geometry.typ").read_bytes()),
            ("nsfc-proposal.typ", rendering._STYLE_PATH.read_bytes()),
        ],
        "geometry.typ",
    )
    assert result.status == "ready", result.diagnostics
    measured = helper["measure_boundaries"](
        result.pdf,
        [
            ("段落标题甲", "段落正文甲"),
            ("列表标题乙", "列表正文乙"),
            ("表格标题丙", "表格正文丙"),
            ("长标题丁", "长标题正文丁"),
            ("页末标题戊", "页末正文戊"),
        ],
    )
    assert all(item["gap_pt"] >= 5 for item in measured), measured
    assert all(item["heading_page"] == item["body_page"] for item in measured), measured
    assert measured[3]["heading_lines"] >= 2 and measured[4]["heading_page"] >= 3
    pdf = tmp_path / "engine-identity.pdf"
    pdf.write_bytes(result.pdf)
    info = subprocess.check_output(["pdfinfo", str(pdf)], text=True)
    assert "Typst 0.13.1" in info


def test_representative_nine_chapter_markdown_has_nonoverlapping_boundaries():
    """Verify real ordered chapter rendering rather than only a one-page sample."""
    pytest.importorskip("typst")
    from app.services.paper_proposal import proposal_entry_paths

    assets = rendering._STYLE_PATH.parent / "proposal_templates" / "nsfc"
    helper = runpy.run_path(str(assets / "validate_sample.py"))
    resources = dict(rendering.default_markdown_proposal("Synthetic geometry evidence", None))
    paths = proposal_entry_paths(list(resources.items()))
    markers = []
    for index, path in enumerate(paths):
        identity = "一二三四五六七八九"[index]
        heading = f"章节标题{identity}"
        following = f"章节正文{identity}"
        title = resources[path].decode().splitlines()[0]
        resources[path] = (
            f"{title}\n\n## {heading}\n\n{following}这是合成的排版检查内容，不是研究数据。\n\n"
            + "中文说明用于检查连续段落、自然换页及标题之后的真实空间。\n\n" * 10
        ).encode()
        markers.append((heading, following))
    before = dict(resources)
    result = rendering.render_proposal(list(resources.items()))
    assert result.status == "ready", result.diagnostics
    measured = helper["measure_boundaries"](result.pdf, markers)
    assert len(measured) == 9
    assert all(
        item["gap_pt"] >= 5 and item["heading_page"] == item["body_page"] for item in measured
    ), measured
    assert resources == before
