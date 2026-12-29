"""Inspect native and legacy evolution ZIPs without loading user code."""

from __future__ import annotations

import os
import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Literal

import llm4ad
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from sqlmodel import Session

from app import models
from app.core.config import settings
from app.schemas.evolution_archive import ArchivePreview, ArchiveVersion
from app.services import evolution_archive_config as config_service
from app.services import project_package_service
from app.services.autodesign_analysis import project_scripts
from app.services.evolution_archive_format import (
    CHUNK,
    MAX_DESCRIPTOR,
    ArchiveIndex,
    ArchiveNode,
    bounded,
    byte_limit,
    check_integrity,
    extract_zip,
    file_digest,
    parse_yaml,
    read_json,
    read_manifest,
    require,
    safe_path,
)

_EVIDENCE_GROUPS = {"results", "history", "logs", "git"}
_TERMINAL = {models.TaskStatus.COMPLETED, models.TaskStatus.FAILED}


class _Project(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=255)
    description: str = Field(default="", max_length=255)
    icon: str | None = Field(default=None, max_length=255)


class _Metadata(BaseModel):
    # Whitespace in source_folder and shared keys is part of the storage path.
    model_config = ConfigDict(extra="forbid")
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]
    description: str = Field(default="", max_length=255)
    tag: str | None = Field(default=None, max_length=255)
    created_time: datetime
    status: models.TaskStatus
    source_folder: str = Field(max_length=255)
    shared: dict[str, str] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list, max_length=64)


@dataclass
class VersionInput:
    """Keep validated local paths separate from uploaded identity and storage fields."""

    version: ArchiveVersion
    config: dict
    source: Path
    evidence: Path | None
    description: str
    folder: str
    scripts: Path | None = None


@dataclass
class InspectedArchive:
    """Hold a validated selection while its private extraction directory exists."""

    preview: ArchivePreview
    inputs: list[VersionInput]
    platform_version: str


def _read_params(path: Path) -> dict:
    require(path.is_file(), "invalid_config")
    bounded(path.stat().st_size <= MAX_DESCRIPTOR)
    return parse_yaml(path.read_bytes())


def _input_size(source: Path) -> int:
    """Apply task quotas independently, including content reused from another version."""
    total = 0
    for path in source.rglob("*"):
        if not path.is_file():
            continue
        relative = path.relative_to(source).as_posix()
        require(relative.casefold() != "validation.json" and config_service.safe_input(relative))
        size = path.stat().st_size
        bounded(size <= settings.TASK_MAX_FILE_SIZE_MB * CHUNK)
        total += size
        bounded(total <= settings.TASK_MAX_STORAGE_MB * CHUNK)
    return total


def _legacy(
    db: Session,
    user: models.User,
    root: Path,
    names: dict[str, str],
    language: str,
) -> tuple[_Project, VersionInput]:
    """Support existing one-folder Cloud packages and their validation manifest."""
    files = []
    for name in names:
        path = root / name
        if (
            "__MACOSX" in name.split("/")
            or path.name in {".DS_Store", "Thumbs.db", "desktop.ini"}
            or path.name.startswith("._")
        ):
            path.unlink()
            continue
        files.append(path)
    folders = {path.relative_to(root).parts[0] for path in files}
    require(len(folders) == 1, "incompatible")
    source = root / next(iter(folders))
    require(source.is_dir() and (source / "config.yaml").is_file(), "incompatible")
    report = source / "validation.json"
    if report.is_file():
        bounded(report.stat().st_size <= MAX_DESCRIPTOR)
        project_package_service._verify_report(source, files)
    config = _read_params(source / "config.yaml")
    require(not config.get("providers"), "invalid_config")
    config, warnings = config_service.import_config(db, user, config, {}, source)
    name = config["project_name"]
    description = config.get("description_zh" if language == "zh" else "description_en", "")
    description = description[:255] if isinstance(description, str) else ""
    config.pop("description_en", None)
    config.pop("description_zh", None)
    # A local validation receipt applies to the uploaded bytes only.
    report.unlink(missing_ok=True)
    version = ArchiveVersion(
        key="v0",
        root="v0",
        parent=None,
        number=0,
        active=True,
        name=name,
        tag=None,
        status=models.TaskStatus.UNINITIALIZED,
        created_time=datetime.now(UTC),
        evolution_type=config["evolution"]["type"],
        size=_input_size(source),
        results_size=0,
        history_size=0,
        logs_size=0,
        warnings=warnings,
        models=[],
    )
    return _Project(name=name, description=description), VersionInput(
        version,
        config,
        source,
        None,
        description,
        source.name,
    )


