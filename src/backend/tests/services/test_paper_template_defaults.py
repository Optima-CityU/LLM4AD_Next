"""Neutral defaults and conservative upgrades for immutable proposal sources."""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess

import pytest
from sqlmodel import Session, create_engine

from app import models
from app.schemas.paper import PaperWorkspaceCreate
from app.schemas.paper_templates import ProposalLayoutConfig, TemplateParameters
from app.services import paper_rendering as rendering
from app.services import paper_service
from app.services import paper_templates as templates


def test_missing_configuration_uses_neutral_research_document():
    """An unconfigured generic document never inherits an application outline."""
    resolved = templates.resolve_template({"proposal.md": b"# Author's structure\n"})
    assert resolved.id == "research-document"
    assert resolved.version == "2" and not resolved.upgrade_available
    assert resolved.config_path is None


def test_generic_workspace_bootstrap_saves_neutral_title_and_resources(monkeypatch):
    """New proposal creation explicitly saves its title and neutral presentation."""
    captured = []

    def capture(_db, _workspace, entries, **_kwargs):
        """Capture bootstrap bytes without accessing external storage."""
        captured.append(dict(entries))

    monkeypatch.setattr(paper_service, "_create_source_version", capture)
    engine = create_engine("sqlite://")
    models.PaperWorkspace.__table__.create(engine)
    with Session(engine) as db:
        user = models.User(email="neutral@example.com", hashed_password="unused")
        workspace = paper_service.create_workspace(
            db,
            user,
            PaperWorkspaceCreate(
                title="Actual author title", mode="proposal", description="Author brief"
            ),
        )
        assert workspace.title == "Actual author title"
    resources = captured[0]
    config = json.loads(resources["proposal-layout.json"])
    assert config["templateId"] == "research-document" and config["templateVersion"] == "2"
    assert config["parameters"]["title"] == "Actual author title"
    assert "styles/nsfc-proposal.typ" not in resources
    assert resources["styles/templates/research-document/research-document.typ"]


def test_existing_explicit_nsfc_selection_remains_nsfc():
    """The neutral fallback never rewrites a saved explicit template selection."""
    resources = templates.template_resources("nsfc")
    config = ProposalLayoutConfig(templateId="nsfc", templateVersion="2")
    resources["proposal-layout.json"] = config.model_dump_json().encode()
    assert templates.resolve_template(resources).id == "nsfc"


def test_recognized_nsfc_v2_is_upgradable_without_becoming_custom():
    """The previous real stock hash remains eligible after another catalog upgrade."""
    style = (templates._CATALOG_ROOT / "nsfc" / "stock" / "v2.typ").read_bytes()
    assert (
        hashlib.sha256(style).hexdigest()
        == "43e1716710929425960efbdccb3f8685d5707b1a922223215afe5b08b22770a0"
    )
    resources = templates.template_resources("nsfc")
    resources[templates._NSFC_STYLE] = style
    resources["proposal-layout.json"] = (
        ProposalLayoutConfig(templateId="nsfc", templateVersion="2").model_dump_json().encode()
    )
    resolved = templates.resolve_template(resources)
    assert resolved.version == "2" and resolved.upgrade_available
    assert resolved.upgrade_to_version == "3" and not resolved.customized


def test_nsfc_v3_removes_instructions_and_uses_visible_actual_title():
    """Compatibility styling does not prepend a different project or page policy."""
    style = templates.template_resources("nsfc")[templates._NSFC_STYLE].decode()
    assert templates.template_item("nsfc").version == "3"
    assert "申请书正文原则上不超过" not in style and "请勿删除" not in style
    assert "[报告正文]" not in style
    assert "#title" in style


def test_layout_wrapper_accepts_literal_title_and_authors():
    """Untrusted metadata stays quoted data in the generic document wrapper."""
    resources = templates.template_resources("research-document")
    config = ProposalLayoutConfig(
        templateId="research-document",
        templateVersion="1",
        parameters=TemplateParameters(
            title='Title "] #read("/secret")', authors=["作者甲", "Author B"]
        ),
    )
    resources["proposal-layout.json"] = config.model_dump_json().encode()
    wrapper = templates.markdown_wrapper(templates.resolve_template(resources))
    assert '\\"/secret\\"' in wrapper
    assert "作者甲" in wrapper and "Author B" in wrapper
    assert '"/styles/templates/research-document/markdown.typ"' in wrapper


@pytest.mark.parametrize("template_id", ["research-document", "nsfc", "simple-paper", "acl"])
def test_layout_plan_preserves_authored_numbering_and_source_bytes(template_id):
    """Per-template adapters own layout while Markdown keeps its authored labels."""
    resources = templates.template_resources(template_id)
    before = dict(resources)
    plan = json.loads(resources[f"styles/templates/{template_id}/layout-plan.json"])
    assert plan["numbering_owner"] == "source"
    assert plan["schema_version"] == 1
    assert resources[f"styles/templates/{template_id}/markdown.typ"]
    assert resources == before


