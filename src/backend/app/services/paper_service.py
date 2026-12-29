"""Paper workspace validation and orchestration services."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import os
import posixpath
import re
import shutil
import uuid
import zipfile
from collections.abc import Iterable
from pathlib import Path, PurePosixPath
from string import Template
from typing import Any

from fastapi import HTTPException, UploadFile
from loguru import logger
from pydantic import BaseModel
from sqlmodel import Session, col, func, select

from app import models
from app.core.config import settings
from app.core.redis import forget_paper_workspace_active
from app.schemas import paper as schemas
from app.services import paper_workflow
from app.services.paper_archives import expand_paper_uploads, is_paper_archive, safe_archive_path
from app.services.paper_proposal import PROPOSAL_LOG_PATH, validate_proposal_log_update
from app.services.runtime_source_sync import SourceSyncConflict, sync_runtime_source

MAX_PAPER_SOURCE_BYTES = 100 * 1024 * 1024
MAX_PAPER_EXPANDED_BYTES = 500 * 1024 * 1024
MAX_PAPER_ARCHIVE_FILES = 2_000
_MARKDOWN_SUFFIXES = {".md", ".markdown"}
_PAPER_TEXT_FILENAMES = {"LICENSE", "COPYING", "NOTICE", "README"}
_PAPER_TEXT_SUFFIXES = {
    ".typ",
    ".tex",
    ".bib",
    ".bst",
    ".cls",
    ".sty",
    ".md",
    ".markdown",
    ".txt",
    ".csv",
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".csl",
}
_LATEX_SUFFIXES = _PAPER_TEXT_SUFFIXES | {
    ".png",
    ".jpg",
    ".jpeg",
    ".pdf",
    ".eps",
    ".svg",
}
_NON_METRIC_KEY = re.compile(r"[^a-z0-9]+")
_INTERACTION_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
PAPER_DIRECTORY_MARKER = ".llm4ad-directory"
_PROPOSAL_ASSEMBLY_START = "// LLM4AD_PROPOSAL_SECTIONS_START"
_PROPOSAL_ASSEMBLY_END = "// LLM4AD_PROPOSAL_SECTIONS_END"
_PROPOSAL_STYLE_PATH = "styles/nsfc-proposal.typ"
_PROPOSAL_STYLE_SOURCE = (Path(__file__).resolve().parent.parent / "templates" / "nsfc-proposal.typ").read_bytes()
_PROPOSAL_SECTION_SOURCES = {
    "sections/01-rationale.typ": """== 研究背景与科学问题
#emph[说明研究背景、科学问题来源和拟解决问题的必要性。]
""",
    "sections/02-literature.typ": """== 国内外研究现状与发展动态
#emph[梳理相关研究进展，明确现有工作的不足和本项目的切入点。]
""",
    "sections/03-value.typ": """== 科学技术价值
#emph[说明本项目预期产生的科学价值、技术价值及其边界。]
""",
    "sections/04-objectives.typ": """== 研究目标与总体思路
#emph[按照研究工作的自身逻辑，明确研究目标和总体思路。]
""",
    "sections/05-methods.typ": """== 研究方案与技术路线
#emph[描述研究方案、技术路线、研究方法及其验证方式。]
""",
    "sections/07-plan.typ": """== 特色与创新点、年度研究计划及预期成果
#emph[提炼特色与创新点，说明年度研究计划、里程碑、预期成果及成果形式。]
""",
    "sections/06-feasibility.typ": """== 研究基础与可行性分析
#emph[说明与本项目相关的研究积累、工作成绩、条件基础和风险应对措施。]
""",
}
_PROPOSAL_GENERATED_PATHS = frozenset([*_PROPOSAL_SECTION_SOURCES, _PROPOSAL_STYLE_PATH, "references.bib"])

_DEFAULT_PROPOSAL_TYPST = Template("""// LLM4AD Next 2026 NSFC General Program proposal workspace.
// Presentation rules are isolated in styles/nsfc-proposal.typ for easy editing.
#import "styles/nsfc-proposal.typ": nsfc-proposal

#let project_title = $project_title
#let project_brief = $project_brief

#show: nsfc-proposal.with(title: project_title)

$proposal_sections

