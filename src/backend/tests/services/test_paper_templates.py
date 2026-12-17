"""Offline template catalog, immutable application and complete-render regressions."""

from __future__ import annotations

import copy
import hashlib
import io
import json
import shutil
import subprocess
import sys
import zipfile
from unittest.mock import patch

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlmodel import Session, create_engine, select

from app import models
from app.schemas.paper_templates import (
    ProposalLayoutConfig,
    TemplateApplyRequest,
    TemplateParameters,
)
from app.services import paper_rendering as rendering
from app.services import paper_revision_history as history
from app.services import paper_service
from app.services import paper_templates as templates


class MemoryStorage:
    """Keep exact source/history/export bytes without accessing any external store."""

    def __init__(self):
        """Initialize isolated objects and source read tracking."""
        self.objects = {}
        self.reads = []

    def upload(self, key, data, **_kwargs):
        """Store the uploaded immutable bytes."""
        self.objects[key] = data

    def download(self, key):
        """Track object reads before returning the existing bytes."""
        self.reads.append(key)
        return self.objects[key]

    def delete(self, key):
        """Remove an uncommitted object without touching other versions."""
        self.objects.pop(key, None)

    def iter_download(self, key):
        """Stream a previously persisted result."""
        yield self.objects[key]


@pytest.fixture
def template_store(tmp_path, monkeypatch):
    """Use actual source/history publication with disposable SQLite and object bytes."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'templates.sqlite'}", connect_args={"check_same_thread": False}
    )
    tables = [
        models.PaperWorkspace,
        models.PaperSourceVersion,
        models.PaperReview,
        models.PaperAgentRun,
        models.PaperEvaluationMetric,
        models.PaperBoundarySnapshot,
        models.PaperOptimizationTarget,
        models.PaperRevisionCandidate,
    ]
    models.PaperWorkspace.metadata.create_all(engine, tables=[model.__table__ for model in tables])
    storage = MemoryStorage()
    monkeypatch.setattr(paper_service, "_storage", lambda: storage)
    monkeypatch.setattr(paper_service.settings, "DOCKER_PROJECT_HOME", str(tmp_path))
    with Session(engine, expire_on_commit=False) as db:
        user = models.User(email="templates@example.com", hashed_password="unused")
        workspace = models.PaperWorkspace(
            user_id=user.id,
            title="Author proposal",
            mode="proposal",
            proposal_entry_path="proposal.md",
        )
        db.add(workspace)
        db.flush()
        source = paper_service._create_source_version(
            db,
            workspace,
            [
                ("proposal.md", b"# Exact author content\n\nOriginal wording."),
                (
                    templates._NSFC_STYLE,
                    b"// Author customization\n" + rendering._STYLE_PATH.read_bytes(),
                ),
            ],
            change_summary="Initial author source",
        )
        yield db, user, workspace, source, storage
    engine.dispose()


def apply(fixture, template_id="simple-paper", **kwargs):
    """Apply against the actual active immutable version observed in the fixture."""
    db, user, workspace, _initial, _storage = fixture
    source = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    request = TemplateApplyRequest(
        template_id=template_id,
        expected_source_version_id=source.id,
        expected_source_hash=source.content_hash,
        **kwargs,
    )
    return templates.apply_template(db, user, workspace.id, request)


def test_catalog_and_samples_are_static_verified_and_authenticated(template_store, monkeypatch):
    """Browse samples with no compiler, source writes, history capture or tool discovery."""
    from app.api.deps import get_current_user, get_db
    from app.api.llm4ad.paper_rendering import router

    db, user, _workspace, _source, storage = template_store
    before = dict(storage.objects)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/llm4ad")
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    monkeypatch.setattr(
        history, "capture_revision", lambda *_args, **_kwargs: pytest.fail("Unexpected history")
    )
    with (
        patch("subprocess.Popen", side_effect=AssertionError("Unexpected compiler")),
        TestClient(app) as client,
    ):
        response = client.get("/api/v1/llm4ad/papers/templates")
        assert response.status_code == 200
        items = response.json()["items"]
        assert {item["id"] for item in items} == set(templates._TEMPLATE_IDS)
        assert {item["id"] for item in items if item["category"] == "proposal"} == {
            "research-document",
            "nsfc",
        }
        assert response.json()["default_template_id"] == "research-document"
        assert {item["id"] for item in items if item["is_default"]} == {"research-document"}
        for item in items:
            assert item["style_paths"] and all(
                path.startswith("styles/") for path in item["style_paths"]
            )
            assert item["upstream_url"] and item["license"] and item["attribution"]
            pdf = client.get(item["sample_pdf_url"])
            png = client.get(item["sample_image_url"])
            assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF-")
            assert png.status_code == 200 and png.content.startswith(b"\x89PNG")
            assert pdf.headers["cache-control"] == "private, no-store"
        assert client.get("/api/v1/llm4ad/papers/templates/unknown/sample.pdf").status_code == 404
        app.dependency_overrides.pop(get_current_user)
        assert client.get("/api/v1/llm4ad/papers/templates").status_code == 401
        assert client.get(items[0]["sample_pdf_url"]).status_code == 401
    assert storage.objects == before


def test_apply_is_guarded_immutable_complete_and_idempotent(template_store):
    """A repeated selection keeps its revision, notices and customized compatibility style."""
    db, _user, workspace, parent, storage = template_store
    original = dict(paper_service._source_entries(parent))
    before = storage.objects[parent.object_key]
    with patch("subprocess.Popen", side_effect=AssertionError("Apply must not compile")):
        result = apply(
            template_store, parameters={"title": "高斯过程", "authors": ["Author A", "作者乙"]}
        )
        repeated = apply(
            template_store, parameters={"title": "高斯过程", "authors": ["Author A", "作者乙"]}
        )
    assert result.source_version.id != parent.id
    assert result.source_version.parent_version_id == parent.id
    assert repeated.source_version.id == result.source_version.id
    assert workspace.active_source_version_id == result.source_version.id
    source = db.get(models.PaperSourceVersion, result.source_version.id)
    resources = dict(paper_service._source_entries(source))
    assert resources["proposal.md"] == original["proposal.md"]
    assert resources[templates._NSFC_STYLE] == original[templates._NSFC_STYLE]
    config = json.loads(resources["proposal-layout.json"])
    assert config["schemaVersion"] == 1 and config["templateId"] == "simple-paper"
    assert config["parameters"]["authors"] == ["Author A", "作者乙"]
    assert set(templates.template_resources("simple-paper")) <= set(resources)
    assert b"MIT" in resources["styles/templates/simple-paper/LICENSE.txt"]
    assert storage.objects[parent.object_key] == before
    assert len(db.exec(select(models.PaperSourceVersion)).all()) == 2
    assert result.template.customized is False


def test_apply_ownership_and_stale_identity_precede_source_reads(template_store):
    """Reject foreign workspaces, a wrong hash and obsolete source IDs before reading objects."""
    db, user, workspace, source, storage = template_store
    request = TemplateApplyRequest(
        template_id="nsfc",
        expected_source_version_id=source.id,
        expected_source_hash=source.content_hash,
    )
    other = models.User(email="foreign@example.com", hashed_password="unused")
    storage.reads.clear()
    for actor, candidate, status in (
        (other, request, 404),
        (user, request.model_copy(update={"expected_source_hash": "obsolete"}), 409),
    ):
        with pytest.raises(HTTPException) as error:
            templates.apply_template(db, actor, workspace.id, candidate)
        assert error.value.status_code == status
        assert not storage.reads
    apply(template_store, "nsfc")
    storage.reads.clear()
    before = dict(storage.objects)
    with pytest.raises(HTTPException) as error:
        templates.apply_template(db, user, workspace.id, request)
    assert error.value.status_code == 409
    assert not storage.reads and storage.objects == before


def test_switch_back_preserves_customizations_and_reset_is_explicit(template_store):
    """Switching templates retains all previous local resources until explicit upstream reset."""
    db, _user, workspace, _source, _storage = template_store
    applied = apply(template_store)
    source = db.get(models.PaperSourceVersion, applied.source_version.id)
    resources = dict(paper_service._source_entries(source))
    path = "styles/templates/simple-paper/simplepaper.typ"
    customized = b"// Local author customization\n" + resources[path]
    resources[path] = customized
    edited = paper_service._create_source_version(
        db, workspace, list(resources.items()), parent=source, change_summary="Customize layout"
    )
    apply(template_store, "nsfc")
    switched = apply(template_store)
    current = db.get(models.PaperSourceVersion, switched.source_version.id)
    assert dict(paper_service._source_entries(current))[path] == customized
    assert switched.template.customized is True
    reset = apply(template_store, reset_customizations=True)
    reset_source = db.get(models.PaperSourceVersion, reset.source_version.id)
    assert (
        dict(paper_service._source_entries(reset_source))[path]
        == templates.template_resources("simple-paper")[path]
    )
    assert reset.template.customized is False
    assert dict(paper_service._source_entries(edited))[path] == customized


def test_source_download_and_history_restore_retain_notices_and_config(template_store):
    """Source archives and complete revision restore carry exact implementation provenance."""
    db, user, workspace, _initial, _storage = template_store
    selected = apply(template_store)
    selected_id = selected.source_version.id
    selected_source = db.get(models.PaperSourceVersion, selected_id)
    selected_bytes = dict(paper_service._source_entries(selected_source))
    revision = history.capture_revision(
        db, workspace, origin="manual", summary="Selected layout", commit=True
    )
    archive_bytes, filename = paper_service.download_source_version(db, user, selected_id)
    assert filename == "paper-source.zip"
    with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
        assert (
            archive.read("styles/templates/simple-paper/LICENSE.txt")
            == selected_bytes["styles/templates/simple-paper/LICENSE.txt"]
        )
        assert b"2e72c65032ef8ab19bc24fdd0cdb182f8cec27a7" in archive.read(
            "styles/templates/simple-paper/metadata.json"
        )
    apply(template_store, "nsfc")
    from app.schemas.paper_revision_history import PaperHistoryRestoreRequest

    restored = history.restore_revision(
        db,
        user,
        workspace.id,
        revision.id,
        PaperHistoryRestoreRequest(expected_state_hash=history.current_state_hash(db, workspace)),
    )
    assert restored is not None
    current = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    assert dict(paper_service._source_entries(current)) == selected_bytes


@pytest.mark.parametrize(
    "parameters", [{"title": 5}, {"authors": "Name"}, {"unknown": "x"}, {"authors": [5]}]
)
def test_metadata_schema_rejects_unsupported_parameters(parameters):
    """Config and apply metadata reject coercion, executable fields and unknown properties."""
    with pytest.raises(ValidationError):
        TemplateParameters.model_validate(parameters)


@pytest.mark.parametrize(
    "template_id,parameters",
    [
        ("../secret", {}),
        ("unknown", {}),
        ("nsfc", {"authors": ["A"]}),
        ("simple-paper", {"authors": [" "]}),
    ],
)
def test_invalid_apply_is_nonmutating(template_store, template_id, parameters):
    """Unsupported IDs and per-template metadata never publish partial source revisions."""
    _db, _user, workspace, parent, storage = template_store
    before = dict(storage.objects)
    with pytest.raises(HTTPException) as error:
        apply(template_store, template_id, parameters=parameters)
    assert error.value.status_code == 422
    assert workspace.active_source_version_id == parent.id and storage.objects == before


def test_unverified_catalog_entry_is_not_published(monkeypatch):
    """A real-looking card and sample do not bypass the offline acceptance gate."""
    original = templates._metadata
    monkeypatch.setattr(
        templates, "_metadata", lambda template_id: {**original(template_id), "verified": False}
    )
    assert [item.id for item in templates.template_catalog().items] == ["nsfc"]
    with pytest.raises(HTTPException):
        templates.template_sample("simple-paper", "pdf")


@pytest.mark.parametrize(
    "asset",
    [
        "simplepaper.typ",
        "upstream/simplepaper.typ",
        "LICENSE.txt",
        "sample.pdf",
        "sample.png",
        "validation.json",
    ],
)
def test_changed_verified_assets_cannot_be_browsed_or_applied(
    template_store, tmp_path, monkeypatch, asset
):
    """Reject bundles that no longer match the implementation accepted offline."""
    catalog = tmp_path / "catalog"
    shutil.copytree(templates._CATALOG_ROOT, catalog)
    monkeypatch.setattr(templates, "_CATALOG_ROOT", catalog)
    assert templates.template_item("simple-paper").id == "simple-paper"
    changed = catalog / "simple-paper" / asset
    changed.write_bytes(changed.read_bytes() + b"\nchanged after acceptance\n")
    assert {item.id for item in templates.template_catalog().items} == set(
        templates._TEMPLATE_IDS
    ) - {"simple-paper"}
    with pytest.raises(HTTPException) as sample_error:
        templates.template_sample("simple-paper", "pdf")
    assert sample_error.value.status_code == 404
    _db, _user, workspace, parent, storage = template_store
    before = dict(storage.objects)
    storage.reads.clear()
    with pytest.raises(HTTPException) as apply_error:
        apply(template_store)
    assert apply_error.value.status_code == 422
    assert workspace.active_source_version_id == parent.id and storage.objects == before
    assert not storage.reads


def test_unsafe_or_missing_template_resource_never_starts_a_worker(monkeypatch):
    """Missing dependencies and traversal are errors before invoking the compiler."""
    metadata = templates._metadata("simple-paper")
    original = templates._metadata
    monkeypatch.setattr(
        templates,
        "_metadata",
        lambda template_id: (
            {**metadata, "style_paths": [*metadata["style_paths"], "../secret.typ"]}
            if template_id == "simple-paper"
            else original(template_id)
        ),
    )
    with patch("subprocess.Popen", side_effect=AssertionError("Unexpected compiler")):
        with pytest.raises((HTTPException, ValueError)):
            templates.template_resources("simple-paper")
    monkeypatch.setattr(templates, "_metadata", original)
    config = ProposalLayoutConfig(templateId="simple-paper", templateVersion="pinned")
    result = rendering.render_proposal(
        [
            ("proposal.md", b"# Original"),
            ("proposal-layout.json", config.model_dump_json().encode()),
        ]
    )
    assert result.status == "failed" and result.pdf is None
    assert "missing" in result.diagnostics[0].message.lower()


def test_catalog_dependency_change_invalidates_fingerprint(tmp_path, monkeypatch):
    """Every transitive bundled resource participates, not just the public entry point."""
    monkeypatch.setattr(templates, "_CATALOG_ROOT", tmp_path)
    (tmp_path / "dependency.typ").write_bytes(b"one")
    first = templates.catalog_fingerprint()
    (tmp_path / "dependency.typ").write_bytes(b"two")
    assert templates.catalog_fingerprint() != first


def test_full_template_compiles_literal_metadata_chinese_math_images_tables_and_references():
    """Run actual Pandoc and the isolated complete upstream implementation offline."""
    if sys.platform != "linux" or not shutil.which("pandoc") or not rendering._font_paths():
        pytest.skip("Real template acceptance requires Linux, Pandoc and bundled fonts")
    pytest.importorskip("typst")
    resources = templates.template_resources("simple-paper")
    config = ProposalLayoutConfig(
        templateId="simple-paper",
        templateVersion=templates.template_item("simple-paper").version,
        parameters=TemplateParameters(
            title='Title "] #read("/etc/passwd") 高斯过程', authors=["甲", "Author B"]
        ),
    )
    resources.update(
        {
            "proposal-layout.json": config.model_dump_json().encode(),
            "proposal.md": "# 研究背景\n\n高斯过程 $f \\sim \\mathcal{GP}(0,k)$。\n\n| A | B |\n|---|---|\n| α | β |\n\n![形状](shape.svg)\n\nCitation [@checked].".encode(),
            "shape.svg": b'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
            "references.bib": b"@article{checked, author={A. Author}, title={A real fixture}, journal={Journal}, year={2024}}",
        }
    )
    before = copy.deepcopy(resources)
    result = rendering.render_proposal(list(resources.items()))
    assert result.status == "ready", result.diagnostics
    assert (
        result.pdf.startswith(b"%PDF-")
        and b"/styles/templates/simple-paper/markdown.typ" in result.typst
    )
    assert b"#show: render-document.with(" in result.typst and b'"Author B",' in result.typst
    assert b"show: project.with(" in resources["styles/templates/simple-paper/markdown.typ"]
    assert result.typst.count(b'#bibliography("/references.bib")') == 1
    assert not any("unknown font family" in item.message for item in result.diagnostics)
    assert resources == before


@pytest.mark.parametrize(
    ("template_id", "style_name"),
    [("icml", "icml2024.typ"), ("research-document", "research-document.typ")],
)
@pytest.mark.parametrize("custom", [None, "changed", "additional"])
def test_previous_stock_bundle_refreshes_only_on_explicit_save(
    template_store, monkeypatch, custom, template_id, style_name
):
    """Keep every author modification and the immutable previous selection."""
    db, user, workspace, parent, storage = template_store
    previous = templates.template_resources(template_id)
    prefix = f"styles/templates/{template_id}/"
    style = prefix + style_name
    metadata_path = prefix + "metadata.json"
    previous[style] += b"\n// Earlier distribution\n"
    metadata = json.loads(previous[metadata_path])
    metadata["version"] = "previous"
    previous[metadata_path] = json.dumps(metadata).encode()
    digest = hashlib.sha256()
    for path, data in sorted(previous.items()):
        digest.update(path.removeprefix(prefix).encode() + b"\0" + hashlib.sha256(data).digest())
    monkeypatch.setattr(
        templates, "_PREVIOUS_STOCK", {template_id: digest.hexdigest()}, raising=False
    )
    if custom == "changed":
        previous[style] += b" "
    if custom == "additional":
        previous[prefix + "author.typ"] = b"// Author layout\n"
    original = dict(paper_service._source_entries(parent))
    original.update(previous)
    original["proposal-layout.json"] = (
        ProposalLayoutConfig(
            templateId=template_id,
            templateVersion="previous",
            parameters=TemplateParameters(title="Authored"),
        )
        .model_dump_json()
        .encode()
    )
    previous_source = paper_service._create_source_version(
        db, workspace, list(original.items()), parent=parent, change_summary="Previous layout"
    )
    before = dict(storage.objects)
    resolved = templates.get_source_template(db, user, previous_source.id)
    assert resolved.version == "previous" and resolved.customized is bool(custom)
    assert storage.objects == before
    assert resolved.upgrade_available is (not custom and template_id == "research-document")
    selected = apply(
        template_store, template_id, parameters={"title": "Authored"} if custom else {}
    )
    assert (
        templates.get_source_template(db, user, selected.source_version.id).parameters.title
        == "Authored"
    )
    updated = db.get(models.PaperSourceVersion, selected.source_version.id)
    files = dict(paper_service._source_entries(updated))
    expected = previous if custom else templates.template_resources(template_id)
    assert all(files[name] == data for name, data in expected.items())
    assert selected.template.version == (
        "previous" if custom else templates.template_item(template_id).version
    )
    assert files["proposal.md"] == original["proposal.md"]
    assert dict(paper_service._source_entries(previous_source)) == original


@pytest.mark.parametrize("template_id", ["acl", "ieee", "icml", "iclr", "neurips"])
def test_conference_apply_preserves_complete_sources_notices_and_author_edits(
    template_store, template_id
):
    """A conference layout can be edited and restored without rewriting the author's text."""
    db, user, workspace, parent, storage = template_store
    original = dict(paper_service._source_entries(parent))
    selected = apply(
        template_store, template_id, parameters={"title": "Author title", "authors": ["Author A"]}
    )
    source = db.get(models.PaperSourceVersion, selected.source_version.id)
    entries = dict(paper_service._source_entries(source))
    assert entries["proposal.md"] == original["proposal.md"]
    assert entries[templates._NSFC_STYLE] == original[templates._NSFC_STYLE]
    assert all(
        entries[path] == data for path, data in templates.template_resources(template_id).items()
    )
    metadata = templates._metadata(template_id)
    assert selected.template.category == "academic"
    entry = f"styles/templates/{template_id}/{metadata['entry_path']}"
    for path in (
        entry,
        f"styles/templates/{template_id}/typst.toml",
        f"styles/templates/{template_id}/upstream/LICENSE",
    ):
        if path not in entries:
            continue
        text = paper_service.get_source_file(db, user, source.id, path)
        assert text.content == entries[path].decode()
    customized = entries[entry] + b"\n// Author's saved layout change\n"
    edited = paper_service.update_source_file(
        db,
        user,
        source.id,
        paper_service.schemas.PaperSourceFileUpdateRequest(path=entry, content=customized.decode()),
    )
    assert dict(paper_service._source_entries(edited))[entry] == customized
    apply(template_store, "nsfc")
    switched = apply(template_store, template_id)
    current = db.get(models.PaperSourceVersion, switched.source_version.id)
    assert dict(paper_service._source_entries(current))[entry] == customized
    assert switched.template.customized is True
    archive, _filename = paper_service.download_source_version(db, user, current.id)
    with zipfile.ZipFile(io.BytesIO(archive)) as package:
        assert package.read(entry) == customized
        assert (
            package.read(f"styles/templates/{template_id}/LICENSE.txt")
            == entries[f"styles/templates/{template_id}/LICENSE.txt"]
        )
    assert storage.objects[parent.object_key]
    assert dict(paper_service._source_entries(source))[entry] != customized


