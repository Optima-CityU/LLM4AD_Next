"""Visible native finalization tools and immutable model-authored layout tests."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest
from fastapi import HTTPException

from app.services import paper_document, paper_final_render, paper_rendering, paper_service
from tests.services.test_paper_document_pipeline import _resources, _text_pdf
from tests.services.test_paper_rendering import render_store as render_store

ROOT = Path(__file__).resolve().parents[4]


@pytest.fixture
def bridge():
    """Load the real MCP registry without contacting a backend or model."""
    spec = importlib.util.spec_from_file_location(
        "final_render_stage_bridge_test", ROOT / "docker/paper-agent/stage_bridge.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.asyncio
async def test_visible_finalization_tools_are_in_the_actual_mcp_registry(bridge):
    """Expose context, compile and interactive confirmation in the existing bridge."""
    tools = {tool.name: tool for tool in await bridge.mcp.list_tools()}
    assert {"get_proposal_finalization", "render_final_document", "confirm_final_document"} <= tools.keys()


def test_template_cannot_duplicate_the_canonical_document_and_claim_ready():
    """Whole-body duplication must fail even when original text remains visible."""
    resources = dict(_resources("# Canonical heading\n\nA unique canonical paragraph must occur once.\n"))
    resources["styles/templates/nsfc/markdown.typ"] = (
        b'#let render-document(title: "", authors: (), body) = { body; body }'
    )
    result = paper_rendering.render_proposal(list(resources.items()))
    assert result.pdf is not None, result.diagnostics
    assert result.status == "failed", result.validation
    assert result.validation.counts["canonical_block_duplicated"] > 0


@pytest.mark.parametrize(
    "adapter, code",
    [
        ("#show: body => []", "canonical_block_missing"),
        ("#show: body => [#body #body]", "canonical_block_duplicated"),
        ("#show par: body => []", "missing_prose_fragment"),
    ],
)
def test_actual_model_adapter_cannot_hide_or_duplicate_body(adapter, code):
    """Compile actual adapter code and reject altered canonical content flow."""
    result = paper_rendering.render_proposal(
        _resources("# Canonical heading\n\nA unique canonical paragraph stays visible once.\n"),
        layout_adapter=adapter,
    )
    assert result.pdf is not None, result.diagnostics
    assert result.status == "failed"
    assert result.validation.counts[code] > 0


def test_model_adapter_actually_changes_presentation_after_base_rules():
    """Use real model-authored Typst while canonical AST text stays authoritative."""
    import pymupdf

    adapter = '#set text(size: 9pt, fill: rgb("#0033cc"))\n'
    entries = _resources("# Model layout\n\nUnique canonical prose remains untouched.\n")
    before = list(entries)
    result = paper_rendering.render_proposal(entries, layout_adapter=adapter)
    assert result.status == "ready", (result.diagnostics, result.validation)
    assert result.validation.status == "passed", result.validation
    assert result.layout_adapter == adapter
    assert result.typst.index(adapter.encode()) < result.typst.index(b"Unique canonical prose")
    assert result.validation.counts["canonical_blocks_expected"] == 2
    assert result.validation.counts["canonical_markers_observed"] == 4
    with pymupdf.open(stream=result.pdf, filetype="pdf") as document:
        assert any(
            span["color"] == 0x0033CC and abs(span["size"] - 9) < 0.01
            for block in document[0].get_text("dict")["blocks"]
            for line in block.get("lines", [])
            for span in line["spans"]
            if "Unique" in span["text"]
        )
    assert entries == before


@pytest.mark.parametrize(
    "adapter",
    [
        '#read("/source/proposal.md")',
        "#let leak = read",
        '#include "/source/proposal.md"',
        '#let hidden = eval("1")',
        "#let secret = sys.inputs",
        "#let builtin = std",
        '#metadata((llm4ad_block: "fake"))',
        "#let hidden = query(heading)",
        '#import "/source/proposal.md": body',
        '#import "@preview/x:1.0.0": body',
        "Copied manuscript paragraph.",
        '"Copied manuscript paragraph."',
        "#set text(size: 9pt) Extra manuscript body",
        '#set text(size: 9pt) #text("Extra body")',
        "#set text(size: 9pt)\n\x00",
        "#let broken = [",
        "/* unterminated",
        "// " + "界" * 11000,
    ],
)
def test_adapter_guard_rejects_io_dynamic_code_body_and_size(adapter):
    """Reject semantic escape paths before starting the offline compiler."""
    with pytest.raises(ValueError):
        paper_document.validate_layout_adapter(adapter)


def test_presentation_comments_strings_and_exact_template_import_are_allowed():
    """Do not mistake harmless font names/comments for executable reads."""
    adapter = """// read eval metadata are only a comment.