#heading(level: 1)[其他需要说明的问题]
无
""")


class ValidatedPaperSource(BaseModel):
    """Validated upload content and its stable source manifest."""

    filename: str
    kind: schemas.PaperSourceKind
    data: bytes
    content_hash: str
    manifest: list[str]


def _proposal_stage_allowed_paths(
    workspace: models.PaperWorkspace,
    stage: paper_workflow.ResearchWorkflowStage | None,
) -> tuple[str, ...]:
    """Resolve source paths owned by one proposal workflow stage."""
    workflow = paper_workflow.get_research_workflow(workspace.mode)
    run_kind = workflow.run_kind_by_stage.get(stage) if stage else None
    if run_kind is None:
        raise HTTPException(status_code=409, detail="Select the proposal stage that owns this source file")
    return tuple(
        workspace.proposal_entry_path if item == "@entry" else item
        for item in workflow.writable_paths_by_run_kind[run_kind]
        if item != "@entry" or workspace.proposal_entry_path
    )


def _source_path_is_stage_owned(path: str, allowed_paths: tuple[str, ...]) -> bool:
    """Return whether a file path belongs to a proposal stage boundary."""
    return any(path == allowed or (allowed.endswith("/") and path.startswith(allowed)) for allowed in allowed_paths)


def _guard_proposal_log_mutation(workspace: models.PaperWorkspace, paths: Iterable[str]) -> None:
    """Reserve only the canonical root path for proposal revision publication."""
    if workspace.mode == models.ResearchWorkspaceMode.PROPOSAL.value and PROPOSAL_LOG_PATH in paths:
        raise HTTPException(status_code=409, detail=f"{PROPOSAL_LOG_PATH} can only be saved by proposal publication")


def _is_generated_proposal_path(
    workspace: models.PaperWorkspace,
    path: str,
) -> bool:
    """Return whether a source path is maintained by the proposal workflow."""
    return path == workspace.proposal_entry_path or path in _PROPOSAL_GENERATED_PATHS


def _proposal_stage_for_source_path(
    workspace: models.PaperWorkspace,
    path: str,
) -> paper_workflow.ResearchWorkflowStage:
    """Find the earliest proposal stage affected by a direct user edit."""
    workflow = paper_workflow.get_research_workflow(workspace.mode)
    for stage in workflow.stages:
        allowed_paths = _proposal_stage_allowed_paths(workspace, stage)
        if _source_path_is_stage_owned(path, allowed_paths):
            return stage
    return "formatting"


def _proposal_stage_for_source_edit(
    workspace: models.PaperWorkspace,
    path: str,
    requested_stage: paper_workflow.ResearchWorkflowStage | None,
) -> paper_workflow.ResearchWorkflowStage:
    """Resolve a direct edit while disambiguating shared stage-owned paths.

    Args:
        workspace: Proposal workspace owning the source tree.
        path: Project-relative source path being edited.
        requested_stage: Stage selected by the author when the edit occurred.

    Returns:
        Requested stage when it owns the path, otherwise the path's canonical
        owning stage.
    """
    workflow = paper_workflow.get_research_workflow(workspace.mode)
    if requested_stage is not None and requested_stage in workflow.run_kind_by_stage:
        allowed_paths = _proposal_stage_allowed_paths(workspace, requested_stage)
        if _source_path_is_stage_owned(path, allowed_paths):
            return requested_stage
    return _proposal_stage_for_source_path(workspace, path)


def _stale_proposal_stages(
    workspace: models.PaperWorkspace,
    stage: paper_workflow.ResearchWorkflowStage,
) -> None:
    """Mark one proposal stage and its transitive dependents stale."""
    workflow = paper_workflow.get_research_workflow(workspace.mode)
    states = dict(workspace.proposal_stage_states or {})
    for affected_stage in workflow.dependent_stages(stage, include_self=True):
        previous = states.get(affected_stage)
        if isinstance(previous, dict) and previous.get("status") in {
            "ready",
            "needs_revision",
        }:
            states[affected_stage] = {**previous, "status": "stale"}
    workspace.proposal_stage_states = states


def _stale_workflow_revision(
    workspace: models.PaperWorkspace,
    stage: paper_workflow.ResearchWorkflowStage,
    *,
    expected_iteration: int | None,
) -> bool:
    """Mark an edited conversation's published revision stale when still current.

    Args:
        workspace: Research workspace whose conversation was rewound.
        stage: Workflow stage associated with the embedded conversation.
        expected_iteration: Revision visible when the edit was submitted.

    Returns:
        Whether the expected stage revision was invalidated.
    """
    current = (workspace.proposal_stage_states or {}).get(stage)
    if not isinstance(current, dict) or current.get("status") == "stale":
        return False
    if expected_iteration is not None and current.get("iteration", 1) != expected_iteration:
        return False
    _stale_proposal_stages(workspace, stage)
    return True


def invalidate_workflow_stage(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: schemas.PaperStageInvalidateRequest,
) -> models.PaperWorkspace:
    """Invalidate a published stage after its conversation history is replaced.

    Args:
        db: Active database session.
        current_user: Owner requesting the invalidation.
        workspace_id: Research workspace identifier.
        request: Stage and optimistic revision guard supplied by the client.

    Returns:
        Updated owned workspace.

    Raises:
        HTTPException: If the requested stage is not part of this workflow.
    """
    workspace = _owned_workspace(db, current_user.id, workspace_id)
    workflow = paper_workflow.get_research_workflow(workspace.mode)
    if request.workflow_stage not in workflow.stages:
        raise HTTPException(status_code=400, detail="Workflow stage is not available")
    if _stale_workflow_revision(
        workspace,
        request.workflow_stage,
        expected_iteration=request.expected_iteration,
    ):
        db.add(workspace)
        db.commit()
        db.refresh(workspace)
    return workspace


def _validate_source_entries(
    files: list[tuple[str, bytes]],
    *,
    require_primary_source: bool = True,
) -> list[tuple[PurePosixPath, bytes]]:
    """Validate a browser-selected source tree without flattening relative paths."""
    if not files:
        raise HTTPException(status_code=400, detail="Select at least one paper source file")
    if len(files) > MAX_PAPER_ARCHIVE_FILES:
        raise HTTPException(status_code=413, detail="Paper source contains too many files")
    validated: list[tuple[PurePosixPath, bytes]] = []
    seen: set[str] = set()
    total_size = 0
    source_found = False
    for raw_path, data in files:
        path = _validate_zip_path(raw_path)
        marker = path.as_posix().casefold()
        if marker in seen:
            raise HTTPException(status_code=400, detail=f"Duplicate paper source path: {path}")
        seen.add(marker)
        suffix = path.suffix.lower()
        if (
            suffix not in _LATEX_SUFFIXES
            and path.name.upper() not in _PAPER_TEXT_FILENAMES
            and path.name != PAPER_DIRECTORY_MARKER
        ):
            raise HTTPException(status_code=400, detail=f"Unsupported paper source file: {path}")
        if not data:
            raise HTTPException(status_code=400, detail=f"Paper source file is empty: {path}")
        total_size += len(data)
        if total_size > MAX_PAPER_EXPANDED_BYTES:
            raise HTTPException(status_code=413, detail="Expanded paper source is too large")
        source_found = source_found or suffix in {".tex", ".typ"} or suffix in _MARKDOWN_SUFFIXES
        validated.append((path, data))
    for path, _data in validated:
        if any(parent.as_posix().casefold() in seen for parent in path.parents if parent.parts):
            raise HTTPException(status_code=400, detail=f"Conflicting file and directory paths: {path}")
    if require_primary_source and not source_found:
        raise HTTPException(
            status_code=400,
            detail="Paper source must contain at least one Typst, Markdown, or LaTeX file",
        )
    return validated


def _expand_upload_entries(
    files: list[tuple[str, bytes]],
    *,
    require_primary_source: bool,
) -> list[tuple[str, bytes]]:
    """Validate and unpack a mixed batch before merging it into the source tree."""
    expanded = expand_paper_uploads(
        files,
        max_upload_bytes=MAX_PAPER_SOURCE_BYTES,
        max_expanded_bytes=MAX_PAPER_EXPANDED_BYTES,
        max_files=MAX_PAPER_ARCHIVE_FILES,
    )
    return [
        (path.as_posix(), data)
        for path, data in _validate_source_entries(
            expanded,
            require_primary_source=require_primary_source,
        )
    ]


def validate_paper_source_batch(files: list[tuple[str, bytes]]) -> ValidatedPaperSource:
    """Validate and package multiple nested paper files into one working bundle."""
    if any(is_paper_archive(path) for path, _ in files):
        files = _expand_upload_entries(files, require_primary_source=True)
    if len(files) == 1 and PurePosixPath(files[0][0]).suffix.lower() == ".pdf":
        return validate_paper_source(*files[0])
    entries = _validate_source_entries(files)
    if len(entries) == 1:
        path, data = entries[0]
        if len(path.parts) == 1 and path.suffix.lower() in _MARKDOWN_SUFFIXES:
            _validate_markdown_content(data)
            return ValidatedPaperSource(
                filename=path.as_posix(),
                kind="markdown",
                data=data,
                content_hash=hashlib.sha256(data).hexdigest(),
                manifest=[path.as_posix()],
            )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, data in sorted(entries, key=lambda item: item[0].as_posix()):
            info = zipfile.ZipInfo(path.as_posix())
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    payload = buffer.getvalue()
    return ValidatedPaperSource(
        filename="paper-source.zip",
        kind="source_bundle",
        data=payload,
        content_hash=hashlib.sha256(payload).hexdigest(),
        manifest=sorted(path.as_posix() for path, _data in entries),
    )


def _storage():
    """Load storage lazily so pure validation does not require RustFS."""
    from app.core.storage import storage

    return storage


def paper_workspace_root(user_id: uuid.UUID, workspace_id: uuid.UUID) -> Path:
    """Return the persistent host workspace for one owned research project."""
    return Path(settings.DOCKER_PROJECT_HOME) / f"code_user-{user_id}" / "paper_workspaces" / str(workspace_id)


def paper_workspace_source_dir(user_id: uuid.UUID, workspace_id: uuid.UUID) -> Path:
    """Return the source directory mounted into a research project container."""
    return paper_workspace_root(user_id, workspace_id) / "source"


def remove_paper_project_workspace(user_id: uuid.UUID, workspace_id: uuid.UUID) -> None:
    """Remove one validated project workspace after its container is removed."""
    target = paper_workspace_root(user_id, workspace_id)
    if target.is_symlink():
        target.unlink()
        return
    if not target.exists():
        return
    parent = target.parent.resolve()
    resolved = target.resolve()
    resolved.relative_to(parent)
    if resolved == parent:
        raise RuntimeError("Refusing to remove the paper project workspace root")
    shutil.rmtree(resolved)


def _safe_upload_name(raw: str) -> str:
    name = PurePosixPath((raw or "paper.md").replace("\\", "/")).name
    if not name or name in {".", ".."}:
        raise HTTPException(status_code=400, detail="Paper source filename is invalid")
    return name[:255]


def _typst_string_literal(value: str) -> str:
    """Encode user text as a safe Typst string literal.

    Args:
        value: Untrusted project text stored in the workspace.

    Returns:
        A quoted Typst string that cannot escape into document markup.
    """
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("\r\n", "\n").replace("\r", "\n")
    escaped = escaped.replace("\n", "\\n")
    return f'"{escaped}"'


def _default_proposal_source(title: str, description: str | None) -> bytes:
    """Build the initial compilable Typst proposal document.

    Args:
        title: Research workspace title.
        description: Optional project brief supplied during creation.

    Returns:
        UTF-8 encoded Typst source personalized for the workspace.
    """
    brief = description.strip() if description and description.strip() else title
    source = _DEFAULT_PROPOSAL_TYPST.substitute(
        project_title=_typst_string_literal(title),
        project_brief=_typst_string_literal(brief),
        proposal_sections=_proposal_assembly_block("proposal.typ"),
    )
    return source.encode("utf-8")


def _proposal_assembly_block(
    entry_path: str,
    section_paths: list[str] | None = None,
    *,
    include_bibliography: bool = False,
) -> str:
    """Build the managed Typst include block for a proposal entry.

    Args:
        entry_path: Project-relative path of the Typst entry document.
        section_paths: Optional subset of section paths that still need managed includes.
        include_bibliography: Whether to attach the generated BibTeX database.

    Returns:
        A marked, entry-relative Typst include block, or an empty string.
    """
    selected_paths = section_paths if section_paths is not None else list(_PROPOSAL_SECTION_SOURCES)
    if not selected_paths and not include_bibliography:
        return ""
    entry_parent = PurePosixPath(entry_path).parent.as_posix()
    include_lines = []
    grouped_paths = {
        "sections/01-rationale.typ": (
            "（一）立项依据：",
            "（为什么要开展此项研究，研究的科学技术价值如何）",
        ),
        "sections/04-objectives.typ": (
            "（二）研究内容：",
            "（提纲不做限制，请按照研究工作的自身逻辑撰写。应提炼出特色与创新点、年度研究计划）",
        ),
        "sections/06-feasibility.typ": (
            "（三）研究基础：",
            "",
        ),
    }
    for section_path in selected_paths:
        if section_path in grouped_paths:
            title, note = grouped_paths[section_path]
            include_lines.append(f"#heading(level: 1)[{title}{note}]")
        relative_path = posixpath.relpath(section_path, entry_parent)
        include_lines.append(f'#include "{relative_path}"')
    if include_bibliography:
        bibliography_path = posixpath.relpath("references.bib", entry_parent)
        include_lines.append(f'#bibliography("{bibliography_path}")')
    return "\n".join([_PROPOSAL_ASSEMBLY_START, *include_lines, _PROPOSAL_ASSEMBLY_END])


def ensure_proposal_assembly(
    entries: list[tuple[str, bytes]],
    entry_path: str,
) -> list[tuple[str, bytes]]:
    """Keep staged proposal sections present and connected to the Typst entry.

    Existing user-authored includes remain untouched. Only missing section includes are
    placed inside a backend-managed block, making the operation idempotent while still
    allowing the formatting and final-review stages to own the surrounding document.

    Args:
        entries: Current project source files.
        entry_path: Project-relative Typst entry document.

    Returns:
        Source files with missing section placeholders and includes added.

    Raises:
        ValueError: If the entry document is missing or is not UTF-8 Typst source.
    """
    entry_map = dict(entries)
    raw_entry = entry_map.get(entry_path)
    if raw_entry is None:
        raise ValueError("Proposal entry document is missing")
    try:
        source = raw_entry.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("Proposal entry document must use UTF-8") from exc

    managed_pattern = re.compile(
        rf"\n?{re.escape(_PROPOSAL_ASSEMBLY_START)}.*?" rf"{re.escape(_PROPOSAL_ASSEMBLY_END)}\n?",
        flags=re.DOTALL,
    )
    source_without_managed = managed_pattern.sub("\n", source).rstrip()
    entry_parent = PurePosixPath(entry_path).parent.as_posix()
    missing_paths = []
    for section_path, placeholder in _PROPOSAL_SECTION_SOURCES.items():
        entry_map.setdefault(section_path, placeholder.encode("utf-8"))
        relative_path = posixpath.relpath(section_path, entry_parent)
        include_pattern = re.compile(rf'#include\s+"{re.escape(relative_path)}"')
        if include_pattern.search(source_without_managed) is None:
            missing_paths.append(section_path)

    bibliography_path = posixpath.relpath("references.bib", entry_parent)
    bibliography_pattern = re.compile(rf'#bibliography\(\s*"{re.escape(bibliography_path)}"')
    include_bibliography = (
        bool(entry_map.get("references.bib", b"").strip())
        and bibliography_pattern.search(source_without_managed) is None
    )
    managed_block = _proposal_assembly_block(
        entry_path,
        missing_paths,
        include_bibliography=include_bibliography,
    )
    if managed_block:
        source_without_managed = f"{source_without_managed}\n\n{managed_block}"
    entry_map[entry_path] = f"{source_without_managed}\n".encode()
    return list(entry_map.items())


def _validate_zip_path(raw: str) -> PurePosixPath:
    return safe_archive_path(raw)


def _proposal_formatting_entry(manifest: list[str], requested_path: str | None) -> str:
    """Choose the Typst entry that the proposal formatting stage owns.

    Args:
        manifest: Current project source paths.
        requested_path: Optional entry explicitly selected by the client.

    Returns:
        An existing Typst entry or a safe path for a new proposal entry.

    Raises:
        HTTPException: If the requested entry is unsafe or is not a Typst file.
    """
    if requested_path:
        entry = _validate_zip_path(requested_path).as_posix()
        if PurePosixPath(entry).suffix.lower() not in {".typ", ".md", ".markdown"}:
            raise HTTPException(status_code=409, detail="Select a Markdown or Typst proposal entry")
        return entry
    for preferred in ("proposal.md", "main.md"):
        if preferred in manifest:
            return preferred

    typst_paths = sorted(path for path in manifest if PurePosixPath(path).suffix.lower() == ".typ")
    for preferred in ("proposal.typ", "main.typ"):
        if preferred in typst_paths:
            return preferred
    return typst_paths[0] if typst_paths else "proposal.typ"


def _validate_markdown_content(data: bytes) -> None:
    """Keep a standalone Markdown source readable without rewriting its bytes."""
    try:
        content = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=400, detail="Markdown source must use UTF-8") from exc
    if not content.strip():
        raise HTTPException(status_code=400, detail="Paper source cannot be empty")


def validate_paper_source(filename: str, data: bytes) -> ValidatedPaperSource:
    """Validate one upload and normalize archives into a readable source bundle."""
    _validate_zip_path(filename)
    safe_name = _safe_upload_name(filename)
    suffix = PurePosixPath(safe_name).suffix.lower()
    if suffix == ".pdf":
        raise HTTPException(
            status_code=400,
            detail="PDF is not parsed directly. Convert it with MinerU and upload Markdown or a LaTeX ZIP.",
        )
    if not data:
        raise HTTPException(status_code=400, detail="Paper source cannot be empty")
    if len(data) > MAX_PAPER_SOURCE_BYTES:
        raise HTTPException(status_code=413, detail="Paper source cannot exceed 100 MiB")
    if suffix in _MARKDOWN_SUFFIXES:
        _validate_markdown_content(data)
        kind: schemas.PaperSourceKind = "markdown"
        manifest = [safe_name]
    elif is_paper_archive(safe_name):
        return validate_paper_source_batch([(filename, data)])
    else:
        raise HTTPException(
            status_code=400,
            detail="Upload Typst, Markdown, or LaTeX files, or a ZIP, TAR, TAR.GZ, or TGZ archive",
        )
    return ValidatedPaperSource(
        filename=safe_name,
        kind=kind,
        data=data,
        content_hash=hashlib.sha256(data).hexdigest(),
        manifest=manifest,
    )


def apply_metric_selection(
    metrics: list[schemas.PaperMetricDraft],
    selections: list[schemas.PaperMetricSelection],
) -> list[schemas.PaperMetricDraft]:
    """Apply user choices while preventing baseline removal or unknown keys."""
    indexed = {metric.key: metric.model_copy(deep=True) for metric in metrics}
    if len(indexed) != len(metrics):
        raise HTTPException(status_code=400, detail="Metric keys must be unique")
    for selection in selections:
        metric = indexed.get(selection.key)
        if metric is None:
            raise HTTPException(status_code=400, detail=f"Unknown paper metric: {selection.key}")
        if metric.locked and not selection.selected:
            raise HTTPException(status_code=400, detail="Reviewer baseline metrics cannot be disabled")
        metric.selected = True if metric.locked else selection.selected
        metric.weight = selection.weight
    for metric in indexed.values():
        if metric.source == "reviewer_baseline":
            metric.locked = True
            metric.selected = True
    return [indexed[metric.key] for metric in metrics]


def _metric_key(name: str, index: int, prefix: str = "review") -> str:
    key = _NON_METRIC_KEY.sub("_", name.casefold()).strip("_")
    if not key or not key[0].isalpha():
        key = f"criterion_{index + 1}"
    return f"{prefix}_{key}"[:64]


def derive_reviewer_baseline_metrics(
    content: str,
    *,
    reviewer_label: str = "Reviewer",
) -> list[schemas.PaperMetricDraft]:
    """Normalize structured dimensions or retain reviewer Markdown as a baseline."""
    stripped = content.strip()
    if not stripped:
        raise HTTPException(status_code=400, detail="Reviewer feedback cannot be empty")
    payload: Any = None
    try:
        payload = json.loads(stripped)
    except json.JSONDecodeError:
        payload = None
    raw_dimensions = []
    if isinstance(payload, dict):
        candidate = payload.get("dimensions") or payload.get("criteria")
        if isinstance(candidate, list):
            raw_dimensions = candidate
    metrics: list[schemas.PaperMetricDraft] = []
    used_keys: set[str] = set()
    for index, item in enumerate(raw_dimensions):
        if not isinstance(item, dict):
            continue
        title = str(item.get("name") or item.get("title") or f"Criterion {index + 1}").strip()
        description = str(item.get("feedback") or item.get("description") or item.get("comment") or "").strip()
        if not description:
            continue
        key = _metric_key(title, index)
        while key in used_keys:
            key = f"{key[:58]}_{index + 1}"
        used_keys.add(key)
        metrics.append(
            schemas.PaperMetricDraft(
                key=key,
                title=title[:255],
                description=description[:4_000],
                source="reviewer_baseline",
                selected=True,
                locked=True,
                weight=1,
                provenance=[reviewer_label],
            )
        )
    if metrics:
        return metrics
    return [
        schemas.PaperMetricDraft(
            key=f"review_{hashlib.sha256(stripped.encode()).hexdigest()[:12]}",
            title=f"{reviewer_label} feedback compliance"[:255],
            description=stripped[:4_000],
            source="reviewer_baseline",
            selected=True,
            locked=True,
            weight=1,
            provenance=[reviewer_label],
        )
    ]


def aggregate_judge_scores(
    results: list[dict[str, Any]],
    *,
    weights: dict[str, float] | None = None,
) -> schemas.PaperJudgeAggregate:
    """Aggregate judges per namespace using the user's selected weights."""
    if not results:
        raise HTTPException(status_code=400, detail="At least one Judge result is required")

    def aggregate_namespace(namespace: str) -> dict[str, float]:
        keys = sorted({key for result in results for key in result.get(namespace, {})})
        aggregated: dict[str, float] = {}
        for key in keys:
            values = [float(result[namespace][key]) for result in results if key in result.get(namespace, {})]
            if any(not math.isfinite(value) or value < 0 or value > 1 for value in values):
                raise HTTPException(status_code=400, detail="Judge scores must be between 0 and 1")
            aggregated[key] = sum(values) / len(values)
        return aggregated

    baseline = aggregate_namespace("baseline")
    if not baseline:
        raise HTTPException(status_code=400, detail="Judge results must include reviewer baseline scores")
    optional = aggregate_namespace("optional")
    metric_weights = weights or {}
    weighted_values: list[tuple[float, float]] = []
    for key, value in {**baseline, **optional}.items():
        weight = float(metric_weights.get(key, 1))
        if not math.isfinite(weight) or weight <= 0:
            raise HTTPException(status_code=400, detail="Paper metric weights must be positive")
        weighted_values.append((value, weight))
    overall = sum(value * weight for value, weight in weighted_values) / sum(
        weight for _value, weight in weighted_values
    )
    judge_means = []
    for result in results:
        scores = {**result.get("baseline", {}), **result.get("optional", {})}
        if scores:
            judge_weight = sum(float(metric_weights.get(key, 1)) for key in scores)
            judge_means.append(
                sum(float(value) * float(metric_weights.get(key, 1)) for key, value in scores.items()) / judge_weight
            )
    disagreement = max(judge_means) - min(judge_means) if judge_means else 0
    return schemas.PaperJudgeAggregate(
        baseline=baseline,
        optional=optional,
        overall=overall,
        disagreement=disagreement,
    )