@pytest.mark.parametrize("template_id", ["acl", "ieee", "icml", "iclr", "neurips"])
@pytest.mark.parametrize("authors", [[], ["Author A", "作者乙"]])
def test_conference_markdown_uses_complete_local_template_and_literal_metadata(
    template_id, authors
):
    """Actual offline rendering handles absent authors, correct venue APIs and one bibliography."""
    if sys.platform != "linux" or not shutil.which("pandoc") or not rendering._font_paths():
        pytest.skip("Real conference acceptance requires Linux, Pandoc and bundled fonts")
    pytest.importorskip("typst")
    resources = templates.template_resources(template_id)
    config = ProposalLayoutConfig(
        templateId=template_id,
        templateVersion=templates.template_item(template_id).version,
        parameters=TemplateParameters(
            title='Literal "] #read("/etc/passwd") 中英标题', authors=authors
        ),
    )
    resources.update(
        {
            "proposal-layout.json": config.model_dump_json().encode(),
            "proposal.md": "# 研究问题\n\n中文正文 $x^2 + \\alpha$.\n\n| Method | Score |\n|---|---|\n| Reference | 1 |\n\n![Figure](shape.svg)\n\nCitation [@checked].".encode(),
            "shape.svg": b'<svg xmlns="http://www.w3.org/2000/svg" width="30" height="10"><rect width="30" height="10"/></svg>',
            "references.bib": b"@article{checked, author={A. Author}, title={Verified reference}, journal={Journal}, year={2024}}",
        }
    )
    before = copy.deepcopy(resources)
    result = rendering.render_proposal(list(resources.items()))
    assert result.status == "ready", result.diagnostics
    assert result.pdf.startswith(b"%PDF-")
    assert f"/styles/templates/{template_id}/".encode() in result.typst
    assert b'\\"/etc/passwd\\"' in result.typst
    assert result.typst.count(b'#bibliography("/references.bib")') == 1
    pdf = pytest.importorskip("pymupdf")
    with pdf.open(stream=result.pdf, filetype="pdf") as proof:
        assert "abstract" not in proof[0].get_text().casefold()
    if template_id in {"icml", "iclr", "neurips"}:
        with pdf.open(templates._CATALOG_ROOT / template_id / "sample.pdf") as sample:
            assert "abstract" in sample[0].get_text().casefold()
    assert not any("unknown font family" in item.message for item in result.diagnostics)
    assert resources == before


