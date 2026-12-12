"""Curated complete templates, source-backed selection and literal Typst adapters."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic import ValidationError

from app.schemas.paper import PaperSourceVersionResponse
from app.schemas.paper_templates import (
    ProposalLayoutConfig,
    ResolvedTemplate,
    TemplateApplyRequest,
    TemplateApplyResponse,
    TemplateCatalogResponse,
    TemplateItem,
    TemplateParameters,
)
from app.services.paper_archives import safe_archive_path

if TYPE_CHECKING:
    import uuid

    from sqlmodel import Session

    from app import models

_TEMPLATE_ROOT = Path(__file__).resolve().parents[1] / "templates"
_CATALOG_ROOT = _TEMPLATE_ROOT / "proposal_templates"
_CONFIG_PATH = "proposal-layout.json"
_NSFC_STYLE = "styles/nsfc-proposal.typ"
_NSFC_V1_SHA256 = "43ee3fc7f0d800b7bb645a43ea01c82de88ccc34a75eb2cbb1250f45471dfbea"
_NSFC_V2_SHA256 = "43e1716710929425960efbdccb3f8685d5707b1a922223215afe5b08b22770a0"
_NSFC_STOCK_VERSIONS = {_NSFC_V1_SHA256: "1", _NSFC_V2_SHA256: "2"}
# Full installed trees from the previous distributions, including notices and metadata.
_PREVIOUS_STOCK = {
    "research-document": "b68f9a2431c3515c9bc662074c7ed5947513324248979d39a4067e34207f9998",
    "icml": "7d470daedb05b99c0a9c58da96065c04b0869aa553c2094f61f42533b79fe671",
    "iclr": "129b4e9cb4c1c5db84c405de6b0bb8cbf6e2e30b0ff25fdb3f99d96d27e38a64",
    "neurips": "1861adc5c203d064e3a973a82bf15e37e6d6643ab74e633dadcd088fcdce9f0b",
    "simple-paper": "6067e85362e496d7d84591da77d390ecb0232f1a9fd6130b0502570b4891072c",
}
_SIMPLE_REVISION = "2e72c65032ef8ab19bc24fdd0cdb182f8cec27a7"
DEFAULT_TEMPLATE_ID = "research-document"
_TEMPLATE_IDS = (
    DEFAULT_TEMPLATE_ID,
    "nsfc",
    "simple-paper",
    "acl",
    "ieee",
    "icml",
    "iclr",
    "neurips",
)
_ADAPTER_RESOURCES = {"markdown.typ", "layout-plan.json"}


def _project_path(template_id: str, relative: str) -> str:
    """Map catalog-controlled relative resource paths to an owned style root."""
    return f"styles/templates/{template_id}/{safe_archive_path(relative).as_posix()}"


def _metadata(template_id: str) -> dict:
    """Read bundled metadata only from an allowlisted template directory."""
    if template_id not in _TEMPLATE_IDS:
        raise ValueError(f"Unsupported proposal template: {template_id}")
    path = _CATALOG_ROOT / template_id / "metadata.json"
    if not path.is_file() and not path.is_symlink():
        return {}
    metadata = json.loads(_resource_file(template_id, "metadata.json").read_text())
    if not isinstance(metadata, dict):
        raise ValueError("Template metadata must be a JSON object")
    return metadata


def _resource_file(template_id: str, relative: str) -> Path:
    """Reject traversal and symlinks rather than copying outside the catalog."""
    root = _CATALOG_ROOT / template_id
    relative = safe_archive_path(relative).as_posix()
    target = root / relative
    if target.is_symlink() or any(
        parent.is_symlink() for parent in target.parents if parent != root.parent
    ):
        raise ValueError("Template resources must not be symlinks")
    if not target.resolve().is_relative_to(root.resolve()) or not target.is_file():
        raise ValueError(f"Missing bundled template resource: {relative}")
    return target


def template_resources(template_id: str) -> dict[str, bytes]:
    """Return the complete source and notices copied by explicit application."""
    metadata = _metadata(template_id)
    if template_id == "nsfc":
        style = (_TEMPLATE_ROOT / "nsfc-proposal.typ").read_bytes()
        provenance = {
            "template_id": "nsfc",
            "description": "Existing LLM4AD editable NSFC compatibility style; not a compliance certification.",
            "upstream": "LLM4AD bundled styles/nsfc-proposal.typ",
            "bundled_sha256": hashlib.sha256(style).hexdigest(),
        }
        return {
            _NSFC_STYLE: style,
            _project_path("nsfc", "provenance.json"): (
                json.dumps(provenance, indent=2) + "\n"
            ).encode(),
            **{
                _project_path(template_id, path): _resource_file(template_id, path).read_bytes()
                for path in metadata.get("style_paths", [])
            },
        }
    paths = metadata.get("style_paths", [])
    entry = metadata.get("entry_path", "simplepaper.typ")
    required = {entry, "LICENSE.txt", "ATTRIBUTION.md", "metadata.json"}
    if metadata.get("origin") != "builtin":
        required.add(f"upstream/{entry}")
    if not isinstance(paths, list) or not required.issubset(paths):
        raise ValueError(f"Complete {template_id} implementation and notices are unavailable")
    return {
        _project_path(template_id, path): _resource_file(template_id, path).read_bytes()
        for path in paths
    }


def _sample_available(template_id: str, extension: str) -> bool:
    """Recognize only bundled sample files, never compile on catalog lookup."""
    path = _CATALOG_ROOT / template_id / f"sample.{extension}"
    return path.is_file() and not path.is_symlink()


def _verify_template_assets(template_id: str, metadata: dict) -> None:
    """Require the complete bundle to match its recorded offline acceptance."""
    manifest = metadata.get("asset_sha256")
    required = {
        *metadata.get("style_paths", []),
        "sample.typ",
        "sample.pdf",
        "sample.png",
        "validation.json",
        *metadata.get("sample", {}).get("resources", []),
    } - {"metadata.json"}
    if not isinstance(manifest, dict) or not required.issubset(manifest):
        raise ValueError("The accepted template asset digest manifest is incomplete")
    for relative, expected in manifest.items():
        content = _resource_file(template_id, relative).read_bytes()
        if hashlib.sha256(content).hexdigest() != expected:
            raise ValueError(
                f"Bundled template resource differs from its accepted digest: {relative}"
            )
    report = json.loads(_resource_file(template_id, "validation.json").read_bytes())
    if not isinstance(report, dict) or report.get("status") != "passed":
        raise ValueError("The bundled template has no successful offline acceptance report")


def template_item(template_id: str, *, require_verified: bool = True) -> TemplateItem:
    """Resolve an allowlisted template and enforce upstream offline acceptance."""
    metadata = _metadata(template_id)
    if template_id != "nsfc" and require_verified:
        if metadata.get("verified") is not True or not all(
            _sample_available(template_id, ext) for ext in ("pdf", "png")
        ):
            raise ValueError(f"{template_id} has not passed bundled offline rendering acceptance")
        _verify_template_assets(template_id, metadata)
    resources = template_resources(template_id)
    from app.core.config import settings

    route = f"{settings.API_V1_STR}/llm4ad/papers/templates/{template_id}"
    return TemplateItem(
        id=template_id,
        name=metadata.get("name", "NSFC compatibility" if template_id == "nsfc" else "SimplePaper"),
        description=metadata.get(
            "description", "Existing editable NSFC proposal style; no compliance guarantee."
        ),
        version=str(metadata.get("version", "1" if template_id == "nsfc" else _SIMPLE_REVISION)),
        upstream_url=metadata.get("upstream_url", ""),
        upstream_revision=metadata.get("upstream_revision", "bundled"),
        discovery_url=metadata.get("discovery_url", "https://github.com/typst-cn/awesome-typst-cn"),
        license=metadata.get("license", "Project license"),
        attribution=metadata.get(
            "attribution", "LLM4AD contributors; existing compatibility style."
        ),
        style_paths=list(resources),
        sample_pdf_url=f"{route}/sample.pdf" if _sample_available(template_id, "pdf") else None,
        sample_image_url=f"{route}/sample.png" if _sample_available(template_id, "png") else None,
        category=metadata.get("category", "proposal" if template_id == "nsfc" else "academic"),
        is_default=template_id == DEFAULT_TEMPLATE_ID,
        capabilities={
            "parameters": ["title", "layout_language"]
            if template_id == "nsfc"
            else ["title", "authors", "layout_language"],
            "source_formats": ["markdown"],
            "numbering": ["authored"],
        },
    )


def template_catalog() -> TemplateCatalogResponse:
    """List verified static entries without reading projects or launching tools."""
    items = []
    for template_id in _TEMPLATE_IDS:
        try:
            items.append(template_item(template_id))
        except (ValueError, OSError, HTTPException):
            continue
    return TemplateCatalogResponse(
        items=items, fingerprint=catalog_fingerprint(), default_template_id=DEFAULT_TEMPLATE_ID
    )


def template_sample(template_id: str, extension: str) -> tuple[bytes, str]:
    """Read a static sample through the authenticated API, with no writes."""
    try:
        template_item(template_id)
        if extension not in {"pdf", "png"}:
            raise ValueError("Unsupported template sample")
        path = _resource_file(template_id, f"sample.{extension}")
        return path.read_bytes(), "application/pdf" if extension == "pdf" else "image/png"
    except (ValueError, OSError, HTTPException) as exc:
        raise HTTPException(status_code=404, detail="Proposal template sample not found") from exc


def _validate_parameters(template_id: str, parameters: TemplateParameters) -> None:
    """Enforce per-template metadata capabilities before source mutation or rendering."""
    if template_id == "nsfc" and parameters.authors:
        raise ValueError("The NSFC compatibility template does not support authors metadata")
    if parameters.authors and any(
        not name.strip() or len(name) > 500 for name in parameters.authors
    ):
        raise ValueError("Authors must contain nonempty names of at most 500 characters")


def _previous_stock_bundle(resources: dict[str, bytes], template_id: str) -> bool:
    """Recognize a shipped bundle only if every path and byte still matches."""
    expected = _PREVIOUS_STOCK.get(template_id)
    if not expected:
        return False
    prefix = f"styles/templates/{template_id}/"
    digest = hashlib.sha256()
    for path in sorted(name for name in resources if name.startswith(prefix)):
        relative = path.removeprefix(prefix).encode()
        digest.update(relative + b"\0" + hashlib.sha256(resources[path]).digest())
    return digest.hexdigest() == expected


def resolve_template(resources: dict[str, bytes], *, legacy: bool = False) -> ResolvedTemplate:
    """Resolve saved metadata without resetting project files or requiring compilation."""
    if legacy:
        return ResolvedTemplate(
            id="legacy-typst", name="Legacy Typst", version="source", legacy=True
        )
    raw = resources.get(_CONFIG_PATH)
    config = ProposalLayoutConfig.model_validate_json(raw) if raw is not None else None
    template_id = (
        config.templateId if config else "nsfc" if _NSFC_STYLE in resources else DEFAULT_TEMPLATE_ID
    )
    # Previously saved project copies remain usable even if current acceptance changes.
    item = template_item(template_id, require_verified=False)
    parameters = config.parameters if config else TemplateParameters()
    _validate_parameters(template_id, parameters)
    defaults = template_resources(template_id)
    if config:
        local_metadata = resources.get(_project_path(template_id, "metadata.json"))
        saved_metadata = json.loads(local_metadata) if local_metadata is not None else {}
        if not isinstance(saved_metadata, dict):
            raise ValueError("Project template metadata must be a JSON object")
        optional = (
            {_project_path(template_id, name) for name in _ADAPTER_RESOURCES}
            if "adapter_version" not in saved_metadata
            else set()
        )
        missing = [path for path in defaults if path not in resources and path not in optional]
        if missing:
            raise ValueError("Selected template resources are missing: " + ", ".join(missing))
    style_hash = None
    upgrade_available = False
    version = config.templateVersion if config else item.version
    customized = any(
        resources.get(path, content) != content for path, content in defaults.items()
    ) or any(
        path.startswith(f"styles/templates/{template_id}/") and path not in defaults
        for path in resources
    )
    if customized and _previous_stock_bundle(resources, template_id):
        customized = False
        upgrade_available = template_id == DEFAULT_TEMPLATE_ID
    if template_id == "nsfc":
        saved_style = resources.get(_NSFC_STYLE)
        style_hash = hashlib.sha256(saved_style).hexdigest() if saved_style is not None else None
        current_hash = hashlib.sha256(defaults[_NSFC_STYLE]).hexdigest()
        upgrade_available = style_hash in _NSFC_STOCK_VERSIONS and style_hash != current_hash
        customized = (
            style_hash is not None and style_hash not in {*_NSFC_STOCK_VERSIONS, current_hash}
        ) or any(
            resources[path] != defaults[path]
            for name in _ADAPTER_RESOURCES
            if (path := _project_path(template_id, name)) in resources
        )
        if style_hash in _NSFC_STOCK_VERSIONS:
            version = _NSFC_STOCK_VERSIONS[style_hash]
        elif style_hash == current_hash or saved_style is None:
            version = item.version
        elif config is None:
            version = "source"
    return ResolvedTemplate(
        id=template_id,
        name=item.name,
        version=version,
        parameters=parameters,
        config_path=_CONFIG_PATH if config else None,
        style_paths=(
            item.style_paths if config else [path for path in item.style_paths if path in resources]
        ),
        customized=customized,
        style_hash=style_hash,
        upgrade_available=upgrade_available,
        upgrade_to_version=item.version if upgrade_available else None,
    )


def get_source_template(
    db: Session, current_user: models.User, source_version_id: uuid.UUID
) -> ResolvedTemplate:
    """Resolve an owned immutable source without compiling or changing its history.

    Args:
        db: Session used to verify ownership of the exact source revision.
        current_user: Authenticated source owner.
        source_version_id: Current or historical proposal source to inspect.

    Returns:
        Actual source-backed layout identity, including conservative legacy data.
    """
    from app.services import paper_rendering, paper_service

    workspace, source = paper_service._owned_source_version(db, current_user.id, source_version_id)
    if workspace.mode != "proposal":
        raise HTTPException(
            status_code=422, detail="Template resolution requires a proposal workspace"
        )
    entries = paper_service._source_entries(source)
    selected = paper_rendering._entries_for_source(
        entries, None, None, workspace.proposal_entry_path or source.filename
    )
    try:
        return resolve_template(
            dict(entries), legacy=PurePosixPath(selected[0]).suffix.lower() == ".typ"
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(
            status_code=422, detail=f"Cannot resolve saved proposal template: {exc}"
        ) from exc


def markdown_wrapper(template: ResolvedTemplate) -> str:
    """Invoke the saved versioned entry adapter with literal metadata only."""
    if template.id not in _TEMPLATE_IDS:
        raise ValueError("No Markdown adapter exists for the selected template")
    title = json.dumps(template.parameters.title or "", ensure_ascii=False)
    authors = (
        "("
        + "".join(
            json.dumps(name, ensure_ascii=False) + "," for name in template.parameters.authors or []
        )
        + ")"
    )
    path = _project_path(template.id, "markdown.typ")
    return f'#import "/{path}": render-document\n#show: render-document.with(title: {title}, authors: {authors})\n\n'


def manuscript_typography(template: ResolvedTemplate) -> str:
    """Return trusted body conventions without modifying template geometry or source.

    Args:
        template: Validated parameters from the selected immutable source.

    Returns:
        Typst rules applied after the optional adapter, or no override for
        existing projects and native Typst sources.
    """
    language = template.parameters.layout_language
    if template.legacy or language is None:
        return ""
    if language == "zh":
        if template.id == DEFAULT_TEMPLATE_ID and template.version == "2":
            # The installed template owns its mixed-script fonts and paragraph styles.
            return '#set text(lang: "zh", region: "cn", hyphenate: false)\n'
        return (
            '#set text(lang: "zh", region: "cn", font: ("Noto Serif CJK SC", '
            '"Libertinus Serif"), hyphenate: false)\n'
            "#set par(justify: true, first-line-indent: 2em)\n"
        )
    return (
        '#set text(lang: "en", region: "us", font: ("Libertinus Serif", '
        '"Noto Serif CJK SC"), hyphenate: false)\n'
        "#set par(justify: true, first-line-indent: 0pt, spacing: 0.7em)\n"
    )


def typography_defaults(template: ResolvedTemplate, resources: dict[str, bytes]) -> dict:
    """Read numeric style defaults from the saved language-specific plan.

    Args:
        template: Resolved presentation for this source.
        resources: Immutable files of the current manuscript.

    Returns:
        Only presentation settings. The document pipeline validates all numbers.
    """
    if template.legacy:
        return {}
    raw = resources.get(_project_path(template.id, "layout-plan.json"))
    if raw is None:
        # Pre-catalog manuscripts without a saved plan retain the original baseline.
        return {}
    plan = json.loads(raw)
    if not isinstance(plan, dict) or "typography" not in plan:
        return {}
    language = template.parameters.layout_language or plan.get("default_language")
    profiles = plan["typography"]
    if not isinstance(profiles, dict) or language not in (None, "zh", "en"):
        raise ValueError("Invalid template typography profiles")
    profile = profiles.get(language, {})
    if not isinstance(profile, dict) or profile.keys() - {
        "body_font_size",
        "table_font_size",
        "leading_em",
        "type_scale",
    }:
        raise ValueError("Invalid template typography settings")
    return profile


def template_render_resources(
    template: ResolvedTemplate, resources: dict[str, bytes]
) -> dict[str, bytes]:
    """Supply a temporary default bundle or old-source entry adapter without publishing.

    Args:
        template: Actual source-backed template selected for this render.
        resources: Immutable project source bytes, never modified by this helper.

    Returns:
        Additional missing files for the existing compiler's temporary source root.
    """
    if template.legacy:
        return {}
    defaults = template_resources(template.id)
    allowed = (
        set(defaults)
        if template.config_path is None
        else {_project_path(template.id, name) for name in _ADAPTER_RESOURCES}
    )
    return {path: defaults[path] for path in allowed if path not in resources}


def default_template_entries(title: str) -> list[tuple[str, bytes]]:
    """Create explicit neutral presentation metadata for a new generic proposal."""
    item = template_item(DEFAULT_TEMPLATE_ID, require_verified=False)
    config = ProposalLayoutConfig(
        templateId=item.id, templateVersion=item.version, parameters=TemplateParameters(title=title)
    )
    return [
        *template_resources(item.id).items(),
        (_CONFIG_PATH, (config.model_dump_json(indent=2, exclude_none=True) + "\n").encode()),
    ]


def layout_context(template: ResolvedTemplate, resources: dict[str, bytes]) -> dict:
    """Expose scoped actual template code and API as nonexecutable model reference data.

    Args:
        template: Validated template identity and literal document parameters.
        resources: Current immutable source resources; saved template code takes precedence.

    Returns:
        Versioned layout plan, API, entrypoints and bounded UTF-8 template sources.
        Scientific Markdown, arbitrary files, binary assets and absolute paths are excluded.
    """
    defaults = template_resources(template.id)
    selected = {path: resources.get(path, content) for path, content in defaults.items()}
    prefix = f"styles/templates/{template.id}/"
    for path, content in resources.items():
        if (
            path.startswith(prefix)
            and path.endswith(".typ")
            and safe_archive_path(path).as_posix() == path
        ):
            selected[path] = content
    metadata_path = _project_path(template.id, "metadata.json")
    metadata = json.loads(selected[metadata_path])
    plan_path = _project_path(template.id, "layout-plan.json")
    plan = json.loads(selected[plan_path])
    if (
        not isinstance(metadata, dict)
        or not isinstance(plan, dict)
        or plan.get("schema_version") != 1
    ):
        raise ValueError("Template layout context requires a versioned object plan and API")
    api = metadata.get("api", {})
    if not isinstance(api, dict):
        raise ValueError("Template API must be an object")
    context = {
        "schema_version": 1,
        "template_id": template.id,
        "template_version": template.version,
        "adapter_version": str(metadata.get("adapter_version", "1")),
        "parameters": template.parameters.model_dump(exclude_none=True),
        "numbering_owner": "source",
        "layout_plan": plan,
        "api": {key: value for key, value in api.items() if isinstance(value, str)},
        "entry_wrapper": _project_path(template.id, "markdown.typ"),
        "entry_function": "render-document",
        "resources": [],
    }
    metadata_size = len(json.dumps(context, ensure_ascii=False))
    if metadata_size > 150_000:
        raise ValueError("Template layout context metadata exceeds the private reference limit")
    remaining = min(140_000, 158_000 - metadata_size)
    wrapper = _project_path(template.id, "markdown.typ")
    entry = _metadata(template.id).get("entry_path", "")
    ordered = sorted(
        selected.items(),
        key=lambda item: (item[0] != wrapper, not item[0].endswith("/" + entry), item[0]),
    )
    for path, data in ordered:
        if not path.endswith(".typ") or "/upstream/" in path:
            continue
        content = data.decode("utf-8")
        content = "".join(char for char in content if char in "\n\t" or ord(char) >= 32)
        limit = min(remaining, 60_000)
        if limit <= 0:
            break
        item = {
            "path": path,
            "sha256": hashlib.sha256(data).hexdigest(),
            "content": content[:limit],
            "truncated": len(content) > limit,
        }
        context["resources"].append(item)
        excess = len(json.dumps(context, ensure_ascii=False)) - 160_000
        if excess > 0:
            item["content"] = item["content"][:-excess]
            item["truncated"] = True
        remaining = min(remaining - limit, 158_000 - len(json.dumps(context, ensure_ascii=False)))
    return context


def validate_template_dependencies(template: ResolvedTemplate, font_paths: list[Path]) -> None:
    """Require the accepted offline font closure before compiling an upstream template."""
    if template.id in {DEFAULT_TEMPLATE_ID, "nsfc", "legacy-typst"}:
        return
    dependencies = _metadata(template.id).get("dependencies", {})
    fonts = dependencies.get("fonts", [])
    if not fonts or dependencies.get("remote_packages"):
        raise ValueError("The complete offline template dependency manifest is unavailable")
    for font in fonts:
        relative = safe_archive_path(font["file"]).as_posix()
        candidates = [directory / relative for directory in font_paths]
        if not any(
            path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == font["sha256"]
            for path in candidates
        ):
            raise ValueError(
                f"Required offline template font is missing or differs from its pinned digest: {relative}; "
                "run the build-time font provisioning step"
            )


def catalog_fingerprint() -> str:
    """Hash catalog code, provenance, adapters, fonts and complete dependency closure."""
    digest = hashlib.sha256(
        Path(__file__).read_bytes() + (_TEMPLATE_ROOT / "nsfc-proposal.typ").read_bytes()
    )
    if _CATALOG_ROOT.is_dir():
        for path in sorted(_CATALOG_ROOT.rglob("*")):
            if path.is_file() and not path.is_symlink():
                digest.update(path.relative_to(_CATALOG_ROOT).as_posix().encode())
                digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def _upgrade_nsfc_stock(
    resources: dict[str, bytes], defaults: dict[str, bytes], *, version: str, require_upgrade: bool
) -> None:
    """Stage an exact stock replacement only in the unpublished source copy.

    Args:
        resources: Project files being prepared for an explicit NSFC apply.
        defaults: Current bundled NSFC files, including generated provenance.
        version: Catalog version being applied.
        require_upgrade: Whether the caller explicitly requested a stock-only upgrade.

    Raises:
        HTTPException: An explicit compatibility upgrade has no recognized old stock.
        ValueError: Bundled metadata does not identify the replacement style.
    """
    saved = resources.get(_NSFC_STYLE)
    if saved is None or hashlib.sha256(saved).hexdigest() not in _NSFC_STOCK_VERSIONS:
        if require_upgrade:
            raise HTTPException(
                status_code=409,
                detail="Only recognized stock v1 or v2 styles can be upgraded; author customizations are preserved",
            )
        return
    metadata_path = _project_path("nsfc", "metadata.json")
    metadata = json.loads(defaults.get(metadata_path, b"{}"))
    if (
        not isinstance(metadata, dict)
        or str(metadata.get("version")) != version
        or metadata.get("existing_style_sha256")
        != hashlib.sha256(defaults[_NSFC_STYLE]).hexdigest()
    ):
        raise ValueError("Bundled NSFC style does not match its template metadata")
    # Adapters, notices and author files are independent of the stock style identity.
    for path in (_NSFC_STYLE, metadata_path, _project_path("nsfc", "provenance.json")):
        resources[path] = defaults[path]


def apply_template(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: TemplateApplyRequest,
) -> TemplateApplyResponse:
    """Atomically publish complete owned resources against the author's observed source.

    Args:
        db: Session authorizing and locking the workspace during publication.
        current_user: Authenticated owner, not a project identifier supplied by the caller.
        workspace_id: Proposal workspace to advance without modifying older revisions.
        request: Exact observed source identity, validated metadata and explicit reset choice.

    Returns:
        The immutable saved source and actual selected template, without compiling.
    """
    from app.services import paper_rendering, paper_service

    workspace = paper_service._owned_workspace(db, current_user.id, workspace_id)
    if workspace.mode != "proposal":
        raise HTTPException(
            status_code=422, detail="Template selection requires a proposal workspace"
        )
    _, parent = paper_service._owned_source_version(
        db, current_user.id, request.expected_source_version_id
    )
    if parent.workspace_id != workspace.id:
        raise HTTPException(status_code=404, detail="Paper source not found")
    paper_service._ensure_paper_workspace_source_mutable(db, workspace.id, allow_versioned=True)
    paper_service._guard_source_publication(
        db, workspace, parent, expected_content_hash=request.expected_source_hash
    )
    try:
        item = template_item(request.template_id)
        _validate_parameters(item.id, request.parameters)
        original = dict(paper_service._source_entries(parent))
        selected = paper_rendering._entries_for_source(
            list(original.items()), workspace.proposal_entry_path, None, parent.filename
        )
        if any(PurePosixPath(path).suffix.lower() not in {".md", ".markdown"} for path in selected):
            raise ValueError(
                "Template application supports Markdown proposals only; native Typst keeps its own imports "
                "and is not automatically converted"
            )
        resources = dict(original)
        existing = resources.get(_CONFIG_PATH)
        try:
            existing_config = (
                ProposalLayoutConfig.model_validate_json(existing) if existing is not None else None
            )
        except ValidationError:
            existing_config = None
        defaults = template_resources(item.id)
        refresh_stock = _previous_stock_bundle(original, item.id)
        if item.id == "nsfc":
            _upgrade_nsfc_stock(
                resources,
                defaults,
                version=item.version,
                require_upgrade=request.upgrade_compatibility_style,
            )
        elif request.upgrade_compatibility_style:
            raise ValueError(
                "Compatibility style upgrades apply only to the NSFC compatibility template"
            )
        for path, content in defaults.items():
            # Compatibility style belongs to the author even during another template reset.
            if (
                path not in resources
                or refresh_stock
                or (request.reset_customizations and (path != _NSFC_STYLE or item.id == "nsfc"))
            ):
                resources[path] = content
        # The actual installed NSFC bytes take precedence over stale selection metadata.
        version = item.version
        if (
            not request.reset_customizations
            and not refresh_stock
            and (item.id != "nsfc" or resources[_NSFC_STYLE] != defaults[_NSFC_STYLE])
        ):
            local_metadata = original.get(_project_path(item.id, "metadata.json"))
            if existing_config is not None and existing_config.templateId == item.id:
                version = existing_config.templateVersion
            elif item.id == "nsfc" and (existing_config is None or not local_metadata):
                version = "source"
            elif local_metadata:
                local_metadata_value = json.loads(local_metadata)
                if not isinstance(local_metadata_value, dict):
                    raise ValueError("Project template metadata must be a JSON object")
                version = str(local_metadata_value.get("version", version))
        parameters = request.parameters
        # A compatibility save can omit parameters. Explicit null still clears a setting.
        if existing_config and (
            item.id == "nsfc" or (refresh_stock and existing_config.templateId == item.id)
        ):
            saved_parameters = existing_config.parameters
            if item.id == "nsfc" and existing_config.templateId != "nsfc":
                saved_parameters = saved_parameters.model_copy(update={"authors": None})
            parameters = saved_parameters.model_copy(
                update=parameters.model_dump(exclude_unset=True)
            )
        elif existing_config and "layout_language" not in parameters.model_fields_set:
            parameters = parameters.model_copy(
                update={"layout_language": existing_config.parameters.layout_language}
            )
        _validate_parameters(item.id, parameters)
        config = ProposalLayoutConfig(
            templateId=item.id, templateVersion=version, parameters=parameters
        )
        # Repeated applies preserve exact author formatting and avoid duplicate revisions.
        if existing_config != config:
            resources[_CONFIG_PATH] = (
                config.model_dump_json(indent=2, exclude_none=True) + "\n"
            ).encode()
        paper_service._validate_source_entries(list(resources.items()))
        resolved = resolve_template(resources)
    except (ValueError, ValidationError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    source = parent
    if resources != original:
        source = paper_service._create_source_version(
            db,
            workspace,
            list(resources.items()),
            parent=parent,
            expected_content_hash=request.expected_source_hash,
            change_summary=f"Apply proposal template: {item.name}",
        )
    item.version = resolved.version
    item.customized = resolved.customized
    return TemplateApplyResponse(
        source_version=PaperSourceVersionResponse.model_validate(source), template=item
    )