def _owned_workspace(
    db: Session,
    user_id: uuid.UUID,
    workspace_id: uuid.UUID,
) -> models.PaperWorkspace:
    workspace = db.exec(
        select(models.PaperWorkspace).where(
            models.PaperWorkspace.id == workspace_id,
            models.PaperWorkspace.user_id == user_id,
        )
    ).first()
    if workspace is None:
        raise HTTPException(status_code=404, detail="Paper workspace not found")
    return workspace


def _owned_source_version(
    db: Session,
    user_id: uuid.UUID,
    source_version_id: uuid.UUID,
) -> tuple[models.PaperWorkspace, models.PaperSourceVersion]:
    row = db.exec(
        select(models.PaperWorkspace, models.PaperSourceVersion)
        .join(
            models.PaperSourceVersion,
            models.PaperSourceVersion.workspace_id == models.PaperWorkspace.id,
        )
        .where(
            models.PaperSourceVersion.id == source_version_id,
            models.PaperWorkspace.user_id == user_id,
        )
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Paper source version not found")
    return row


def _ensure_paper_workspace_source_mutable(
    db: Session,
    workspace_id: uuid.UUID,
    *,
    allow_versioned: bool = False,
) -> None:
    """Reject source mutations while an agent owns the project workspace."""
    workspace = db.get(models.PaperWorkspace, workspace_id)
    if allow_versioned and workspace is not None and workspace.mode in {"proposal", "manuscript"}:
        return
    active_run = db.exec(
        select(models.PaperAgentRun.id).where(
            models.PaperAgentRun.workspace_id == workspace_id,
            models.PaperAgentRun.status.in_(
                [
                    models.PaperAgentRunStatus.PENDING.value,
                    models.PaperAgentRunStatus.RUNNING.value,
                ]
            ),
        )
    ).first()
    if active_run is not None:
        raise HTTPException(
            status_code=409,
            detail="Stop the active research task before changing project files",
        )


def _guard_source_publication(
    db: Session,
    workspace: models.PaperWorkspace,
    parent: models.PaperSourceVersion | None,
    *,
    expected_content_hash: str | None = None,
) -> None:
    """Lock the workspace and reject publication based on an obsolete source.

    Args:
        db: Session holding the lock until the publication commits.
        workspace: Workspace receiving a new source version.
        parent: Source read before preparing the changes, or None for intake.
        expected_content_hash: Hash observed when the changes were prepared.

    Raises:
        HTTPException: If the active source or its content changed.
    """
    with db.no_autoflush:
        active_id = db.exec(
            select(models.PaperWorkspace.active_source_version_id)
            .where(models.PaperWorkspace.id == workspace.id)
            .with_for_update()
        ).one()
        if active_id != (parent.id if parent else None):
            raise HTTPException(status_code=409, detail="Research source changed; reload before publishing")
        if parent is not None:
            stored_hash = db.exec(
                select(models.PaperSourceVersion.content_hash).where(
                    models.PaperSourceVersion.id == parent.id,
                    models.PaperSourceVersion.workspace_id == workspace.id,
                )
            ).first()
            if stored_hash != (expected_content_hash if expected_content_hash is not None else parent.content_hash):
                raise HTTPException(status_code=409, detail="Research source content changed; reload before publishing")


def _rebase_source_associations(
    db: Session,
    workspace: models.PaperWorkspace,
    parent: models.PaperSourceVersion,
    source: models.PaperSourceVersion,
) -> None:
    """Carry author review identities and actionable targets to a new version."""
    for model in (models.PaperReview, models.PaperEvaluationMetric, models.PaperOptimizationTarget):
        for item in db.exec(
            select(model).where(model.workspace_id == workspace.id, model.source_version_id == parent.id)
        ).all():
            item.source_version_id = source.id
            db.add(item)
    boundary = db.exec(
        select(models.PaperBoundarySnapshot).where(models.PaperBoundarySnapshot.source_version_id == parent.id)
    ).first()
    if boundary is not None:
        copied = models.PaperBoundarySnapshot(
            **boundary.model_dump(exclude={"id", "source_version_id", "created_time", "updated_time"}),
            source_version_id=source.id,
        )
        db.add(copied)
        db.flush()
        for target in db.exec(
            select(models.PaperOptimizationTarget).where(
                models.PaperOptimizationTarget.source_version_id == source.id,
                models.PaperOptimizationTarget.boundary_id == boundary.id,
            )
        ).all():
            target.boundary_id = copied.id
            db.add(target)
    states = dict(workspace.proposal_stage_states or {})
    for stage, state in states.items():
        if isinstance(state, dict) and state.get("source_version_id") == str(parent.id):
            states[stage] = {**state, "source_version_id": str(source.id)}
    workspace.proposal_stage_states = states


def _create_source_version(
    db: Session,
    workspace: models.PaperWorkspace,
    payloads: list[tuple[str, bytes]],
    *,
    change_summary: str,
    parent: models.PaperSourceVersion | None = None,
    expected_content_hash: str | None = None,
    commit: bool = True,
) -> models.PaperSourceVersion:
    """Create a linked immutable source using the workspace's next version."""
    validated = validate_paper_source_batch(payloads)
    _guard_source_publication(db, workspace, parent, expected_content_hash=expected_content_hash)
    if commit and parent is not None and workspace.mode in {"proposal", "manuscript"}:
        from app.services.paper_revision_history import capture_revision

        if workspace.mode == "manuscript":
            # An author may have corrected the metadata while this upload was being read.
            db.refresh(workspace, attribute_names=["rebuttal_context"])
        capture_revision(db, workspace, origin="checkpoint", summary="Before source edit")
    current_version = db.exec(
        select(func.max(models.PaperSourceVersion.version)).where(
            models.PaperSourceVersion.workspace_id == workspace.id
        )
    ).one()
    source = models.PaperSourceVersion(
        workspace_id=workspace.id,
        version=int(current_version or 0) + 1,
        source_kind=validated.kind,
        filename=validated.filename,
        object_key="pending",
        content_hash=validated.content_hash,
        content_size=len(validated.data),
        manifest=validated.manifest,
        change_summary=change_summary[:500],
        parent_version_id=parent.id if parent else None,
    )
    source.object_key = f"paper/{workspace.user_id}/{workspace.id}/sources/{source.id}/current/" f"{validated.filename}"
    content_type = "text/markdown" if validated.kind == "markdown" else "application/zip"
    _storage().upload(source.object_key, validated.data, content_type=content_type)
    try:
        db.add(source)
        db.flush()
        if commit and parent is not None and workspace.mode == "manuscript":
            from app.services.paper_rebuttal_flow import rebind_unchanged_metadata

            rebind_unchanged_metadata(workspace, parent, source, payloads)
        workspace.active_source_version_id = source.id
        if parent is not None and workspace.mode in {"proposal", "manuscript"}:
            _rebase_source_associations(db, workspace, parent, source)
        db.add(workspace)
        if commit:
            if workspace.mode in {"proposal", "manuscript"}:
                from app.services.paper_revision_history import capture_revision

                capture_revision(db, workspace, origin="author", summary=change_summary)
            db.commit()
            db.refresh(source)
            db.refresh(workspace)
    except Exception:
        db.rollback()
        _storage().delete(source.object_key)
        raise
    if commit:
        _sync_paper_workspace_source_best_effort(workspace, source)
    return source


def import_arxiv_source_version(
    db: Session,
    workspace: models.PaperWorkspace,
    paper_id: str,
) -> models.PaperSourceVersion:
    """Import a locally downloaded arXiv paper as the first durable source.

    Args:
        db: Active database session.
        workspace: Owned AutoDiscovery workspace.
        paper_id: arXiv identifier already downloaded by the workspace MCP.

    Returns:
        Newly active paper source version.

    Raises:
        HTTPException: If the paper is missing, unsafe, or already imported.
    """
    if workspace.mode != models.ResearchWorkspaceMode.ALGORITHM.value:
        raise HTTPException(status_code=409, detail="arXiv intake is only available in AutoDiscovery")
    if workspace.active_source_version_id is not None:
        raise HTTPException(status_code=409, detail="A paper source is already active")
    identifier = paper_id.strip()
    if not re.fullmatch(r"(?:\d{4}\.\d{4,5}|[A-Za-z-]+(?:/[A-Za-z-]+)?/\d{7})(?:v\d+)?", identifier):
        raise HTTPException(status_code=400, detail="Invalid arXiv paper ID")
    bare_id = re.sub(r"v\d+$", "", identifier)
    project_root = paper_workspace_root(workspace.user_id, workspace.id)
    research_root = project_root / ".research"
    arxiv_root = research_root / "arxiv"
    if research_root.is_symlink() or arxiv_root.is_symlink():
        raise HTTPException(status_code=400, detail="Unsafe arXiv storage path")
    source_path = arxiv_root / f"{bare_id.replace('/', '__')}.md"
    if source_path.is_symlink() or not source_path.is_file():
        raise HTTPException(status_code=404, detail="Download the arXiv paper before importing it")
    try:
        source_path.resolve().relative_to(project_root.resolve())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Unsafe arXiv paper path") from exc
    with source_path.open("rb") as stream:
        data = stream.read(MAX_PAPER_SOURCE_BYTES + 1)
    if len(data) > MAX_PAPER_SOURCE_BYTES:
        raise HTTPException(status_code=413, detail="arXiv paper exceeds the source size limit")
    try:
        content = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=400, detail="Downloaded arXiv paper is not Markdown") from exc
    if not content.strip():
        raise HTTPException(status_code=400, detail="Downloaded arXiv paper is empty")
    imported = f"Source: https://arxiv.org/abs/{bare_id}\n\n{content}".encode()
    source = _create_source_version(
        db,
        workspace,
        [("paper.md", imported)],
        change_summary=f"Imported arXiv paper {bare_id}",
    )
    return source


def create_workspace(
    db: Session,
    current_user: models.User,
    request: schemas.PaperWorkspaceCreate,
) -> models.PaperWorkspace:
    """Create a research workspace independently from normal projects."""
    title = request.title.strip()
    workspace = models.PaperWorkspace(
        user_id=current_user.id,
        title=title,
        mode=request.mode,
        description=request.description.strip() if request.description else None,
    )
    db.add(workspace)
    if request.mode == models.ResearchWorkspaceMode.PROPOSAL.value:
        db.flush()
        from app.services.paper_proposal import DEFAULT_PROPOSAL_ENTRY
        from app.services.paper_rendering import default_markdown_proposal
        from app.services.paper_templates import default_template_entries

        workspace.proposal_entry_path = DEFAULT_PROPOSAL_ENTRY
        initial_resources = dict(default_markdown_proposal(title, request.description))
        initial_resources.pop(_PROPOSAL_STYLE_PATH, None)
        initial_resources.update(default_template_entries(title))
        initial_entries = list(initial_resources.items())
        _create_source_version(
            db,
            workspace,
            initial_entries,
            change_summary="Initialized description-driven proposal workspace",
        )
    else:
        db.commit()
    db.refresh(workspace)
    return workspace


def list_workspaces(
    db: Session,
    current_user: models.User,
    *,
    skip: int,
    limit: int,
    search: str | None,
) -> schemas.PaperWorkspaceList:
    """List only workspaces owned by the current user."""
    statement = select(models.PaperWorkspace).where(models.PaperWorkspace.user_id == current_user.id)
    count_statement = (
        select(func.count()).select_from(models.PaperWorkspace).where(models.PaperWorkspace.user_id == current_user.id)
    )
    if search and search.strip():
        pattern = f"%{search.strip()}%"
        predicate = col(models.PaperWorkspace.title).ilike(pattern)
        statement = statement.where(predicate)
        count_statement = count_statement.where(predicate)
    total = int(db.exec(count_statement).one())
    items = list(
        db.exec(statement.order_by(col(models.PaperWorkspace.updated_time).desc()).offset(skip).limit(limit)).all()
    )
    return schemas.PaperWorkspaceList(items=items, total=total, skip=skip, limit=limit)