@pytest.mark.parametrize("template_id", ["acl", "ieee", "icml", "iclr", "neurips"])
def test_changed_conference_dependency_hides_only_its_own_catalog_entry(
    tmp_path, monkeypatch, template_id
):
    """Changed upstream or transitive code cannot be advertised with an old acceptance report."""
    catalog = tmp_path / "catalog"
    shutil.copytree(templates._CATALOG_ROOT, catalog)
    monkeypatch.setattr(templates, "_CATALOG_ROOT", catalog)
    item = templates.template_item(template_id)
    original = templates._metadata(template_id)
    dependency = next(
        (
            name
            for name in original["style_paths"]
            if name.startswith("vendor/") and name.endswith(".typ")
        ),
        original["entry_path"],
    )
    path = catalog / template_id / dependency
    path.write_bytes(path.read_bytes() + b"\n// Changed after acceptance\n")
    assert {candidate.id for candidate in templates.template_catalog().items} == set(
        templates._TEMPLATE_IDS
    ) - {item.id}
    with pytest.raises(HTTPException) as error:
        templates.template_sample(template_id, "pdf")
    assert error.value.status_code == 404


def test_template_apply_api_returns_exact_new_revision_without_compiling(template_store):
    """Authenticated application returns the observed saved identity for explicit rendering."""
    from app.api.deps import get_current_user, get_db
    from app.api.llm4ad.paper_rendering import router

    db, user, workspace, source, storage = template_store
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/llm4ad")
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    body = {
        "template_id": "simple-paper",
        "expected_source_version_id": str(source.id),
        "expected_source_hash": source.content_hash,
        "parameters": {"title": "Actual title", "authors": ["Author"]},
    }
    with (
        patch("subprocess.Popen", side_effect=AssertionError("Apply must not compile")),
        TestClient(app) as client,
    ):
        response = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template", json=body
        )
        assert response.status_code == 200, response.text
        saved = response.json()["source_version"]
        assert saved["id"] != str(source.id) and saved["content_hash"] != source.content_hash
        assert response.json()["template"]["id"] == "simple-paper"
        assert not any("/renders/" in key for key in storage.objects)
        conflict = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template", json=body
        )
        assert conflict.status_code == 409
        body.update(
            expected_source_version_id=saved["id"], expected_source_hash=saved["content_hash"]
        )
        invalid = client.post(
            f"/api/v1/llm4ad/papers/workspaces/{workspace.id}/template",
            json={**body, "parameters": {"import_path": "/etc/passwd"}},
        )
        assert invalid.status_code == 422