def _files_by_node(root: Path, names: dict[str, str], nodes: list[ArchiveNode]):
    """Reject unknown members instead of extracting unrelated files into the IDE."""
    keys = {node.key for node in nodes}
    sizes = defaultdict(lambda: defaultdict(int))
    for name in names:
        if name in {"manifest.json", "checksums.json", "project.json", "README.md"}:
            continue
        parts = name.split("/", 3)
        require(len(parts) >= 3 and parts[0] == "versions" and parts[1] in keys)
        if len(parts) == 3:
            require(parts[2] in {"config.yaml", "environment.json", "metadata.json"})
        elif parts[2] == "script":
            folder, _, filename = parts[3].partition("/")
            require(project_scripts.FOLDER.fullmatch(folder) and filename in project_scripts.LIMITS)
            size = (root / name).stat().st_size
            bounded(size <= project_scripts.LIMITS[filename])
            sizes[parts[1]]["measurements" if filename == "measurements.json" else "script"] += size
        else:
            require(parts[2] in _EVIDENCE_GROUPS | {"source"})
            sizes[parts[1]][parts[2]] += (root / name).stat().st_size
    return sizes


def _scripts(root: Path) -> Path | None:
    """Validate passive script bundles and replace supplied helpers with the local SDK."""
    if not root.is_dir():
        return None
    folders = list(root.iterdir())
    bounded(len(folders) <= project_scripts.MAX_SCRIPTS)
    for folder in folders:
        require(project_scripts.FOLDER.fullmatch(folder.name))
        names = {entry.name for entry in folder.iterdir()}
        require(names - {"measurements.json"} == {"analysis.py", "llm4ad_analysis.py", "README.md"})
        source = (folder / "analysis.py").read_bytes()
        data = None
        try:
            if "measurements.json" in names:
                path = folder / "measurements.json"
                data = path.read_bytes()
                require(project_scripts.measurements(read_json(path)) == data)
            require(project_scripts.folder_name(source, data) == folder.name)
            files = project_scripts.bundle(source, data)
        except ValueError as exc:
            raise HTTPException(400, "invalid_structure") from exc
        for filename, content in files.items():
            if filename in {"llm4ad_analysis.py", "README.md"}:
                (folder / filename).write_bytes(content)
    return root