def update_workspace(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: schemas.PaperWorkspaceUpdate,
) -> models.PaperWorkspace:
    """Update user-controlled workspace metadata."""
    workspace = _owned_workspace(db, current_user.id, workspace_id)
    changes = request.model_dump(exclude_unset=True)
    if "title" in changes and changes["title"] is not None:
        changes["title"] = changes["title"].strip()
    if "description" in changes and changes["description"] is not None:
        changes["description"] = changes["description"].strip() or None
    if "conversation_preferences" in changes:
        preferences = changes["conversation_preferences"]
        preferences["additional_guidance"] = preferences.get("additional_guidance", "").strip()
    for key, value in changes.items():
        setattr(workspace, key, value)
    db.add(workspace)
    db.commit()
    db.refresh(workspace)
    return workspace


async def upload_source_version(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    uploads: list[UploadFile],
    relative_paths: list[str] | None = None,
) -> models.PaperSourceVersion:
    """Add or replace files in the workspace's current paper source."""
    workspace = _owned_workspace(db, current_user.id, workspace_id)
    _ensure_paper_workspace_source_mutable(db, workspace.id, allow_versioned=True)
    if relative_paths is not None and len(relative_paths) != len(uploads):
        raise HTTPException(status_code=400, detail="File path metadata does not match uploaded files")
    payloads: list[tuple[str, bytes]] = []
    total_size = 0
    for index, upload in enumerate(uploads):
        try:
            data = await upload.read(MAX_PAPER_SOURCE_BYTES + 1)
        finally:
            await upload.close()
        total_size += len(data)
        if total_size > MAX_PAPER_SOURCE_BYTES:
            raise HTTPException(status_code=413, detail="Paper source cannot exceed 100 MiB")
        path = relative_paths[index] if relative_paths is not None else (upload.filename or "paper.md")
        payloads.append((path, data))
    parent = (
        db.get(models.PaperSourceVersion, workspace.active_source_version_id)
        if workspace.active_source_version_id is not None
        else None
    )
    incoming = _expand_upload_entries(payloads, require_primary_source=False)
    _guard_proposal_log_mutation(workspace, (path for path, _data in incoming))
    if parent is not None:
        merged = dict(_source_entries(parent))
        for path, data in incoming:
            parts = PurePosixPath(path).parts
            for depth in range(1, len(parts)):
                marker = PurePosixPath(*parts[:depth], PAPER_DIRECTORY_MARKER).as_posix()
                merged.pop(marker, None)
            merged[path] = data
        _validate_source_entries(list(merged.items()))
        if workspace.mode == models.ResearchWorkspaceMode.PROPOSAL.value:
            _stale_proposal_stages(workspace, "formatting")
        elif workspace.mode == models.ResearchWorkspaceMode.MANUSCRIPT.value:
            _stale_proposal_stages(workspace, "rebuttal_baseline")
        elif workspace.mode == models.ResearchWorkspaceMode.ALGORITHM.value:
            _stale_proposal_stages(workspace, "discovery_baseline")
        return _persist_source_entries(
            db,
            workspace,
            parent,
            list(merged.items()),
            change_summary=f"Added or replaced {len(incoming)} source file(s)",
        )
    return _create_source_version(
        db,
        workspace,
        incoming,
        change_summary=f"Uploaded {len(incoming)} source file(s)",
    )


def _source_entries(source: models.PaperSourceVersion) -> list[tuple[str, bytes]]:
    """Read the current source object into validated relative-path entries."""
    data = _storage().download(source.object_key)
    if source.source_kind == models.PaperSourceKind.MARKDOWN.value:
        return [(source.filename, data)]
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=500, detail="Stored paper source is not a valid archive") from exc
    entries: list[tuple[str, bytes]] = []
    for name in source.manifest:
        safe_name = _validate_zip_path(name).as_posix()
        try:
            entries.append((safe_name, archive.read(safe_name)))
        except KeyError as exc:
            raise HTTPException(status_code=500, detail="Stored paper manifest is incomplete") from exc
    return entries


def sync_paper_workspace_source(
    workspace: models.PaperWorkspace,
    source: models.PaperSourceVersion,
    entries: list[tuple[str, bytes]] | None = None,
    *,
    preserve_unpublished: bool = False,
) -> Path:
    """Synchronize saved source, optionally preserving unpublished runtime work.

    Args:
        workspace: Owned workspace whose source is mounted into the runtime.
        source: Immutable saved source used as the next synchronization baseline.
        entries: Optional source bytes already read by a committed-source caller.
        preserve_unpublished: Reconcile local work during ordinary runtime preparation.

    Returns:
        The synchronized workspace source directory.

    Raises:
        HTTPException: If safe reconciliation needs the author to resolve a conflict.
    """
    source_root = paper_workspace_source_dir(workspace.user_id, workspace.id)
    try:
        return sync_runtime_source(
            source_root,
            entries if entries is not None else _source_entries(source),
            source_id=str(source.id),
            preserve_unpublished=preserve_unpublished,
        )
    except SourceSyncConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "WORKSPACE_SOURCE_CONFLICT",
                "message": str(exc),
                "retryable": False,
                "paths": list(exc.paths),
                "reason": exc.reason,
            },
        ) from exc