def test_template_config_and_style_revisions_have_distinct_builds_and_preserve_old_pdf(
    template_store, monkeypatch
):
    """Explicit builds track exact saved metadata; reads and failures keep older artifacts intact."""
    db, user, workspace, _initial, storage = template_store
    calls = []

    def build(_entries, entry_path, **_kwargs):
        """Return controlled output while recording only explicit compiler requests."""
        calls.append(entry_path)
        return rendering.RenderedProposal(
            "ready", entry_path, typst=b"generated", pdf=b"%PDF-fixture"
        )

    monkeypatch.setattr(rendering, "render_proposal", build)
    monkeypatch.setattr(rendering, "_converter_version", lambda: "test-converter")
    compatibility = apply(template_store, "nsfc")
    first = rendering.render_source_version(db, user, compatibility.source_version.id)
    selected = apply(template_store, parameters={"title": "First title", "authors": ["A"]})
    assert rendering.get_source_version_render(db, user, selected.source_version.id) is None
    second = rendering.render_source_version(db, user, selected.source_version.id)
    assert (
        second.template_id == "simple-paper"
        and second.template_version == selected.template.version
    )
    assert second.resolved_template.parameters.title == "First title"
    assert second.template_customized is False and first.template_customized is True
    changed = apply(template_store, parameters={"title": "Changed title", "authors": ["A"]})
    third = rendering.render_source_version(db, user, changed.source_version.id)
    assert len({first.pdf_url, second.pdf_url, third.pdf_url}) == 3
    source = db.get(models.PaperSourceVersion, changed.source_version.id)
    resources = dict(paper_service._source_entries(source))
    resources["styles/templates/simple-paper/simplepaper.typ"] += b"\n// Author changed layout\n"
    edited = paper_service._create_source_version(
        db, workspace, list(resources.items()), parent=source, change_summary="Edited template"
    )
    fourth = rendering.render_source_version(db, user, edited.id)
    assert fourth.pdf_url != third.pdf_url and fourth.template_customized is True
    assert len(calls) == 4
    objects_before = dict(storage.objects)
    monkeypatch.setattr(
        rendering, "render_proposal", lambda *_args, **_kwargs: pytest.fail("GET must not compile")
    )
    monkeypatch.setattr(
        history, "capture_revision", lambda *_args, **_kwargs: pytest.fail("GET must not capture")
    )
    assert rendering.get_source_version_render(db, user, edited.id) == fourth
    assert storage.objects == objects_before
    monkeypatch.setattr(rendering, "_renderer_fingerprint", lambda *_args: "next-build")
    monkeypatch.setattr(
        rendering,
        "render_proposal",
        lambda _entries, entry, **_kwargs: rendering.RenderedProposal(
            "failed", entry, typst=b"broken layout"
        ),
    )
    failed = rendering.render_source_version(db, user, edited.id)
    assert failed.status == "failed" and failed.pdf_url is None
    assert failed.template_customized is True
    assert rendering.get_source_version_render(db, user, edited.id) == failed
    content, mime = rendering.rendered_source_file(
        db, user, edited.id, fourth.pdf_url.rsplit("/", 1)[-1]
    )
    assert b"".join(content) == b"%PDF-fixture" and mime == "application/pdf"
    assert all(
        storage.objects[key] == value
        for key, value in objects_before.items()
        if not key.endswith(
            "/selections/" + rendering._selection_hash(["proposal.md"]) + "/manifest.json"
        )
    )