def _native(db: Session, user: models.User, root: Path, names: dict[str, str]):
    """Materialize local deduplicated source references and verify every version."""
    check_integrity(root, names)
    manifest = read_manifest(root)
    project = _Project.model_validate(read_json(root / "project.json"))
    sizes = _files_by_node(root, names, manifest.versions)
    seen = set()
    index = ArchiveIndex()
    for name in names:
        index.add(name)
    inputs = []
    expanded = sum((root / name).stat().st_size for name in names)
    for node in manifest.versions:
        # An alias can target a physical file in the same version or an earlier one, never another alias.
        seen.add(node.key)
        base = root / "versions" / node.key
        metadata = _Metadata.model_validate(read_json(base / "metadata.json"))
        require("/" not in safe_path(metadata.source_folder) and config_service.safe_input(metadata.source_folder))
        require(
            all(code.isascii() and code.replace("_", "").isalnum() and len(code) <= 64 for code in metadata.warnings)
        )
        source = base / "source"
        source.mkdir(exist_ok=True)
        for relative, member in metadata.shared.items():
            pieces = safe_path(member).split("/", 3)
            require(len(pieces) == 4 and pieces[0] == "versions" and pieces[1] in seen and pieces[2] == "source")
            index.add(f"versions/{node.key}/source/{relative}")
            require(member in names and config_service.safe_input(safe_path(relative)))
            original = root / member
            expanded += original.stat().st_size
            bounded(expanded <= byte_limit())
            target = source / relative
            require(not target.exists())
            target.parent.mkdir(parents=True, exist_ok=True)
            # Private temporary hard links only. Each persisted task receives its own objects.
            os.link(original, target)
        size = _input_size(source)
        environment = read_json(base / "environment.json")
        require(set(environment) <= {"llm4ad_version", "exporter_python", "models"})
        require(environment.get("llm4ad_version") == manifest.llm4ad_version)
        bindings = environment.get("models", {})
        saved = _read_params(base / "config.yaml")
        if (source / "config.yaml").is_file():
            require(_read_params(source / "config.yaml") == saved, "invalid_config")
        args, notices = config_service.import_config(
            db,
            user,
            saved,
            bindings,
            source,
            draft=metadata.status == models.TaskStatus.UNINITIALIZED,
        )
        evidence = None
        groups = sizes[node.key]
        scripts = _scripts(base / "script")
        if any(group in groups for group in _EVIDENCE_GROUPS):
            from app.services.evolution_archive_history import validate_history

            require(metadata.status in _TERMINAL)
            evidence = base / "evidence"
            evidence.mkdir()
            for group in _EVIDENCE_GROUPS:
                if (base / group).is_dir():
                    (base / group).rename(evidence / group)
            try:
                validate_history(evidence)
            except ValueError as exc:
                raise HTTPException(400, "invalid_structure") from exc
        if metadata.status in {models.TaskStatus.PENDING, models.TaskStatus.RUNNING}:
            notices.append("running")
        if not size:
            notices.append("missing_inputs")
        version = ArchiveVersion(
            **node.model_dump(),
            name=metadata.name,
            tag=metadata.tag,
            status=metadata.status,
            created_time=metadata.created_time,
            evolution_type=args["evolution"]["type"],
            size=size + groups["script"],
            results_size=groups["results"] + groups["measurements"],
            history_size=groups["history"],
            logs_size=groups["logs"] + groups["git"],
            warnings=sorted(set(notices + metadata.warnings)),
            models=list(
                dict.fromkeys(
                    bindings[role]["model"]
                    for role in ("planner", "coder", "evaluator")
                    if bindings.get(role, {}).get("model")
                )
            ),
        )
        inputs.append(VersionInput(version, args, source, evidence, metadata.description, metadata.source_folder, scripts))
    return project, inputs, manifest.llm4ad_version


def inspect_package(
    db: Session,
    user: models.User,
    path: Path,
    root: Path,
    transfer_id: uuid.UUID,
    language: Literal["zh", "en"],
    *,
    revision: str | None = None,
) -> InspectedArchive:
    """Inspect all versions, bind to exact uploaded bytes and return no server paths to the client.

    Args:
        db: Database for read-only provider lookup.
        user: Receiving account.
        path: Private ZIP file.
        root: Empty extraction directory owned by the caller.
        transfer_id: Opaque upload identifier.
        language: Language for a legacy task description.
        revision: The expected digest from a previous inspection, if any.

    Returns:
        A client-safe preview and server-only input references, valid until root is removed.
    """
    digest = file_digest(path)
    require(revision is None or digest == revision, "stale", 409)
    entries = extract_zip(path, root)
    native = "manifest.json" in entries
    try:
        if native:
            project, inputs, platform = _native(db, user, root, entries)
            warnings = [] if platform == llm4ad.__version__ else ["environment"]
        else:
            project, item = _legacy(db, user, root, entries, language)
            inputs, platform, warnings = [item], "legacy", ["legacy"]
    except (FileExistsError, NotADirectoryError, IsADirectoryError, ValidationError) as exc:
        raise HTTPException(400, "invalid_structure") from exc
    except (ValueError, KeyError, TypeError, RecursionError) as exc:
        raise HTTPException(400, "invalid_config") from exc
    preview = ArchivePreview(
        **project.model_dump(),
        format="evolution" if native else "legacy",
        versions=[item.version for item in inputs],
        transfer_id=transfer_id,
        revision=digest,
        warnings=warnings,
    )
    return InspectedArchive(preview=preview, inputs=inputs, platform_version=platform)