def test_layout_context_uses_actual_saved_code_and_excludes_unrelated_source():
    """Model reference data contains only scoped code, including local helper imports."""
    resources = templates.template_resources("research-document")
    config = ProposalLayoutConfig(templateId="research-document", templateVersion="1")
    resources["proposal-layout.json"] = config.model_dump_json().encode()
    path = "styles/templates/research-document/research-document.typ"
    resources[path] += b"\n// Actual saved custom code\x00\n"
    resources["styles/templates/research-document/local-helper.typ"] = b"#let custom-gap = 7pt\n"
    resources["proposal.md"] = b"UNRELATED_SCIENTIFIC_TEXT"
    resources["styles/templates/acl/foreign.typ"] = b"FOREIGN_TEMPLATE_CODE"
    before = dict(resources)
    context = templates.layout_context(templates.resolve_template(resources), resources)
    exposed = {item["path"]: item for item in context["resources"]}
    assert "Actual saved custom code" in exposed[path]["content"]
    assert exposed[path]["sha256"] == hashlib.sha256(resources[path]).hexdigest()
    assert "\x00" not in exposed[path]["content"]
    assert "styles/templates/research-document/local-helper.typ" in exposed
    assert "UNRELATED_SCIENTIFIC_TEXT" not in json.dumps(context)
    assert "FOREIGN_TEMPLATE_CODE" not in json.dumps(context)
    assert context["numbering_owner"] == "source" and context["api"]["title"]
    assert resources == before


def test_old_source_receives_only_missing_adapter_and_no_mutation():
    """Old saved resources remain authoritative while compilation gets its entry glue."""
    resources = templates.template_resources("acl")
    meta_path = "styles/templates/acl/metadata.json"
    metadata = json.loads(resources[meta_path])
    metadata.pop("adapter_version")
    resources[meta_path] = json.dumps(metadata).encode()
    for name in ("markdown.typ", "layout-plan.json"):
        resources.pop(f"styles/templates/acl/{name}")
    resources["proposal-layout.json"] = (
        ProposalLayoutConfig(templateId="acl", templateVersion="saved").model_dump_json().encode()
    )
    resources["styles/templates/acl/lib.typ"] += b"\n// Author change\n"
    before = dict(resources)
    template = templates.resolve_template(resources)
    extra = templates.template_render_resources(template, resources)
    assert set(extra) == {
        "styles/templates/acl/markdown.typ",
        "styles/templates/acl/layout-plan.json",
    }
    assert resources == before and template.customized


def test_layout_context_remains_inside_the_private_model_reference_limit():
    """Large custom code cannot crowd out the API or exceed the main task boundary."""
    resources = dict(templates.default_template_entries("Actual title"))
    for index in range(5):
        resources[f"styles/templates/research-document/helper-{index}.typ"] = (
            b'// "quoted" \\ text\n' * 20_000
        )
    context = templates.layout_context(templates.resolve_template(resources), resources)
    assert len(json.dumps(context, ensure_ascii=False)) <= 160_000
    assert context["resources"][0]["path"] == context["entry_wrapper"]
    assert any(item["truncated"] for item in context["resources"])
    assert all(
        item["path"].startswith("styles/templates/research-document/")
        for item in context["resources"]
    )


def test_new_source_missing_adapter_is_an_error():
    """Deleting an explicitly saved adapter never silently resets author code."""
    resources = dict(templates.default_template_entries("Actual title"))
    resources.pop("styles/templates/research-document/markdown.typ")
    with pytest.raises(ValueError, match="missing"):
        templates.resolve_template(resources)


def test_configless_markdown_compiles_with_neutral_defaults_without_source_writes():
    """Missing configuration is a usable neutral fallback, not a missing-import failure."""
    pytest.importorskip("typst")
    if not shutil.which("pandoc") or not rendering._font_paths():
        pytest.skip("Actual PDF acceptance requires the existing compiler and font cache")
    entries = [("proposal.md", b"# Author title\n\nAuthor body.\n")]
    before = list(entries)
    result = rendering.render_proposal(entries)
    assert result.status == "ready", result.diagnostics
    assert result.pdf.startswith(b"%PDF-")
    assert b"research-document/markdown.typ" in result.typst
    assert entries == before


@pytest.mark.parametrize("template_id", ["research-document", "nsfc", "simple-paper", "acl"])
def test_actual_pdf_has_visible_metadata_and_no_added_heading_numbers(template_id, tmp_path):
    """Real adapters preserve authored labels and expose the actual metadata in PDF text."""
    pytest.importorskip("typst")
    if not shutil.which("pandoc") or not shutil.which("pdftotext") or not rendering._font_paths():
        pytest.skip("Actual PDF acceptance requires the existing compiler and font cache")
    resources = templates.template_resources(template_id)
    authors = None if template_id == "nsfc" else ["Author A", "作者乙"]
    resources["proposal-layout.json"] = (
        ProposalLayoutConfig(
            templateId=template_id,
            templateVersion=templates.template_item(template_id).version,
            parameters=TemplateParameters(title="ACTUAL_TITLE 标题", authors=authors),
        )
        .model_dump_json()
        .encode()
    )
    body = "# Research chapter\n\n## 一、Authored section\n\nNormal body paragraph.\n\n### 1.1 Authored subsection\n\nFinal prose.\n".encode()
    resources["proposal.md"] = body
    result = rendering.render_proposal(list(resources.items()))
    assert result.status == "ready", result.diagnostics
    assert resources["proposal.md"] == body
    pdf = tmp_path / "actual.pdf"
    pdf.write_bytes(result.pdf)
    text = subprocess.check_output(["pdftotext", str(pdf), "-"], text=True)
    compact = re.sub(r"\s+", "", text)
    assert "ACTUAL_TITLE标题" in compact
    if authors:
        assert "AuthorA" in compact and "作者乙" in compact
    assert "一、Authoredsection" in compact and "1.1Authoredsubsection" in compact
    assert not re.search(r"\d+\.\d+\.\d+\s+1\.1", text)
    assert not re.search(r"\d+\.\d+\s+一、", text)
    assert "请勿删除" not in text and "正文原则上不超过" not in text