def test_legacy_typst_ignores_markdown_layout_config_and_reports_legacy():
    """Legacy sources keep their own imports rather than being silently converted."""
    template = templates.resolve_template(
        {"proposal-layout.json": b"invalid legacy-irrelevant config"}, legacy=True
    )
    assert template.id == "legacy-typst" and template.legacy is True
    assert template.config_path is None and template.style_paths == []


def test_missing_fonts_and_invalid_config_fail_without_worker(monkeypatch):
    """Configuration and offline prerequisites fail clearly without launching tools."""
    monkeypatch.setattr(rendering, "_font_paths", lambda: [])
    with patch("subprocess.Popen", side_effect=AssertionError("Unexpected worker")):
        missing = rendering.render_proposal([("proposal.md", b"# Text")])
        invalid = rendering.render_proposal(
            [("proposal.md", b"# Text"), ("proposal-layout.json", b'{"schemaVersion":2}')]
        )
    assert missing.status == "failed" and "fonts" in missing.diagnostics[0].message.lower()
    assert invalid.status == "failed" and "validation" in invalid.diagnostics[0].message.lower()


def test_partial_font_cache_is_rejected_before_worker(tmp_path, monkeypatch):
    """A directory with incomplete pinned fonts must not silently render fallback glyphs."""
    resources = templates.template_resources("simple-paper")
    resources["proposal.md"] = "# 中文\n真实作者文本".encode()
    resources["proposal-layout.json"] = (
        ProposalLayoutConfig(
            templateId="simple-paper",
            templateVersion=templates.template_item("simple-paper").version,
        )
        .model_dump_json()
        .encode()
    )
    (tmp_path / "unrelated.ttf").write_bytes(b"not an accepted font")
    monkeypatch.setattr(rendering, "_font_paths", lambda: [tmp_path])
    with patch("subprocess.Popen", side_effect=AssertionError("Unexpected worker")):
        result = rendering.render_proposal(list(resources.items()))
    assert result.status == "failed" and result.pdf is None
    assert "pinned digest" in result.diagnostics[0].message