#import "/styles/templates/nsfc/markdown.typ": render-document
#let font_name = "read as a literal font name"
#set text(size: 10pt)
#show heading: it => block[#it.body]
"""
    assert paper_document.validate_layout_adapter(adapter, {"styles/templates/nsfc/markdown.typ"}) == adapter
    with pytest.raises(ValueError, match="selected template resource"):
        paper_document.validate_layout_adapter(adapter, {"styles/templates/acl/lib.typ"})


@pytest.mark.asyncio
async def test_real_tools_forward_exact_source_build_path_and_warning_ack(bridge, monkeypatch):
    """Use the real HTTP wrapper with an in-memory transport and no network."""
    calls = []
    for name, value in {
        "LLM4AD_STAGE_WORKSPACE_ID": "workspace-owned",
        "LLM4AD_STAGE_RUN_ID": "run-owned",
        "LLM4AD_STAGE_RUNTIME_TOKEN": "test-runtime-token-not-live",
        "LLM4AD_FINALIZATION_URL": "http://finalization.invalid/papers/runtime/finalization",
    }.items():
        monkeypatch.setenv(name, value)

    def receive(request):
        calls.append((json.loads(request.content), dict(request.headers)))
        return httpx.Response(200, json={"ok": True})

    original = httpx.AsyncClient

    def client(**kwargs):
        assert kwargs["trust_env"] is False
        return original(transport=httpx.MockTransport(receive), **kwargs)

    monkeypatch.setattr(bridge.httpx, "AsyncClient", client)
    source = str(uuid.uuid4())
    path = f"/workspace/.research/drafts/typesetting/{source}/layout.typ"
    await bridge.get_proposal_finalization()
    await bridge.render_final_document(source, "source-hash", adapter_path=path, layout_plan={"schema_version": 1})
    await bridge.confirm_final_document(source, "source-hash", "a" * 64, acknowledge_warnings=True)
    assert [call[0]["operation"] for call in calls] == ["context", "render", "confirm"]
    assert calls[1][0] == {
        "workspace_id": "workspace-owned",
        "run_id": "run-owned",
        "operation": "render",
        "source_version_id": source,
        "expected_source_hash": "source-hash",
        "adapter_path": path,
        "layout_plan": {"schema_version": 1},
    }
    assert calls[2][0]["build_id"] == "a" * 64 and calls[2][0]["acknowledge_warnings"] is True
    assert all(
        "approved" not in payload and headers["x-llm4ad-runtime-token"] == "test-runtime-token-not-live"
        for payload, headers in calls
    )


@pytest.fixture
def local_finalization(render_store, tmp_path, monkeypatch):
    """Seed only synthetic owned Markdown and the approved scratch directory."""
    db, user, workspace, sources, storage, _calls = render_store
    source = sources[1]
    root = tmp_path / "visible-workspace"
    resources = dict(paper_service._source_entries(source))
    for name, content in resources.items():
        target = root / "source" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    scratch = root / ".research/drafts/typesetting" / str(source.id) / "layout.typ"
    scratch.parent.mkdir(parents=True)
    scratch.write_text("#set text(size: 10pt)\n")
    monkeypatch.setattr(paper_service, "paper_workspace_root", lambda *_: root)
    return db, user, workspace, source, storage, root, scratch


def test_final_helper_reads_only_bound_scratch_and_keeps_legacy_markdown(local_finalization, monkeypatch):
    """Use the same single-Markdown fallback as the finalization context."""
    db, user, workspace, source, storage, root, scratch = local_finalization
    calls = []
    expected = SimpleNamespace(confirmation_required=True, confirmed=False)

    def render(*args, **kwargs):
        calls.append((args, kwargs))
        return expected

    monkeypatch.setattr(paper_rendering, "render_source_version", render)
    before = dict(storage.objects)
    result = paper_final_render.render_final_document(
        db,
        user,
        workspace.id,
        source.id,
        source.content_hash,
        adapter_path=f"/workspace/.research/drafts/typesetting/{source.id}/layout.typ",
    )
    assert result is expected
    assert calls[0][1]["entry_paths"] == ["proposal.md"]
    assert calls[0][1]["layout_adapter"] == scratch.read_text()
    assert calls[0][1]["register_export"] is False
    assert storage.objects == before
    assert (root / "source/proposal.md").read_bytes() == storage.objects[source.object_key]


@pytest.mark.parametrize(
    "rule",
    [
        '#show: render-document.with(title: "Repeated")',
        "#show: render-document",
        "#show: body => render-document(body)",
        "#show: template.render-document /* cover */ .with()",
    ],
)
def test_finalization_rejects_a_second_template_before_launch(local_finalization, monkeypatch, rule):
    """Preserve legacy identities while rejecting a new nested cover before compilation."""
    db, user, workspace, source, storage, _root, scratch = local_finalization
    before = dict(storage.objects)
    scratch.write_text(rule)
    assert rule in paper_document.complete_layout_adapter(None, rule)
    monkeypatch.setattr(
        paper_rendering, "render_source_version", lambda *_a, **_k: pytest.fail("second wrapper compiled")
    )
    with pytest.raises(HTTPException, match="document wrapper") as error:
        paper_final_render.render_final_document(
            db,
            user,
            workspace.id,
            source.id,
            source.content_hash,
            adapter_path=f"/workspace/.research/drafts/typesetting/{source.id}/layout.typ",
        )
    assert error.value.status_code == 422
    assert storage.objects == before


@pytest.mark.parametrize(
    "variant", ["foreign-source", "traversal", "symlink", "parent-symlink", "oversize", "invalid-utf8"]
)
def test_final_helper_rejects_unsafe_or_foreign_scratch(local_finalization, monkeypatch, variant):
    """Prevent any workspace escape before reading or compiling adapter code."""
    db, user, workspace, source, _storage, root, scratch = local_finalization
    path = f"/workspace/.research/drafts/typesetting/{source.id}/layout.typ"
    if variant == "foreign-source":
        path = f"/workspace/.research/drafts/typesetting/{uuid.uuid4()}/layout.typ"
    elif variant == "traversal":
        path = "/workspace/.research/drafts/typesetting/../layout.typ"
    elif variant == "symlink":
        scratch.unlink()
        scratch.symlink_to(root / "source/proposal.md")
    elif variant == "parent-symlink":
        scratch.unlink()
        scratch.parent.rmdir()
        scratch.parent.symlink_to(root / "source", target_is_directory=True)
    elif variant == "oversize":
        scratch.write_bytes(b"x" * (paper_document.MAX_LAYOUT_ADAPTER_BYTES + 1))
    else:
        scratch.write_bytes(b"\xff\xfe")
    monkeypatch.setattr(
        paper_rendering, "render_source_version", lambda *_a, **_k: pytest.fail("unsafe adapter compiled")
    )
    with pytest.raises(HTTPException) as failure:
        paper_final_render.render_final_document(
            db, user, workspace.id, source.id, source.content_hash, adapter_path=path
        )
    assert failure.value.status_code == 422


def test_final_helper_rejects_unsaved_markdown_before_and_after_compile(local_finalization, monkeypatch):
    """Never compile or confirm a scratch view different from the canonical source."""
    db, user, workspace, source, _storage, root, _scratch = local_finalization
    manuscript = root / "source/proposal.md"
    original = manuscript.read_bytes()
    manuscript.write_text("unsaved manuscript")
    with patch.object(paper_rendering, "render_source_version", side_effect=AssertionError("unsaved render")):
        with pytest.raises(HTTPException) as failure:
            paper_final_render.render_final_document(db, user, workspace.id, source.id, source.content_hash)
    assert failure.value.status_code == 409
    manuscript.write_bytes(original)

    def changed(*_args, **_kwargs):
        manuscript.write_text("changed while compiling")
        return SimpleNamespace()

    monkeypatch.setattr(paper_rendering, "render_source_version", changed)
    with pytest.raises(HTTPException) as failure:
        paper_final_render.render_final_document(db, user, workspace.id, source.id, source.content_hash)
    assert failure.value.status_code == 409


def test_actual_adapter_changes_cache_identity_and_survives_readback(render_store, monkeypatch):
    """Persist actual code and recompute GET identity from that saved adapter."""
    db, user, workspace, sources, storage, _calls = render_store
    source = sources[1]
    plan = paper_document.normalize_layout_plan(None)

    def build(_entries, entry_path, **kwargs):
        adapter = kwargs["layout_adapter"]
        return paper_rendering.RenderedProposal(
            "ready",
            entry_path,
            pdf=b"%PDF-derived",
            typst=b"= Derived",
            layout_plan=plan,
            layout_plan_hash=paper_document.layout_plan_hash(plan),
            layout_adapter=adapter,
            layout_adapter_hash=hashlib.sha256(
                paper_document.complete_layout_adapter(plan, adapter).encode()
            ).hexdigest(),
        )

    monkeypatch.setattr(paper_rendering, "render_proposal", build)
    first = paper_rendering.render_source_version(
        db, user, source.id, layout_adapter="#set text(size: 9pt)", register_export=False
    )
    read = paper_rendering.get_source_version_render(db, user, source.id)
    assert read.layout_adapter == "#set text(size: 9pt)"
    assert read.build_id == first.build_id and read.is_current_build is True
    second = paper_rendering.render_source_version(
        db, user, source.id, layout_adapter="#set text(size: 10pt)", register_export=False
    )
    assert second.build_id != first.build_id
    assert first.pdf_url != second.pdf_url
    prefix = paper_rendering._render_prefix(user.id, workspace.id, source)
    key = f"{prefix}/{second.build_id}/manifest.json"
    manifest = json.loads(storage.objects[key])
    manifest["layout_adapter"] = "#set text(size: 12pt)"
    storage.objects[key] = json.dumps(manifest).encode()
    assert paper_rendering._stored_render(storage, f"{prefix}/{second.build_id}") is None


@pytest.mark.parametrize("ids, expected_status", [(["A", "B"], "passed"), (["B", "A"], "failed")])
def test_image_boundary_marker_direction_does_not_disable_block_order(ids, expected_status):
    """Permit co-located image edges while retaining strict manuscript block order."""
    from app.services import paper_pdf_checks

    observed = [{"id": identity, "edge": edge} for identity in ids for edge in ("end", "start")]
    validation = paper_pdf_checks.validate_pdf(
        _text_pdf([[((30, 30), "Canonical content")]]),
        {
            "canonical_blocks_expected": ["A", "B"],
            "canonical_blocks_observed": observed,
        },
    )
    assert validation["status"] == expected_status
    if expected_status == "failed":
        assert validation["counts"]["canonical_block_order"] == 1