def sync_paper_workspace_reviews(
    db: Session,
    workspace: models.PaperWorkspace,
    source: models.PaperSourceVersion,
) -> Path:
    """Mirror active reviewer feedback into the runtime's read-only context."""
    research_root = paper_workspace_root(workspace.user_id, workspace.id) / ".research"
    reviews_root = research_root / "reviews"
    staging = research_root / f".reviews-{uuid.uuid4().hex}.tmp"
    staging.mkdir(parents=True, exist_ok=True)
    reviews = list(
        db.exec(
            select(models.PaperReview)
            .where(
                models.PaperReview.workspace_id == workspace.id,
                models.PaperReview.source_version_id == source.id,
            )
            .order_by(models.PaperReview.created_time)
        ).all()
    )
    index: list[dict[str, str | None]] = []
    try:
        for review in reviews:
            filename = f"{review.id}.md"
            (staging / filename).write_bytes(_storage().download(review.object_key))
            index.append(
                {
                    "review_id": str(review.id),
                    "reviewer_id": str(review.id),
                    "display_label": review.reviewer_label,
                    "title": review.title,
                    "source_system": review.source_system,
                    "path": f"/workspace/.research/reviews/{filename}",
                }
            )
        (staging / "index.json").write_text(
            json.dumps({"reviews": index}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        for path in [staging, *staging.rglob("*")]:
            path.chmod(0o777 if path.is_dir() else 0o444)
            try:
                os.chown(path, 65534, 65534)
            except PermissionError:
                pass
        if reviews_root.exists() or reviews_root.is_symlink():
            if reviews_root.is_symlink():
                reviews_root.unlink()
            else:
                shutil.rmtree(reviews_root)
        staging.replace(reviews_root)
        research_root.chmod(0o777)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return reviews_root


def sync_paper_workspace_rebuttal_context(workspace: models.PaperWorkspace) -> Path:
    """Expose persisted rebuttal artifacts to later read-only stages."""
    rebuttal_root = paper_workspace_root(workspace.user_id, workspace.id) / ".research" / "rebuttal"
    rebuttal_root.mkdir(parents=True, exist_ok=True)
    target = rebuttal_root / "context.json"
    temporary = rebuttal_root / f".context-{uuid.uuid4().hex}.tmp"
    temporary.write_text(
        json.dumps(
            {
                "context": workspace.rebuttal_context or {},
                "entries": workspace.rebuttal_entries or [],
                "stage_states": workspace.proposal_stage_states or {},
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    temporary.chmod(0o444)
    try:
        os.chown(temporary, 65534, 65534)
    except PermissionError:
        pass
    temporary.replace(target)
    rebuttal_root.chmod(0o777)
    return target


def _sync_paper_workspace_source_best_effort(
    workspace: models.PaperWorkspace,
    source: models.PaperSourceVersion,
    entries: list[tuple[str, bytes]] | None = None,
) -> None:
    """Keep the local project mirror current without invalidating RustFS writes."""
    try:
        sync_paper_workspace_source(workspace, source, entries)
    except Exception:  # noqa: BLE001
        logger.warning(
            "Could not refresh local paper workspace source: workspace={}",
            workspace.id,
            exc_info=True,
        )


def _persist_source_entries(
    db: Session,
    workspace: models.PaperWorkspace,
    parent: models.PaperSourceVersion,
    entries: list[tuple[str, bytes]],
    *,
    change_summary: str,
    expected_content_hash: str | None = None,
    commit: bool = True,
) -> models.PaperSourceVersion:
    """Version author sources, preserving the legacy mutable algorithm flow.

    Args:
        db: Active database session.
        workspace: Workspace whose active source will advance.
        parent: Source version used to prepare the replacement.
        entries: Complete replacement tree with safe relative paths.
        change_summary: Description recorded on the resulting version.
        expected_content_hash: Optional hash observed before preparing changes.
        commit: Whether to commit and mirror now or join the caller's transaction.

    Returns:
        The newly active source, or the legacy mutable source in algorithm mode.
    """
    if workspace.mode in {"proposal", "manuscript"}:
        return _create_source_version(
            db,
            workspace,
            entries,
            change_summary=change_summary,
            parent=parent,
            expected_content_hash=expected_content_hash,
            commit=commit,
        )
    validated = validate_paper_source_batch(entries)
    previous_data = _storage().download(parent.object_key)
    previous_content_type = (
        "text/markdown" if parent.source_kind == models.PaperSourceKind.MARKDOWN.value else "application/zip"
    )
    content_type = "text/markdown" if validated.kind == "markdown" else "application/zip"
    _storage().upload(parent.object_key, validated.data, content_type=content_type)
    try:
        parent.source_kind = validated.kind
        parent.filename = validated.filename
        parent.content_hash = validated.content_hash
        parent.content_size = len(validated.data)
        parent.manifest = validated.manifest
        parent.change_summary = change_summary[:500]
        workspace.active_source_version_id = parent.id
        db.add(parent)
        db.add(workspace)
        db.commit()
        db.refresh(parent)
    except Exception:
        db.rollback()
        _storage().upload(parent.object_key, previous_data, content_type=previous_content_type)
        raise
    _sync_paper_workspace_source_best_effort(
        workspace,
        parent,
        [(path.as_posix(), data) for path, data in _validate_source_entries(entries)],
    )
    return parent


def delete_source_path(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
    request: schemas.PaperSourcePathDeleteRequest,
) -> models.PaperSourceVersion | None:
    """Remove a file or directory prefix from the current paper source."""
    workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    _ensure_paper_workspace_source_mutable(db, workspace.id, allow_versioned=True)
    _guard_source_publication(db, workspace, source)
    path = _validate_zip_path(request.path.strip().rstrip("/")).as_posix()
    _guard_proposal_log_mutation(workspace, (path,))
    if workspace.mode == models.ResearchWorkspaceMode.PROPOSAL.value:
        protected_paths = [
            candidate for candidate in [workspace.proposal_entry_path, *_PROPOSAL_GENERATED_PATHS] if candidate
        ]
        if any(
            _is_generated_proposal_path(workspace, candidate)
            and (candidate == path or candidate.startswith(f"{path}/"))
            for candidate in protected_paths
        ):
            raise HTTPException(
                status_code=409,
                detail="System-generated proposal files cannot be deleted",
            )
    entries = _source_entries(source)
    retained = [(name, data) for name, data in entries if name != path and not name.startswith(f"{path}/")]
    removed_paths = [name for name, _data in entries if name == path or name.startswith(f"{path}/")]
    if len(retained) == len(entries):
        raise HTTPException(status_code=404, detail="Paper source path not found")
    if workspace.mode == models.ResearchWorkspaceMode.PROPOSAL.value:
        affected_stage = min(
            (_proposal_stage_for_source_path(workspace, candidate) for candidate in removed_paths),
            key=paper_workflow.get_research_workflow(workspace.mode).stages.index,
        )
        _stale_proposal_stages(workspace, affected_stage)
        if workspace.proposal_entry_path in removed_paths:
            workspace.proposal_foundation = None
            workspace.proposal_entry_path = None
            workspace.proposal_stage_states = {}
    elif workspace.mode == models.ResearchWorkspaceMode.MANUSCRIPT.value:
        _stale_proposal_stages(workspace, "rebuttal_baseline")
    elif workspace.mode == models.ResearchWorkspaceMode.ALGORITHM.value:
        _stale_proposal_stages(workspace, "discovery_baseline")
    if not retained:
        if workspace.mode in {"proposal", "manuscript"}:
            workspace.active_source_version_id = None
            workspace.proposal_stage_states = {}
            db.add(workspace)
            db.commit()
            source_root = paper_workspace_source_dir(current_user.id, workspace.id)
            if source_root.is_symlink():
                source_root.unlink()
            elif source_root.exists():
                shutil.rmtree(source_root)
            return None
        object_keys = [source.object_key]
        source_runs = list(
            db.exec(select(models.PaperAgentRun).where(models.PaperAgentRun.source_version_id == source.id)).all()
        )
        object_keys.extend(
            item.object_key
            for item in db.exec(
                select(models.PaperReview).where(models.PaperReview.source_version_id == source.id)
            ).all()
        )
        object_keys.extend(
            item.patch_object_key
            for item in db.exec(
                select(models.PaperRevisionCandidate).where(
                    models.PaperRevisionCandidate.source_version_id == source.id
                )
            ).all()
        )
        object_keys.extend(item.artifact_object_key for item in source_runs if item.artifact_object_key)
        workspace.active_source_version_id = None
        workspace.proposal_foundation = None
        workspace.proposal_entry_path = None
        workspace.proposal_stage_states = {}
        workspace.rebuttal_context = {}
        workspace.rebuttal_entries = []
        db.add(workspace)
        db.delete(source)
        db.commit()
        _storage().delete_many(object_keys)
        source_root = paper_workspace_source_dir(current_user.id, workspace.id)
        if source_root.is_symlink():
            source_root.unlink()
        elif source_root.exists():
            shutil.rmtree(source_root)
        return None
    return _persist_source_entries(
        db,
        workspace,
        source,
        retained,
        change_summary=f"Removed {path}",
    )


def get_source_file(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
    path_raw: str,
) -> schemas.PaperSourceFileResponse:
    """Return one UTF-8 source file after ownership and manifest checks."""
    _workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    path = _validate_zip_path(path_raw).as_posix()
    entries = dict(_source_entries(source))
    if path not in entries:
        raise HTTPException(status_code=404, detail="Paper source file not found")
    if (
        PurePosixPath(path).suffix.lower() not in _PAPER_TEXT_SUFFIXES
        and PurePosixPath(path).name.upper() not in _PAPER_TEXT_FILENAMES
    ):
        raise HTTPException(status_code=415, detail="This paper asset cannot be edited as text")
    try:
        content = entries[path].decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=415, detail="Paper source file is not UTF-8 text") from exc
    return schemas.PaperSourceFileResponse(
        source_version_id=source.id,
        path=path,
        content=content,
    )


def update_source_file(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
    request: schemas.PaperSourceFileUpdateRequest,
) -> models.PaperSourceVersion:
    """Replace one text file in the current paper source."""
    workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    _ensure_paper_workspace_source_mutable(db, workspace.id, allow_versioned=True)
    _guard_source_publication(db, workspace, source)
    path = _validate_zip_path(request.path).as_posix()
    _guard_proposal_log_mutation(workspace, (path,))
    entries = dict(_source_entries(source))
    if path not in entries:
        raise HTTPException(status_code=404, detail="Paper source file not found")
    if (
        PurePosixPath(path).suffix.lower() not in _PAPER_TEXT_SUFFIXES
        and PurePosixPath(path).name.upper() not in _PAPER_TEXT_FILENAMES
    ):
        raise HTTPException(status_code=415, detail="This paper asset cannot be edited as text")
    encoded = request.content.encode("utf-8")
    if not encoded:
        raise HTTPException(status_code=400, detail="Paper source file cannot be empty")
    entries[path] = encoded
    if workspace.mode == models.ResearchWorkspaceMode.PROPOSAL.value:
        affected_stage = _proposal_stage_for_source_edit(
            workspace,
            path,
            request.workflow_stage,
        )
        _stale_proposal_stages(workspace, affected_stage)
    elif workspace.mode == models.ResearchWorkspaceMode.MANUSCRIPT.value:
        _stale_proposal_stages(workspace, "rebuttal_baseline")
    elif workspace.mode == models.ResearchWorkspaceMode.ALGORITHM.value:
        _stale_proposal_stages(workspace, "discovery_baseline")
    return _persist_source_entries(
        db,
        workspace,
        source,
        list(entries.items()),
        change_summary=f"Edited {path}",
    )


def export_source_version(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
) -> schemas.PaperExportResponse:
    """Return an authenticated same-origin download for the working source."""
    _workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    filename = source.filename if source.source_kind == "markdown" else "paper-source.zip"
    return schemas.PaperExportResponse(
        url=f"/api/v1/llm4ad/papers/source-versions/{source.id}/download",
        filename=filename,
    )


def download_source_version(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
) -> tuple[bytes, str]:
    """Download an owned working source through the authenticated backend."""
    _workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    filename = source.filename if source.source_kind == "markdown" else "paper-source.zip"
    return _storage().download(source.object_key), filename


def restore_source_version(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
    *,
    expected_source_version_id: uuid.UUID | None,
    expected_content_hash: str | None = None,
) -> models.PaperSourceVersion:
    """Restore historical bytes as a new version without reactivating history.

    Args:
        db: Active database session.
        current_user: Owner requesting the restore.
        source_version_id: Historical source to copy.
        expected_source_version_id: Active revision observed by the author.
        expected_content_hash: Optional active revision content guard.

    Returns:
        A new active version linked to the previously active source.

    Raises:
        HTTPException: If ownership or the active revision changed.
    """
    workspace, historical = _owned_source_version(db, current_user.id, source_version_id)
    if workspace.active_source_version_id != expected_source_version_id:
        raise HTTPException(status_code=409, detail="Research source changed; reload before restoring")
    _ensure_paper_workspace_source_mutable(db, workspace.id, allow_versioned=True)
    parent = db.get(models.PaperSourceVersion, expected_source_version_id) if expected_source_version_id else None
    _guard_source_publication(db, workspace, parent, expected_content_hash=expected_content_hash)
    for stage in paper_workflow.get_research_workflow(workspace.mode).stages:
        _stale_proposal_stages(workspace, stage)
    restored = _create_source_version(
        db,
        workspace,
        _source_entries(historical),
        parent=parent,
        expected_content_hash=expected_content_hash,
        change_summary=f"Restored source version {historical.version}",
        commit=False,
    )
    if parent is None:
        restored.parent_version_id = historical.id
        _rebase_source_associations(db, workspace, historical, restored)
    try:
        db.add(restored)
        from app.services.paper_revision_history import capture_revision

        capture_revision(db, workspace, origin="restore", summary=f"Restored source version {historical.version}")
        db.commit()
    except Exception:
        db.rollback()
        _storage().delete(restored.object_key)
        raise
    _sync_paper_workspace_source_best_effort(workspace, restored)
    return restored


def _proposal_changes_need_approval(
    workspace: models.PaperWorkspace,
    previous_entries: list[tuple[str, bytes]],
    entries: list[tuple[str, bytes]],
) -> bool:
    """Require consent before an agent replaces existing non-template content."""
    previous, current = dict(previous_entries), dict(entries)
    templates = {path: data.encode() for path, data in _PROPOSAL_SECTION_SOURCES.items()}
    templates[_PROPOSAL_STYLE_PATH] = _PROPOSAL_STYLE_SOURCE
    if workspace.proposal_entry_path and workspace.proposal_entry_path.endswith((".md", ".markdown")):
        from app.services.paper_rendering import default_markdown_proposal

        templates.update(dict(default_markdown_proposal(workspace.title, workspace.description)))
    elif workspace.proposal_entry_path:
        templates[workspace.proposal_entry_path] = dict(
            ensure_proposal_assembly(
                [
                    (workspace.proposal_entry_path, _default_proposal_source(workspace.title, workspace.description)),
                    (_PROPOSAL_STYLE_PATH, _PROPOSAL_STYLE_SOURCE),
                ],
                workspace.proposal_entry_path,
            )
        )[workspace.proposal_entry_path]
    return any(
        path != PROPOSAL_LOG_PATH and previous[path] != current.get(path) and previous[path] != templates.get(path)
        for path in previous
    )


def _create_source_revision_candidate(
    db: Session,
    workspace: models.PaperWorkspace,
    parent: models.PaperSourceVersion,
    entries: list[tuple[str, bytes]],
    *,
    title: str,
    summary: str,
    publication: dict[str, Any],
    run_id: uuid.UUID,
) -> models.PaperRevisionCandidate:
    """Stage a complete file diff for explicit approval within the transaction."""
    _guard_source_publication(db, workspace, parent)
    validate_paper_source_batch(entries)
    previous, current = dict(_source_entries(parent)), dict(entries)
    files = []
    for path in sorted(previous.keys() | current.keys()):
        if previous.get(path) == current.get(path):
            continue
        file_diff = {
            "path": path,
            "original": base64.b64encode(previous[path]).decode() if path in previous else None,
            "replacement": base64.b64encode(current[path]).decode() if path in current else None,
        }
        try:
            file_diff["original_text"] = previous[path].decode("utf-8") if path in previous else None
            file_diff["replacement_text"] = current[path].decode("utf-8") if path in current else None
        except UnicodeDecodeError:
            file_diff.pop("original_text", None)
        files.append(file_diff)
    candidate = models.PaperRevisionCandidate(
        workspace_id=workspace.id,
        source_version_id=parent.id,
        run_id=run_id,
        title=title[:255],
        summary=summary,
        patch_object_key="pending",
    )
    candidate.patch_object_key = f"paper/{workspace.user_id}/{workspace.id}/candidates/{candidate.id}.json"
    payload = {
        "schema_version": "paper-source-diff-v1",
        "source_version_id": str(parent.id),
        "content_hash": parent.content_hash,
        "files": files,
        "publication": publication,
    }
    _storage().upload(
        candidate.patch_object_key,
        json.dumps(payload, ensure_ascii=False, indent=2).encode(),
        content_type="application/json",
    )
    db.add(candidate)
    db.flush()
    return candidate


def update_model_binding(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: schemas.PaperModelBindingUpdate,
) -> schemas.PaperModelBindingResponse:
    """Validate and persist the model used by paper analysis runs."""
    from app.services import knowledge_service

    workspace = _owned_workspace(db, current_user.id, workspace_id)
    provider = db.get(models.LLMProvider, request.provider_id)
    knowledge_service.validate_parser_binding(provider, current_user.id, request.model_name)
    workspace.analysis_provider_id = request.provider_id
    workspace.analysis_model_name = request.model_name
    workspace.analysis_context_window_tokens = request.context_window_tokens
    workspace.analysis_max_output_tokens = request.max_output_tokens
    db.add(workspace)
    db.commit()
    return schemas.PaperModelBindingResponse(**request.model_dump())


def update_judge_bindings(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: schemas.PaperJudgeBindingsUpdate,
) -> schemas.PaperJudgeBindingsResponse:
    """Validate and save Reviewer A and Reviewer B model bindings."""
    from app.services import knowledge_service

    workspace = _owned_workspace(db, current_user.id, workspace_id)
    for binding in (request.reviewer_a, request.reviewer_b):
        provider = db.get(models.LLMProvider, binding.provider_id)
        knowledge_service.validate_parser_binding(provider, current_user.id, binding.model_name)
    workspace.reviewer_a_provider_id = request.reviewer_a.provider_id
    workspace.reviewer_a_model_name = request.reviewer_a.model_name
    workspace.reviewer_b_provider_id = request.reviewer_b.provider_id
    workspace.reviewer_b_model_name = request.reviewer_b.model_name
    db.add(workspace)
    db.commit()
    return schemas.PaperJudgeBindingsResponse(**request.model_dump())


def attach_reviewer_feedback(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
    request: schemas.PaperReviewCreate,
) -> models.PaperReview:
    """Persist generic reviewer Markdown and create a locked baseline metric."""
    workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    content = request.content.strip()
    content_bytes = content.encode("utf-8")
    review = models.PaperReview(
        workspace_id=workspace.id,
        source_version_id=source.id,
        source_system=request.source_system.strip(),
        reviewer_label=request.reviewer_label.strip(),
        title=request.title.strip() if request.title else None,
        object_key="pending",
        content_hash=hashlib.sha256(content_bytes).hexdigest(),
        baseline_dimensions=[],
    )
    review.object_key = f"paper/{current_user.id}/{workspace.id}/reviews/{review.id}/review.md"
    drafts = derive_reviewer_baseline_metrics(content, reviewer_label=review.reviewer_label)
    for index, draft in enumerate(drafts):
        suffix = draft.key.removeprefix("review_")
        draft.key = f"review_{review.id.hex[:8]}_{suffix or index + 1}"[:64]
    review.baseline_dimensions = [item.model_dump() for item in drafts]
    _storage().upload(review.object_key, content_bytes, content_type="text/markdown; charset=utf-8")
    try:
        if workspace.mode == "manuscript":
            from app.services.paper_revision_history import capture_revision

            capture_revision(db, workspace, origin="checkpoint", summary="Before adding reviewer feedback")
        db.add(review)
        db.flush()
        if workspace.mode == models.ResearchWorkspaceMode.MANUSCRIPT.value:
            _stale_proposal_stages(workspace, "rebuttal_baseline")
            db.add(workspace)
        for draft in drafts:
            db.add(
                models.PaperEvaluationMetric(
                    workspace_id=workspace.id,
                    source_version_id=source.id,
                    review_id=review.id,
                    **draft.model_dump(),
                )
            )
        if workspace.mode == "manuscript":
            capture_revision(
                db, workspace, origin="author", summary=f"Added reviewer feedback: {review.reviewer_label}"
            )
        db.commit()
        db.refresh(review)
    except Exception:
        db.rollback()
        _storage().delete(review.object_key)
        raise
    return review


def get_reviewer_feedback(
    db: Session,
    current_user: models.User,
    review_id: uuid.UUID,
) -> schemas.PaperReviewContentResponse:
    """Return reviewer Markdown only through an owned workspace."""
    review = db.exec(
        select(models.PaperReview)
        .join(models.PaperWorkspace, models.PaperWorkspace.id == models.PaperReview.workspace_id)
        .where(models.PaperReview.id == review_id, models.PaperWorkspace.user_id == current_user.id)
    ).first()
    if review is None:
        raise HTTPException(status_code=404, detail="Reviewer feedback not found")
    try:
        content = _storage().download(review.object_key).decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=500, detail="Reviewer feedback is not valid UTF-8") from exc
    return schemas.PaperReviewContentResponse(review_id=review.id, content=content)


def update_reviewer_feedback(
    db: Session,
    current_user: models.User,
    review_id: uuid.UUID,
    request: schemas.PaperReviewUpdate,
) -> models.PaperReview:
    """Archive reviewer originals and atomically refresh dependent metrics."""
    from app.services import paper_regions
    from app.services.paper_rebuttal_incremental import retain_reply_basis

    review = db.exec(
        select(models.PaperReview)
        .join(models.PaperWorkspace, models.PaperWorkspace.id == models.PaperReview.workspace_id)
        .where(models.PaperReview.id == review_id, models.PaperWorkspace.user_id == current_user.id)
    ).first()
    if review is None:
        raise HTTPException(status_code=404, detail="Reviewer feedback not found")
    workspace = paper_regions._lock(db, current_user, review.workspace_id)
    db.refresh(review)
    if request.base_revision is not None and (
        request.base_revision != review.revision
        or workspace.active_source_version_id != review.source_version_id
    ):
        raise HTTPException(
            status_code=409, detail="Review changed. Compare the latest report before saving."
        )
    region_state = paper_regions._load(workspace)
    _, previous_hash = paper_regions._archive_review(workspace, region_state, review)
    content = request.content.strip()
    content_bytes = content.encode("utf-8")
    storage = _storage()
    content_hash = hashlib.sha256(content_bytes).hexdigest()
    content_key = f"paper/{workspace.user_id}/{workspace.id}/regions/reviews/{review.id}/{content_hash}.md"
    drafts = derive_reviewer_baseline_metrics(
        content,
        reviewer_label=request.reviewer_label.strip(),
    )
    for index, draft in enumerate(drafts):
        suffix = draft.key.removeprefix("review_")
        draft.key = f"review_{review.id.hex[:8]}_{suffix or index + 1}"[:64]
    previous_metrics = list(
        db.exec(select(models.PaperEvaluationMetric).where(models.PaperEvaluationMetric.review_id == review.id)).all()
    )
    storage.upload(content_key, content_bytes, content_type="text/markdown; charset=utf-8")
    try:
        for metric in previous_metrics:
            db.delete(metric)
        # Replacements reuse the per-source metric keys in this transaction.
        db.flush()
        review.reviewer_label = request.reviewer_label.strip()
        review.title = request.title.strip() if request.title else None
        retain_reply_basis(workspace, review, previous_hash, content_hash)
        review.content_hash = content_hash
        review.object_key = content_key
        region_state["review_versions"].setdefault(str(review.id), {})[content_hash] = {"object_key": content_key}
        review.baseline_dimensions = [item.model_dump() for item in drafts]
        db.add(review)
        if workspace.mode == models.ResearchWorkspaceMode.MANUSCRIPT.value:
            _stale_proposal_stages(workspace, "rebuttal_baseline")
            db.add(workspace)
        for draft in drafts:
            db.add(
                models.PaperEvaluationMetric(
                    workspace_id=review.workspace_id,
                    source_version_id=review.source_version_id,
                    review_id=review.id,
                    **draft.model_dump(),
                )
            )
        paper_regions._save(db, workspace, region_state)
        db.refresh(review)
    except Exception:
        db.rollback()
        raise
    paper_regions.sync_manuscript_context_best_effort(db, workspace)
    return review


def delete_reviewer_feedback(
    db: Session,
    current_user: models.User,
    review_id: uuid.UUID,
) -> None:
    """Delete owned reviewer feedback and all of its derived metrics."""
    review = db.exec(
        select(models.PaperReview)
        .join(models.PaperWorkspace, models.PaperWorkspace.id == models.PaperReview.workspace_id)
        .where(models.PaperReview.id == review_id, models.PaperWorkspace.user_id == current_user.id)
    ).first()
    if review is None:
        raise HTTPException(status_code=404, detail="Reviewer feedback not found")
    workspace = db.get(models.PaperWorkspace, review.workspace_id)
    if workspace is None:
        raise HTTPException(status_code=404, detail="Research workspace not found")
    metrics = list(
        db.exec(select(models.PaperEvaluationMetric).where(models.PaperEvaluationMetric.review_id == review.id)).all()
    )
    storage = _storage()
    previous_content = storage.download(review.object_key)
    storage.delete(review.object_key)
    try:
        for metric in metrics:
            db.delete(metric)
        db.delete(review)
        if workspace.mode == models.ResearchWorkspaceMode.MANUSCRIPT.value:
            _stale_proposal_stages(workspace, "rebuttal_baseline")
            db.add(workspace)
        db.commit()
    except Exception:
        db.rollback()
        storage.upload(
            review.object_key,
            previous_content,
            content_type="text/markdown; charset=utf-8",
        )
        raise


def create_revision_candidate(
    db: Session,
    current_user: models.User,
    target_id: uuid.UUID,
    request: schemas.PaperRevisionCandidateCreate,
) -> models.PaperRevisionCandidate:
    """Import one evolved manuscript result as a reviewable exact replacement."""
    target = db.exec(
        select(models.PaperOptimizationTarget)
        .join(
            models.PaperWorkspace,
            models.PaperWorkspace.id == models.PaperOptimizationTarget.workspace_id,
        )
        .where(
            models.PaperOptimizationTarget.id == target_id,
            models.PaperWorkspace.user_id == current_user.id,
        )
    ).first()
    if target is None:
        raise HTTPException(status_code=404, detail="Paper optimization target not found")
    if target.target_type != "manuscript":
        raise HTTPException(status_code=409, detail="Only manuscript targets accept text replacements")
    source = db.get(models.PaperSourceVersion, target.source_version_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Paper source version not found")
    source_text = dict(_source_entries(source)).get(target.source_path)
    if source_text is None:
        raise HTTPException(status_code=409, detail="Target source path is no longer available")
    try:
        decoded_source = source_text.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=415, detail="Target source is not UTF-8 text") from exc
    original_text = target.source_quote
    if not original_text or decoded_source.count(original_text) != 1:
        raise HTTPException(
            status_code=409,
            detail="The target must identify one exact source fragment before importing a revision",
        )
    candidate = models.PaperRevisionCandidate(
        workspace_id=target.workspace_id,
        source_version_id=target.source_version_id,
        target_id=target.id,
        title=request.title.strip(),
        summary=request.summary.strip(),
        patch_object_key="pending",
    )
    candidate.patch_object_key = f"paper/{current_user.id}/{target.workspace_id}/imports/{candidate.id}.json"
    payload = {
        "title": candidate.title,
        "summary": candidate.summary,
        "source_path": target.source_path,
        "original_text": original_text,
        "replacement_text": request.replacement_text,
        "provenance": ["imported-evolution-result", f"target:{target.id}"],
    }
    _storage().upload(
        candidate.patch_object_key,
        json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
        content_type="application/json",
    )
    try:
        db.add(candidate)
        db.commit()
        db.refresh(candidate)
    except Exception:
        db.rollback()
        _storage().delete(candidate.patch_object_key)
        raise
    return candidate


def update_optimization_target(
    db: Session,
    current_user: models.User,
    target_id: uuid.UUID,
    request: schemas.PaperOptimizationTargetUpdate,
) -> models.PaperOptimizationTarget:
    """Edit and select a source-grounded optimization target."""
    target = db.exec(
        select(models.PaperOptimizationTarget)
        .join(
            models.PaperWorkspace,
            models.PaperWorkspace.id == models.PaperOptimizationTarget.workspace_id,
        )
        .where(
            models.PaperOptimizationTarget.id == target_id,
            models.PaperWorkspace.user_id == current_user.id,
        )
    ).first()
    if target is None:
        raise HTTPException(status_code=404, detail="Paper optimization target not found")
    changes = request.model_dump(exclude_unset=True)
    selected = changes.pop("selected", None)
    for key, value in changes.items():
        if value is not None:
            setattr(target, key, value.strip() if isinstance(value, str) else value)
    if selected is not None:
        target.status = "confirmed" if selected else "ignored"
    db.add(target)
    db.commit()
    db.refresh(target)
    return target


def replace_metric_selection(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
    request: schemas.PaperMetricSelectionRequest,
) -> list[models.PaperEvaluationMetric]:
    """Persist selected weights without permitting baseline removal."""
    _workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    records = list(
        db.exec(
            select(models.PaperEvaluationMetric).where(models.PaperEvaluationMetric.source_version_id == source.id)
        ).all()
    )
    if not records:
        raise HTTPException(
            status_code=409,
            detail="Reviewer feedback is required before selecting metrics",
        )
    drafts = [schemas.PaperMetricDraft.model_validate(record, from_attributes=True) for record in records]
    selected = apply_metric_selection(drafts, request.metrics)
    by_key = {record.key: record for record in records}
    for draft in selected:
        record = by_key[draft.key]
        record.selected = draft.selected
        record.weight = draft.weight
        record.locked = draft.locked
        db.add(record)
    db.commit()
    for record in records:
        db.refresh(record)
    return records


def add_metric_suggestions(
    db: Session,
    current_user: models.User,
    source_version_id: uuid.UUID,
    suggestions: list[schemas.PaperMetricDraft],
) -> list[models.PaperEvaluationMetric]:
    """Persist validated model suggestions against the active reviewer feedback."""
    workspace, source = _owned_source_version(db, current_user.id, source_version_id)
    review = db.exec(
        select(models.PaperReview)
        .where(models.PaperReview.source_version_id == source.id)
        .order_by(col(models.PaperReview.created_time).desc())
    ).first()
    if review is None:
        raise HTTPException(status_code=409, detail="Reviewer feedback is required before suggesting metrics")
    existing = {
        item.key
        for item in db.exec(
            select(models.PaperEvaluationMetric).where(models.PaperEvaluationMetric.source_version_id == source.id)
        ).all()
    }
    added: list[models.PaperEvaluationMetric] = []
    for draft in suggestions:
        if draft.source != "model_suggested":
            raise HTTPException(status_code=400, detail="Model suggestions must use model_suggested source")
        if draft.key in existing:
            raise HTTPException(status_code=409, detail=f"Metric key already exists: {draft.key}")
        record = models.PaperEvaluationMetric(
            workspace_id=workspace.id,
            source_version_id=source.id,
            review_id=review.id,
            **draft.model_dump(),
        )
        db.add(record)
        added.append(record)
        existing.add(draft.key)
    db.commit()
    for record in added:
        db.refresh(record)
    return added


def create_proposal(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    source_version_id: uuid.UUID,
    request: schemas.PaperAlgorithmProposalCreate,
    *,
    run_id: uuid.UUID | None = None,
) -> models.PaperAlgorithmProposal:
    """Create a structured proposal without automatically starting a task."""
    workspace = _owned_workspace(db, current_user.id, workspace_id)
    source = db.get(models.PaperSourceVersion, source_version_id)
    if source is None or source.workspace_id != workspace.id:
        raise HTTPException(status_code=404, detail="Paper source version not found")
    proposal = models.PaperAlgorithmProposal(
        workspace_id=workspace.id,
        source_version_id=source.id,
        run_id=run_id,
        **request.model_dump(),
    )
    db.add(proposal)
    db.commit()
    db.refresh(proposal)
    return proposal


def update_proposal(
    db: Session,
    current_user: models.User,
    proposal_id: uuid.UUID,
    request: schemas.PaperAlgorithmProposalUpdate,
) -> models.PaperAlgorithmProposal:
    """Edit a draft proposal while preserving confirmed task provenance."""
    proposal = db.exec(
        select(models.PaperAlgorithmProposal)
        .join(
            models.PaperWorkspace,
            models.PaperWorkspace.id == models.PaperAlgorithmProposal.workspace_id,
        )
        .where(
            models.PaperAlgorithmProposal.id == proposal_id,
            models.PaperWorkspace.user_id == current_user.id,
        )
    ).first()
    if proposal is None:
        raise HTTPException(status_code=404, detail="Paper proposal not found")
    if proposal.status == "confirmed":
        raise HTTPException(
            status_code=409,
            detail="A confirmed proposal cannot be changed; create a new proposal version instead",
        )
    if proposal.package_object_prefix:
        raise HTTPException(
            status_code=409,
            detail="A validated AutoDiscovery package must be revised through its Agent conversation",
        )
    for key, value in request.model_dump(exclude_unset=True).items():
        if value is not None:
            setattr(proposal, key, value.strip() if isinstance(value, str) else value)
    db.add(proposal)
    db.commit()
    db.refresh(proposal)
    return proposal


def _disable_memory_for_local_paper_task(input_args: dict[str, Any]) -> dict[str, Any]:
    """Return task arguments with every memory contribution scope disabled."""
    updated = dict(input_args)
    memory = dict(updated.get("memory") or {})
    memory.update(
        {
            "enabled": False,
            "include_user_memory": False,
            "include_project_memory": False,
            "include_task_memory": False,
        }
    )
    updated["memory"] = memory
    return updated


def _validated_proposal_package(
    proposal: models.PaperAlgorithmProposal,
) -> tuple[list[tuple[str, bytes]], dict[str, Any], str]:
    """Load one Agent-validated package and its runnable task configuration."""
    import yaml

    if (
        not proposal.package_object_prefix
        or not proposal.package_manifest
        or (proposal.validation_report or {}).get("status") != "passed"
    ):
        raise HTTPException(
            status_code=409,
            detail="AutoDiscovery must build and validate the runnable task package before import",
        )
    entries: list[tuple[str, bytes]] = []
    seen: set[str] = set()
    for raw_path in proposal.package_manifest:
        relative = _validate_zip_path(raw_path).as_posix()
        if relative in seen:
            raise HTTPException(status_code=409, detail="AutoDiscovery task package manifest is invalid")
        seen.add(relative)
        try:
            content = _storage().download(f"{proposal.package_object_prefix}/{relative}")
        except Exception as exc:
            raise HTTPException(
                status_code=409,
                detail=f"AutoDiscovery task package file is unavailable: {relative}",
            ) from exc
        entries.append((relative, content))
    entry_map = dict(entries)
    try:
        config = yaml.safe_load(entry_map["config.yaml"].decode("utf-8"))
    except (KeyError, UnicodeDecodeError, yaml.YAMLError) as exc:
        raise HTTPException(
            status_code=409,
            detail="AutoDiscovery task package has an invalid config.yaml",
        ) from exc
    if not isinstance(config, dict):
        raise HTTPException(status_code=409, detail="AutoDiscovery task config must be a mapping")
    config.pop("description_en", None)
    config.pop("description_zh", None)
    for section_name in ("planner", "coder", "evaluator"):
        section = config.setdefault(section_name, {})
        if not isinstance(section, dict):
            raise HTTPException(
                status_code=409,
                detail=f"AutoDiscovery task config section is invalid: {section_name}",
            )
        if section.get("provider") != "mock":
            section["provider"] = "default"
            section["provider_model"] = ""
    config["providers"] = []
    config = _disable_memory_for_local_paper_task(config)
    package_name = PurePosixPath(str((proposal.validation_report or {}).get("project_name") or proposal.title)).name
    package_name = re.sub(r"[^A-Za-z0-9_-]+", "-", package_name).strip("-_") or "algorithm-task"
    return entries, config, package_name


def create_proposal_tasks(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    request: schemas.PaperProposalTaskCreateRequest,
) -> list[schemas.PaperProposalTaskLinkResponse]:
    """Create one independent evolution task output per proposal, idempotently."""
    from app.schemas.task import TaskCreate
    from app.services import project_service, task_service

    workspace = _owned_workspace(db, current_user.id, workspace_id)
    links: list[schemas.PaperProposalTaskLinkResponse] = []
    for proposal_id in dict.fromkeys(request.proposal_ids):
        proposal = db.exec(
            select(models.PaperAlgorithmProposal).where(
                models.PaperAlgorithmProposal.id == proposal_id,
                models.PaperAlgorithmProposal.workspace_id == workspace.id,
            )
        ).first()
        if proposal is None:
            raise HTTPException(status_code=404, detail=f"Paper proposal not found: {proposal_id}")
        existing = db.exec(select(models.PaperTaskLink).where(models.PaperTaskLink.proposal_id == proposal.id)).first()
        if existing is not None:
            existing_task = db.get(models.Task, existing.task_id)
            if existing_task is None:
                raise RuntimeError("Linked evolution task is missing")
            links.append(
                schemas.PaperProposalTaskLinkResponse(
                    proposal_id=proposal.id,
                    task_id=existing.task_id,
                    project_id=existing_task.project_id,
                )
            )
            continue
        package_entries, task_input_args, package_name = _validated_proposal_package(proposal)
        target = db.get(models.PaperOptimizationTarget, proposal.target_id) if proposal.target_id is not None else None
        boundary = db.exec(
            select(models.PaperBoundarySnapshot).where(
                models.PaperBoundarySnapshot.source_version_id == proposal.source_version_id,
            )
        ).first()
        if boundary is None and workspace.mode != models.ResearchWorkspaceMode.ALGORITHM.value:
            raise HTTPException(
                status_code=409,
                detail="Analyze the paper boundary before creating an evolution task",
            )
        project = project_service.create_project(
            db,
            proposal.title,
            proposal.problem_statement[:255],
            current_user.id,
        )
        task = task_service.create_task(
            db,
            TaskCreate(
                name=proposal.title,
                description=proposal.problem_statement,
                project_id=project.id,
                input_args=task_input_args,
                language=request.language,
                ai_built=False,
            ),
            current_user,
        )
        if not task.input_data_path:
            raise RuntimeError("Created task is missing its input storage path")
        object_storage = _storage()
        existing_keys = object_storage.list_objects(task.input_data_path)
        if existing_keys:
            object_storage.delete_many(existing_keys)
        for relative, content in package_entries:
            object_storage.upload(
                f"{task.input_data_path}/{package_name}/{relative}",
                content,
            )
        link = models.PaperTaskLink(
            workspace_id=workspace.id,
            proposal_id=proposal.id,
            target_id=proposal.target_id,
            task_id=task.id,
        )
        proposal.status = "confirmed"
        if target is not None:
            target.status = "running"
            db.add(target)
        db.add(link)
        db.add(proposal)
        db.commit()
        links.append(
            schemas.PaperProposalTaskLinkResponse(
                proposal_id=proposal.id,
                task_id=task.id,
                project_id=project.id,
            )
        )
    return links


def get_revision_patch(
    db: Session,
    current_user: models.User,
    candidate_id: uuid.UUID,
) -> schemas.PaperRevisionPatchResponse:
    """Return a generated patch only through its owning paper workspace."""
    candidate = db.exec(
        select(models.PaperRevisionCandidate)
        .join(
            models.PaperWorkspace,
            models.PaperWorkspace.id == models.PaperRevisionCandidate.workspace_id,
        )
        .where(
            models.PaperRevisionCandidate.id == candidate_id,
            models.PaperWorkspace.user_id == current_user.id,
        )
    ).first()
    if candidate is None:
        raise HTTPException(status_code=404, detail="Paper revision candidate not found")
    content = _storage().download(candidate.patch_object_key)
    try:
        decoded = content.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=500, detail="Paper revision patch is not valid UTF-8") from exc
    return schemas.PaperRevisionPatchResponse(candidate_id=candidate.id, content=decoded)


def accept_revision_candidate(
    db: Session,
    current_user: models.User,
    candidate_id: uuid.UUID,
) -> schemas.PaperRevisionApplyResponse:
    """Apply an exact candidate replacement to the current paper source."""
    candidate = db.exec(
        select(models.PaperRevisionCandidate)
        .join(
            models.PaperWorkspace,
            models.PaperWorkspace.id == models.PaperRevisionCandidate.workspace_id,
        )
        .where(
            models.PaperRevisionCandidate.id == candidate_id,
            models.PaperWorkspace.user_id == current_user.id,
        )
        .with_for_update(of=models.PaperRevisionCandidate)
        .execution_options(populate_existing=True)
    ).first()
    if candidate is None:
        raise HTTPException(status_code=404, detail="Paper revision candidate not found")
    if candidate.accepted_source_version_id is not None:
        accepted = db.get(models.PaperSourceVersion, candidate.accepted_source_version_id)
        if accepted is None:
            raise HTTPException(status_code=409, detail="Accepted source version no longer exists")
        return schemas.PaperRevisionApplyResponse(candidate_id=candidate.id, source_version=accepted)
    if candidate.status not in {"draft", "pending"}:
        raise HTTPException(status_code=409, detail="Only pending revision candidates can be accepted")
    workspace = _owned_workspace(db, current_user.id, candidate.workspace_id)
    _ensure_paper_workspace_source_mutable(db, workspace.id, allow_versioned=True)
    source = db.get(models.PaperSourceVersion, candidate.source_version_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Candidate source version not found")
    try:
        payload = json.loads(_storage().download(candidate.patch_object_key).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("Invalid revision payload")
    except (ValueError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=409, detail="Revision candidate artifact is invalid") from exc
    if workspace.mode in {"proposal", "manuscript"}:
        _guard_source_publication(db, workspace, source, expected_content_hash=payload.get("content_hash"))
    if payload.get("schema_version") == "paper-source-diff-v1":
        return _accept_source_revision_candidate(db, workspace, source, candidate, payload)
    try:
        source_path = _validate_zip_path(str(payload["source_path"])).as_posix()
        original_text = str(payload["original_text"])
        replacement_text = str(payload["replacement_text"])
    except (KeyError, TypeError, ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=409, detail="Revision candidate artifact is invalid") from exc
    _guard_proposal_log_mutation(workspace, (source_path,))
    entries = _source_entries(source)
    rewritten: list[tuple[str, bytes]] = []
    replaced = False
    for name, data in entries:
        if name != source_path:
            rewritten.append((name, data))
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(status_code=415, detail="Revision target is not UTF-8 text") from exc
        if text.count(original_text) != 1:
            raise HTTPException(
                status_code=409,
                detail="The original fragment no longer matches exactly; regenerate the candidate",
            )
        rewritten.append((name, text.replace(original_text, replacement_text, 1).encode("utf-8")))
        replaced = True
    if not replaced:
        raise HTTPException(status_code=404, detail="Revision target path not found")
    if workspace.mode == "manuscript":
        _stale_proposal_stages(workspace, "rebuttal_baseline")
    accepted = _persist_source_entries(
        db,
        workspace,
        source,
        rewritten,
        change_summary=f"Accepted revision: {candidate.title}",
        commit=workspace.mode not in {"proposal", "manuscript"},
    )
    accepted_entries = dict(_source_entries(accepted))
    remaining_targets = db.exec(
        select(models.PaperOptimizationTarget).where(
            models.PaperOptimizationTarget.source_version_id == accepted.id,
            models.PaperOptimizationTarget.id != candidate.target_id,
            models.PaperOptimizationTarget.status != "completed",
        )
    ).all()
    for target in remaining_targets:
        source_bytes = accepted_entries.get(target.source_path, b"")
        try:
            source_text = source_bytes.decode("utf-8")
        except UnicodeDecodeError:
            source_text = ""
        if target.source_quote and target.source_quote not in source_text:
            target.status = "draft"
            db.add(target)
    candidate.accepted_source_version_id = accepted.id
    candidate.status = "accepted"
    if candidate.target_id is not None:
        target = db.get(models.PaperOptimizationTarget, candidate.target_id)
        if target is not None:
            target.status = "completed"
            db.add(target)
    db.add(candidate)
    try:
        db.commit()
    except Exception:
        db.rollback()
        if workspace.mode in {"proposal", "manuscript"}:
            _storage().delete(accepted.object_key)
        raise
    if workspace.mode in {"proposal", "manuscript"}:
        _sync_paper_workspace_source_best_effort(workspace, accepted)
    return schemas.PaperRevisionApplyResponse(candidate_id=candidate.id, source_version=accepted)


def _accept_source_revision_candidate(
    db: Session,
    workspace: models.PaperWorkspace,
    source: models.PaperSourceVersion,
    candidate: models.PaperRevisionCandidate,
    payload: dict[str, Any],
) -> schemas.PaperRevisionApplyResponse:
    """Apply a guarded, explicitly approved file diff as one new source version."""
    entries = dict(_source_entries(source))
    saved_log = entries.get(PROPOSAL_LOG_PATH)
    try:
        if payload["source_version_id"] != str(source.id) or payload["content_hash"] != source.content_hash:
            raise ValueError("Candidate source guard does not match")
        files = payload["files"]
        if not isinstance(files, list) or not files:
            raise ValueError("Candidate file diff is empty")
        seen = set()
        for item in files:
            path = _validate_zip_path(item["path"]).as_posix()
            if path in seen:
                raise ValueError("Duplicate candidate path")
            seen.add(path)
            original = base64.b64decode(item["original"], validate=True) if item["original"] is not None else None
            replacement = (
                base64.b64decode(item["replacement"], validate=True) if item["replacement"] is not None else None
            )
            if entries.get(path) != original:
                raise ValueError("Original source file no longer matches")
            if replacement is None:
                entries.pop(path, None)
            else:
                entries[path] = replacement
        if any(is_paper_archive(path) for path in entries):
            entries = dict(_expand_upload_entries(list(entries.items()), require_primary_source=True))
        proposed_log = entries.get(PROPOSAL_LOG_PATH)
        if workspace.mode == models.ResearchWorkspaceMode.PROPOSAL.value and proposed_log != saved_log:
            validate_proposal_log_update(saved_log, proposed_log)
        publication = payload["publication"]
        from app.tasks.paper_agent import _merge_proposal_context, _update_proposal_stage_state

        context = _merge_proposal_context(
            workspace.proposal_foundation, schemas.ProposalContextPatch.model_validate(publication["context_patch"])
        )
        validate_paper_source_batch(list(entries.items()))
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=409, detail="Revision candidate no longer matches the source") from exc
    accepted = _persist_source_entries(
        db,
        workspace,
        source,
        list(entries.items()),
        change_summary=f"Accepted revision: {candidate.title}",
        expected_content_hash=payload["content_hash"],
        commit=False,
    )
    workspace.proposal_foundation = context.model_dump(mode="json")
    if publication.get("entry_path"):
        workspace.proposal_entry_path = publication["entry_path"]
    approved_run = models.PaperAgentRun(
        workspace_id=workspace.id,
        source_version_id=accepted.id,
        run_kind=publication["run_kind"],
        artifact_object_key=publication["artifact_object_key"],
        status="ready",
        progress=100,
        stage="completed",
        message="Author approved proposal changes",
        request_payload={"accepted_candidate_id": str(candidate.id)},
    )
    _update_proposal_stage_state(
        workspace,
        approved_run,
        accepted.id,
        summary=candidate.summary,
        status=publication.get("status", "ready"),
        findings=publication.get("findings", []),
    )
    candidate.status = "accepted"
    candidate.accepted_source_version_id = accepted.id
    db.add(approved_run)
    db.add(candidate)
    db.add(workspace)
    try:
        from app.services.paper_revision_history import capture_revision

        capture_revision(
            db, workspace, origin="author", summary=f"Accepted revision: {candidate.title}", run_id=approved_run.id
        )
        db.commit()
    except Exception:
        db.rollback()
        _storage().delete(accepted.object_key)
        raise
    _sync_paper_workspace_source_best_effort(workspace, accepted)
    return schemas.PaperRevisionApplyResponse(candidate_id=candidate.id, source_version=accepted)


def get_stage_artifact(
    db: Session,
    user_id: uuid.UUID,
    workspace_id: uuid.UUID,
    stage: schemas.ResearchWorkflowStage,
    *,
    run_id: uuid.UUID | None = None,
) -> schemas.PaperStageArtifactResponse:
    """Read an owned stage artifact, including an explicitly selected prior run.

    Args:
        db: Database session.
        user_id: Owner of the research workspace.
        workspace_id: Workspace containing the published run.
        stage: Workflow stage to read.
        run_id: Optional historical run identifier.

    Returns:
        The persisted JSON artifact and source revision metadata.
    """
    workspace = _owned_workspace(db, user_id, workspace_id)
    workflow = paper_workflow.get_research_workflow(workspace.mode)
    run_kind = workflow.run_kind_by_stage.get(stage)
    if run_kind is None:
        raise HTTPException(status_code=404, detail="Research stage is unavailable")
    stage_state = (workspace.proposal_stage_states or {}).get(stage) or {}
    current_run_id = stage_state.get("run_id")
    requested_run_id = run_id or (uuid.UUID(str(current_run_id)) if current_run_id else None)
    if requested_run_id is None:
        raise HTTPException(status_code=404, detail="Research stage has no published artifact")
    run = db.get(models.PaperAgentRun, requested_run_id)
    if (
        run is None
        or run.workspace_id != workspace_id
        or run.run_kind != run_kind
        or run.status != models.PaperAgentRunStatus.READY.value
        or not run.artifact_object_key
    ):
        raise HTTPException(status_code=404, detail="Research stage artifact not found")
    try:
        artifact = json.loads(_storage().download(run.artifact_object_key))
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=503, detail="Research stage artifact is unavailable") from exc
    if not isinstance(artifact, dict):
        raise HTTPException(status_code=503, detail="Research stage artifact is invalid")
    status = str(stage_state.get("status") or "superseded") if str(run.id) == current_run_id else "superseded"
    source_version_id = run.source_version_id
    if run_id is None and str(run.id) == current_run_id and stage_state.get("source_version_id"):
        source_version_id = uuid.UUID(str(stage_state["source_version_id"]))
    if source_version_id != workspace.active_source_version_id and status == "ready":
        status = "stale"
    return schemas.PaperStageArtifactResponse(
        workflow_stage=stage,
        run_id=run.id,
        source_version_id=source_version_id,
        status=status,
        artifact=artifact,
    )


def get_workspace_detail(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
) -> schemas.PaperWorkspaceDetail:
    """Build the paper page snapshot with ownership-scoped related records."""
    from app.services import paper_workflow

    workspace = _owned_workspace(db, current_user.id, workspace_id)
    workflow = paper_workflow.get_research_workflow(workspace.mode)
    sources = list(
        db.exec(
            select(models.PaperSourceVersion)
            .where(models.PaperSourceVersion.workspace_id == workspace.id)
            .order_by(col(models.PaperSourceVersion.version).desc())
        ).all()
    )
    active_source_id = workspace.active_source_version_id
    proposal_chapters = []
    if workspace.mode == models.ResearchWorkspaceMode.PROPOSAL.value and active_source_id is not None:
        from app.services.paper_proposal import source_chapter_index

        active_source = next((source for source in sources if source.id == active_source_id), None)
        if active_source is not None:
            proposal_chapters = source_chapter_index(active_source, workspace.proposal_entry_path)
    reviews: list[models.PaperReview] = []
    metrics: list[models.PaperEvaluationMetric] = []
    boundary = None
    targets: list[models.PaperOptimizationTarget] = []
    if active_source_id is not None:
        reviews = list(
            db.exec(
                select(models.PaperReview)
                .where(models.PaperReview.source_version_id == active_source_id)
                .order_by(col(models.PaperReview.created_time))
            ).all()
        )
        boundary = db.exec(
            select(models.PaperBoundarySnapshot).where(
                models.PaperBoundarySnapshot.source_version_id == active_source_id
            )
        ).first()
        if boundary is not None:
            targets = list(
                db.exec(
                    select(models.PaperOptimizationTarget)
                    .where(
                        models.PaperOptimizationTarget.boundary_id == boundary.id,
                        models.PaperOptimizationTarget.status != "superseded",
                    )
                    .order_by(col(models.PaperOptimizationTarget.created_time))
                ).all()
            )
        if reviews:
            metrics = list(
                db.exec(
                    select(models.PaperEvaluationMetric).where(
                        models.PaperEvaluationMetric.source_version_id == active_source_id
                    )
                ).all()
            )
    proposals = list(
        db.exec(
            select(models.PaperAlgorithmProposal)
            .where(models.PaperAlgorithmProposal.workspace_id == workspace.id)
            .order_by(col(models.PaperAlgorithmProposal.created_time).desc())
        ).all()
    )
    task_links = list(
        db.exec(select(models.PaperTaskLink).where(models.PaperTaskLink.workspace_id == workspace.id)).all()
    )
    linked_tasks = {
        task.id: task for task in (db.get(models.Task, link.task_id) for link in task_links) if task is not None
    }
    links = {
        link.proposal_id: linked_tasks[link.task_id]
        for link in task_links
        if link.proposal_id is not None and link.task_id in linked_tasks
    }
    target_links = {
        link.target_id: linked_tasks[link.task_id]
        for link in task_links
        if link.target_id is not None and link.task_id in linked_tasks
    }
    target_payloads = [
        schemas.PaperOptimizationTargetResponse.model_validate(
            {
                **schemas.PaperOptimizationTargetDraft.model_validate(item, from_attributes=True).model_dump(),
                "id": item.id,
                "workspace_id": item.workspace_id,
                "source_version_id": item.source_version_id,
                "boundary_id": item.boundary_id,
                "status": item.status,
                "task_id": (target_links[item.id].id if item.id in target_links else None),
                "task_project_id": (target_links[item.id].project_id if item.id in target_links else None),
                "created_time": item.created_time,
                "updated_time": item.updated_time,
            }
        )
        for item in targets
    ]
    target_types = {item.id: item.target_type for item in targets}
    proposal_payloads = [
        schemas.PaperAlgorithmProposalResponse.model_validate(
            {
                **schemas.PaperAlgorithmProposalCreate.model_validate(item, from_attributes=True).model_dump(),
                "id": item.id,
                "workspace_id": item.workspace_id,
                "source_version_id": item.source_version_id,
                "run_id": item.run_id,
                "target_id": item.target_id,
                "target_type": target_types.get(item.target_id),
                "package_manifest": item.package_manifest,
                "validation_report": item.validation_report,
                "status": item.status,
                "task_id": links[item.id].id if item.id in links else None,
                "task_project_id": (links[item.id].project_id if item.id in links else None),
                "created_time": item.created_time,
                "updated_time": item.updated_time,
            }
        )
        for item in proposals
    ]
    active_run = db.exec(
        select(models.PaperAgentRun)
        .where(models.PaperAgentRun.workspace_id == workspace.id)
        .order_by(col(models.PaperAgentRun.created_time).desc())
    ).first()
    candidates = list(
        db.exec(
            select(models.PaperRevisionCandidate)
            .where(models.PaperRevisionCandidate.workspace_id == workspace.id)
            .order_by(col(models.PaperRevisionCandidate.created_time).desc())
        ).all()
    )
    candidate_payloads: list[schemas.PaperRevisionCandidateResponse] = []
    for candidate in candidates:
        judge_results = list(
            db.exec(
                select(models.PaperJudgeResult)
                .where(models.PaperJudgeResult.candidate_id == candidate.id)
                .order_by(models.PaperJudgeResult.judge_index)
            ).all()
        )
        metric_weights = {item.key: item.weight for item in metrics if item.selected}
        aggregate = (
            aggregate_judge_scores(
                [
                    {
                        "baseline": item.baseline_scores,
                        "optional": item.optional_scores,
                    }
                    for item in judge_results
                ],
                weights=metric_weights,
            )
            if judge_results
            else None
        )
        candidate_payloads.append(
            schemas.PaperRevisionCandidateResponse.model_validate(
                {
                    "id": candidate.id,
                    "workspace_id": candidate.workspace_id,
                    "source_version_id": candidate.source_version_id,
                    "run_id": candidate.run_id,
                    "target_id": candidate.target_id,
                    "title": candidate.title,
                    "summary": candidate.summary,
                    "status": candidate.status,
                    "accepted_source_version_id": candidate.accepted_source_version_id,
                    "judge_results": judge_results,
                    "aggregate": aggregate,
                    "created_time": candidate.created_time,
                    "updated_time": candidate.updated_time,
                }
            )
        )
    return schemas.PaperWorkspaceDetail(
        **schemas.PaperWorkspaceSummary.model_validate(workspace).model_dump(),
        source_versions=sources,
        proposal_chapters=proposal_chapters,
        reviews=reviews,
        boundary=boundary,
        targets=target_payloads,
        metrics=metrics,
        proposals=proposal_payloads,
        revision_candidates=candidate_payloads,
        active_run=active_run,
        workflow_available=workflow.available,
        workflow_stages=list(workflow.stages),
        available_run_kinds=list(workflow.run_kinds),
    )


def prepare_workspace_deletion(db: Session, workspace: models.PaperWorkspace) -> models.PaperCleanupJob:
    """Stage workspace removal in the caller's task or workspace transaction."""
    prefix = f"paper/{workspace.user_id}/{workspace.id}/"
    run_ids = list(
        db.exec(select(models.PaperAgentRun.id).where(models.PaperAgentRun.workspace_id == workspace.id)).all()
    )
    job = models.PaperCleanupJob(
        user_id=workspace.user_id,
        payload={"workspace_id": str(workspace.id), "prefix": prefix, "run_ids": [str(run_id) for run_id in run_ids]},
    )
    db.add(job)
    db.delete(workspace)
    return job


def cleanup_workspace_deletion(db: Session, job: models.PaperCleanupJob) -> None:
    """Clean a committed deletion using its original workspace owner and paths."""
    from app.services import credential_broker
    from app.services.paper_workspace_runtime import stop_paper_workspace_container

    workspace_id = uuid.UUID(job.payload["workspace_id"])
    for run_id in job.payload["run_ids"]:
        credential_broker.revoke_task_tokens(uuid.UUID(run_id))
    cleanup_errors: list[str] = []
    try:
        keys = _storage().list_objects(prefix=job.payload["prefix"])
        _storage().delete_many(keys)
    except Exception as exc:
        cleanup_errors.append(f"object storage: {exc}")
    if not stop_paper_workspace_container(workspace_id, remove=True):
        logger.debug("Paper workspace container was already absent: {}", workspace_id)
    # Its container is gone for good, so drop the idle-tracking entry too —
    # otherwise the cleanup loop keeps picking up a workspace that can never be
    # stopped.
    forget_paper_workspace_active(workspace_id)
    try:
        remove_paper_project_workspace(job.user_id, workspace_id)
        from app.services.autodesign_analysis import workspace_path as analysis_path

        analysis = analysis_path(job.user_id, workspace_id)
        if analysis.is_dir():
            shutil.rmtree(analysis)
    except (OSError, HTTPException) as exc:
        cleanup_errors.append(f"project workspace: {exc}")
    job.status = "pending" if cleanup_errors else "completed"
    job.attempts += int(bool(cleanup_errors))
    job.error = "\n".join(cleanup_errors)[:4_000] or None
    db.add(job)
    db.commit()


def delete_workspace(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
) -> None:
    """Delete workspace metadata and clean its object and local runtime files."""
    workspace = _owned_workspace(db, current_user.id, workspace_id)
    job = prepare_workspace_deletion(db, workspace)
    db.commit()
    cleanup_workspace_deletion(db, job)