def test_runtime_font_changes_invalidate_renderer_identity(tmp_path):
    """An explicit build hashes actual runtime bytes rather than caching only folder names."""
    path = tmp_path / "runtime-font.otf"
    path.write_bytes(b"before")
    first = rendering._renderer_fingerprint("converter", (str(tmp_path),), "catalog")
    path.write_bytes(b"after")
    assert rendering._renderer_fingerprint("converter", (str(tmp_path),), "catalog") != first


def test_apply_rejects_native_typst_without_mutation(template_store):
    """Native Typst proposals retain their imports and never receive ignored layout config."""
    db, _user, workspace, parent, storage = template_store
    workspace.proposal_entry_path = "native.typ"
    source = paper_service._create_source_version(
        db,
        workspace,
        [("native.typ", b"= Original native Typst\nAuthor words.")],
        parent=parent,
        change_summary="Native source fixture",
    )
    before = dict(storage.objects)
    with patch("subprocess.Popen", side_effect=AssertionError("Unexpected worker")):
        with pytest.raises(HTTPException) as error:
            apply(template_store)
    assert error.value.status_code == 422 and "native Typst" in error.value.detail
    assert storage.objects == before and workspace.active_source_version_id == source.id
    assert "proposal-layout.json" not in dict(paper_service._source_entries(source))


def _legacy_nsfc_resources(stock_version):
    """Recreate a packaged NSFC copy from before the Markdown adapters existed."""
    stock = (templates._CATALOG_ROOT / "nsfc" / "stock" / f"v{stock_version}.typ").read_bytes()
    digest = hashlib.sha256(stock).hexdigest()
    resources = templates.template_resources("nsfc")
    resources[templates._NSFC_STYLE] = stock
    resources["styles/templates/nsfc/metadata.json"] = json.dumps(
        {"id": "nsfc", "version": stock_version, "existing_style_sha256": digest}
    ).encode()
    resources["styles/templates/nsfc/provenance.json"] = json.dumps(
        {"template_id": "nsfc", "bundled_sha256": digest}
    ).encode()
    for name in ("markdown.typ", "layout-plan.json"):
        resources.pop(f"styles/templates/nsfc/{name}")
    return resources


@pytest.mark.parametrize("stock_version", ["1", "2"])
@pytest.mark.parametrize(
    "active_id,explicit_upgrade",
    [("research-document", False), ("nsfc", False), ("nsfc", True)],
    ids=["switch-to-nsfc", "save-current-nsfc", "compatibility-upgrade"],
)
def test_apply_nsfc_upgrades_recognized_stock_once(
    template_store, stock_version, active_id, explicit_upgrade
):
    """Publish matching style, metadata and provenance on the first guarded save."""
    db, user, workspace, parent, storage = template_store
    resources = dict(paper_service._source_entries(parent))
    resources.update(_legacy_nsfc_resources(stock_version))
    switching = active_id != "nsfc"
    if switching:
        resources.update(templates.template_resources(active_id))
    resources["proposal-layout.json"] = (
        ProposalLayoutConfig(
            templateId=active_id,
            templateVersion=(
                templates.template_item(active_id).version if switching else stock_version
            ),
            parameters=TemplateParameters(
                title="Saved actual title",
                layout_language="zh",
                authors=["A"] if switching else None,
            ),
        )
        .model_dump_json()
        .encode()
    )
    saved = paper_service._create_source_version(
        db,
        workspace,
        list(resources.items()),
        parent=parent,
        change_summary="Recognized stock fixture",
    )
    old_objects = dict(storage.objects)
    previous = templates.get_source_template(db, user, saved.id)
    assert previous.id == active_id
    if not switching:
        assert previous.version == stock_version and not previous.customized
        assert previous.upgrade_available and previous.upgrade_to_version == "3"
        assert templates._NSFC_STYLE not in templates.template_render_resources(previous, resources)
    assert storage.objects == old_objects and workspace.active_source_version_id == saved.id

    params = {"parameters": {"title": "New title"}} if switching else {}
    upgraded = apply(template_store, "nsfc", upgrade_compatibility_style=explicit_upgrade, **params)
    current = db.get(models.PaperSourceVersion, upgraded.source_version.id)
    after = dict(paper_service._source_entries(current))
    packaged = templates.template_resources("nsfc")
    assert upgraded.template.version == templates.template_item("nsfc").version == "3"
    assert upgraded.template.customized is False
    assert (
        current.parent_version_id == saved.id and current.id == workspace.active_source_version_id
    )
    assert after == {**resources, **packaged, "proposal-layout.json": after["proposal-layout.json"]}
    assert "请勿删除" not in after[templates._NSFC_STYLE].decode()
    resolved = templates.get_source_template(db, user, current.id)
    assert resolved.id == "nsfc" and resolved.version == upgraded.template.version
    assert not resolved.upgrade_available and not resolved.customized
    assert resolved.style_hash == hashlib.sha256(packaged[templates._NSFC_STYLE]).hexdigest()
    assert resolved.parameters == TemplateParameters(
        title="New title" if switching else "Saved actual title", layout_language="zh"
    )
    assert json.loads(after["proposal-layout.json"])["templateVersion"] == resolved.version
    assert apply(template_store, "nsfc", **params).source_version.id == current.id
    assert len(db.exec(select(models.PaperSourceVersion)).all()) == 3
    assert templates.get_source_template(db, user, saved.id) == previous
    assert all(storage.objects[key] == data for key, data in old_objects.items())


def test_stock_upgrade_keeps_local_adapters_and_only_changes_explicit_parameters(template_store):
    """Upgrading a known style must not reset the author's other layout resources."""
    db, user, workspace, parent, _storage = template_store
    resources = dict(paper_service._source_entries(parent))
    resources.update(_legacy_nsfc_resources("2"))
    local = {
        "styles/templates/nsfc/markdown.typ": b"// Custom Markdown wrapper\n",
        "styles/templates/nsfc/layout-plan.json": b'{"schema_version":1,"local":true}',
        "styles/templates/nsfc/local.typ": b"#let gap = 2pt\n",
        "notes.md": b"Unchanged author notes\r\n",
    }
    resources.update(local)
    resources["proposal-layout.json"] = (
        ProposalLayoutConfig(
            templateId="nsfc",
            templateVersion="2",
            parameters=TemplateParameters(title="Keep me", layout_language="en"),
        )
        .model_dump_json()
        .encode()
    )
    paper_service._create_source_version(
        db, workspace, list(resources.items()), parent=parent, change_summary="Local adapters"
    )
    result = apply(template_store, "nsfc", parameters={"layout_language": None})
    current = db.get(models.PaperSourceVersion, result.source_version.id)
    saved = dict(paper_service._source_entries(current))
    assert (
        saved[templates._NSFC_STYLE] == templates.template_resources("nsfc")[templates._NSFC_STYLE]
    )
    assert all(saved[path] == data for path, data in local.items())
    resolved = templates.get_source_template(db, user, current.id)
    assert result.template.version == resolved.version == "3"
    assert result.template.customized and resolved.customized and not resolved.upgrade_available
    assert resolved.parameters == TemplateParameters(title="Keep me")


@pytest.mark.parametrize("configured", [False, True], ids=["no-config", "inactive"])
def test_modified_nsfc_stock_is_never_upgraded_by_version_or_provenance(template_store, configured):
    """Even a one-byte edit overrides old stock claims in project metadata."""
    db, user, workspace, parent, storage = template_store
    local = _legacy_nsfc_resources("2")
    local[templates._NSFC_STYLE] += b"\n"
    resources = dict(paper_service._source_entries(parent))
    if configured:
        resources.update(templates.default_template_entries("Original title"))
    resources.update(local)
    paper_service._create_source_version(
        db, workspace, list(resources.items()), parent=parent, change_summary="Modified stock"
    )
    result = apply(template_store, "nsfc")
    current = db.get(models.PaperSourceVersion, result.source_version.id)
    saved = dict(paper_service._source_entries(current))
    assert all(saved[path] == data for path, data in local.items())
    resolved = templates.get_source_template(db, user, current.id)
    assert resolved.version == result.template.version == ("2" if configured else "source")
    assert result.template.customized and resolved.customized and not resolved.upgrade_available
    assert resolved.parameters.title == ("Original title" if configured else None)
    before = dict(storage.objects)
    with pytest.raises(HTTPException) as error:
        apply(template_store, "nsfc", upgrade_compatibility_style=True, reset_customizations=True)
    assert error.value.status_code == 409
    assert workspace.active_source_version_id == current.id and storage.objects == before


def test_mismatched_nsfc_package_cannot_publish_a_stock_upgrade(
    template_store, monkeypatch, tmp_path
):
    """Refuse to publish a style with a different digest from its packaged metadata."""
    db, _user, workspace, parent, storage = template_store
    resources = dict(paper_service._source_entries(parent))
    resources.update(_legacy_nsfc_resources("1"))
    source = paper_service._create_source_version(
        db, workspace, list(resources.items()), parent=parent, change_summary="Legacy source"
    )
    before = dict(storage.objects)
    (tmp_path / "nsfc-proposal.typ").write_bytes(b"// Wrong bundled file\n")
    monkeypatch.setattr(templates, "_TEMPLATE_ROOT", tmp_path)
    with pytest.raises(HTTPException) as error:
        apply(template_store, "nsfc")
    assert error.value.status_code == 422
    assert workspace.active_source_version_id == source.id and storage.objects == before


def test_first_nsfc_save_removes_legacy_instructions_only_from_the_new_pdf(template_store):
    """Render both immutable versions after selecting an inactive compatibility style."""
    if not shutil.which("pandoc") or not shutil.which("pdftotext") or not rendering._font_paths():
        pytest.skip("Real PDF text checks require Pandoc, pdftotext and bundled fonts")
    pytest.importorskip("typst")
    db, user, workspace, parent, storage = template_store
    resources = dict(paper_service._source_entries(parent))
    old_style = (templates._CATALOG_ROOT / "nsfc" / "stock" / "v2.typ").read_bytes()
    resources[templates._NSFC_STYLE] = old_style
    historical = paper_service._create_source_version(
        db, workspace, list(resources.items()), parent=parent, change_summary="Legacy NSFC"
    )
    neutral = apply(
        template_store,
        "research-document",
        reset_customizations=True,
        parameters={"title": "Actual manuscript title", "authors": ["Author A"]},
    )
    inactive = db.get(models.PaperSourceVersion, neutral.source_version.id)
    assert dict(paper_service._source_entries(inactive))[templates._NSFC_STYLE] == old_style
    selected = apply(template_store, "nsfc")
    current = db.get(models.PaperSourceVersion, selected.source_version.id)
    assert current.parent_version_id == inactive.id
    before = dict(storage.objects)
    for source, version in ((historical, "2"), (current, "3")):
        assert templates.get_source_template(db, user, source.id).version == version
        rendered = rendering.render_proposal(paper_service._source_entries(source))
        # The current quality check can reject the legacy instructions in the old PDF.
        assert rendered.pdf is not None, rendered.diagnostics
        text = subprocess.check_output(["pdftotext", "-", "-"], input=rendered.pdf).decode()
        compact = "".join(text.split())
        if version == "2":
            assert "请勿删除" in compact
        else:
            assert rendered.status == "ready", rendered.validation
            assert "请勿删除" not in compact
            assert compact.count("Actualmanuscripttitle") == 1
    assert workspace.active_source_version_id == current.id and storage.objects == before


def test_custom_nsfc_requires_explicit_reset_and_other_templates_never_reset_it(template_store):
    """A stock-upgrade request cannot replace a custom style, but explicit reset can."""
    db, _user, workspace, parent, _storage = template_store
    custom = dict(paper_service._source_entries(parent))[templates._NSFC_STYLE]
    with pytest.raises(HTTPException) as error:
        apply(template_store, "nsfc", upgrade_compatibility_style=True)
    assert error.value.status_code == 409
    assert workspace.active_source_version_id == parent.id
    selected = apply(template_store, "research-document", reset_customizations=True)
    source = db.get(models.PaperSourceVersion, selected.source_version.id)
    assert dict(paper_service._source_entries(source))[templates._NSFC_STYLE] == custom
    reset = apply(template_store, "nsfc", reset_customizations=True)
    current = db.get(models.PaperSourceVersion, reset.source_version.id)
    assert dict(paper_service._source_entries(current))[templates._NSFC_STYLE] != custom
    assert templates.resolve_template(dict(paper_service._source_entries(current))).version == "3"


@pytest.mark.parametrize("value", ["fr", "zh-CN", "EN", "", True, {"lang": "en"}])
def test_layout_language_rejects_unsupported_values(value):
    """Reject arbitrary data instead of inserting it into generated Typst."""
    with pytest.raises(ValidationError):
        TemplateParameters.model_validate({"layout_language": value})


def test_layout_language_follows_the_saved_source(template_store):
    """Keep a saved preference across template switches and support explicit reset."""
    db, user, _, original, _ = template_store
    title = "Original 研究题目"
    first = apply(template_store, parameters={"layout_language": "zh", "title": title})
    same = apply(template_store, parameters={"layout_language": "zh", "title": title})
    assert same.source_version.id == first.source_version.id
    switched = apply(template_store, "research-document", parameters={"title": title})
    english = apply(
        template_store, "research-document", parameters={"title": title, "layout_language": "en"}
    )
    reset = apply(
        template_store, "research-document", parameters={"title": title, "layout_language": None}
    )
    assert len({r.source_version.content_hash for r in (switched, english, reset)}) == 3
    for record, layout in ((first, "zh"), (switched, "zh"), (english, "en"), (reset, None)):
        resolved = templates.get_source_template(db, user, record.source_version.id)
        assert resolved.parameters.layout_language == layout
        source = db.get(models.PaperSourceVersion, record.source_version.id)
        entries = dict(paper_service._source_entries(source))
        assert entries["proposal.md"] == dict(paper_service._source_entries(original))["proposal.md"]
        context = templates.layout_context(resolved, entries)
        assert context["parameters"].get("layout_language") == layout
        assert context["parameters"]["title"] == title
