"""Export saved evolution versions, independently of the mutable IDE workspace."""

from __future__ import annotations

import hashlib
import os
import platform
import re
import uuid
from collections import defaultdict
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

import llm4ad
import yaml
from fastapi import HTTPException
from sqlalchemy import Text, cast, func
from sqlmodel import Session, select

from app import models
from app.core.config import settings
from app.core.storage import storage
from app.schemas.evolution_archive import ArchivePreview, ArchiveVersion, ExportSelection
from app.services import evolution_archive_config as config_service
from app.services.autodesign_analysis import project_scripts
from app.services.evolution_archive_format import (
    CHUNK,
    ArchiveNode,
    ArchiveWriter,
    Manifest,
    bounded,
    byte_limit,
    chunks,
    encode_json,
    parse_yaml,
    require,
    safe_path,
    validate_graph,
)
from app.services.evolution_archive_history_records import HISTORY_EVENTS, LOG_EVENTS
from app.services.project_service import get_project_with_auth

_TERMINAL = {models.TaskStatus.COMPLETED, models.TaskStatus.FAILED}
_README = b"""LLM4AD evolution archive
=========================
Open Projects > New project > Import ZIP. Select one version or restore all.
manifest.json describes the family tree. Each versions/<key>/config.yaml
contains its saved parameters. source/ contains the evaluator, candidate
and data. Large identical inputs may refer to an earlier source member via
metadata.json / shared. Each restored version gets its own private files.
script/ contains saved AutoDesign analyses, separate from runnable inputs.
Export with results to include measurements for local analysis. See each
script's README.md for instructions and data coverage.
Results are historical evidence. Check dependencies, account models and
remote evaluators before running a new experiment. Review user-authored
code, data and any diagnostic material before sharing this ZIP.
checksums.json covers every file except itself. It does not certify authorship.
"""


@dataclass
class _Member:
    task: models.Task
    node: ArchiveNode
    warnings: list[str]
    scripts: tuple[str, ...] = ()

    @property
    def name(self) -> str:
        """Use a portable display label even for old whitespace-only task names."""
        return self.task.name.strip() or f"v{self.node.number}"


@dataclass
class _Scope:
    project: models.Project
    members: list[_Member]
    revision: str

    @property
    def name(self) -> str:
        """Use the same nonempty project name in the preview and the descriptor."""
        return self.project.name.strip() or "LLM4AD"


def _ordered_family(root: models.Task, by_id: dict[uuid.UUID, models.Task]) -> dict[uuid.UUID, models.Task]:
    """Keep the tree's stable preorder ties while respecting historical parent edges."""
    children = defaultdict(list)
    for item in by_id.values():
        if item.id != root.id:
            parent = item.parent_id if item.parent_id in by_id else root.id
            children[parent].append(item)
    stack = [(root, "")]
    ordered = []
    while stack:
        row, parent_time = stack.pop()
        # Clock skew can predate an ancestor. Clamp only the sort key, never
        # the original timestamps retained in the archive.
        timestamp = max(parent_time, row.created_time.isoformat(timespec="milliseconds"))
        ordered.append((timestamp, row))
        stack.extend((child, timestamp) for child in reversed(children[row.id]))
    require(len(ordered) == len(by_id))
    return {row.id: row for _, row in sorted(ordered, key=lambda pair: pair[0])}


def ordered_task_families(tasks: Sequence[models.Task]) -> Iterator[tuple[models.Task, dict[uuid.UUID, models.Task]]]:
    """Recover surviving branches using only the current project's authorized rows."""
    groups = defaultdict(dict)
    for task in tasks:
        groups[task.group_id or task.id][task.id] = task
    for root_id, family in groups.items():
        if root := family.get(root_id):
            require(root.parent_id is None and root.group_id is None)
            yield root, _ordered_family(root, family)
            continue

        # Some old projects retain children of a deleted or moved root. Each
        # disconnected branch needs its own root, without inventing ancestry.
        children = defaultdict(list)
        for task in family.values():
            children[task.parent_id].append(task)
        recovered = 0
        for root in family.values():
            if root.parent_id in family:
                continue
            branch = {}
            pending = [root]
            while pending:
                task = pending.pop()
                branch[task.id] = task
                pending.extend(reversed(children[task.id]))
            recovered += len(branch)
            yield root, _ordered_family(root, branch)
        require(recovered == len(family))


def _scope(db: Session, user: models.User, project_id: uuid.UUID, task_id: uuid.UUID | None) -> _Scope:
    """Load a bounded, owner-authorized graph without changing the active version."""
    project = get_project_with_auth(db, project_id, user)
    stmt = select(models.Task).where(models.Task.project_id == project.id)
    if task_id:
        selected = db.get(models.Task, task_id)
        require(selected and selected.project_id == project.id, "forbidden", 403)
        root_id = selected.group_id or selected.id
        stmt = stmt.where((models.Task.id == root_id) | (models.Task.group_id == root_id))
    limit = settings.EVOLUTION_ARCHIVE_MAX_VERSIONS
    tasks = db.exec(stmt.order_by(models.Task.created_time, models.Task.id).limit(limit + 1)).all()
    bounded(len(tasks) <= limit)
    require(tasks, "empty")
    members = []
    for root, by_id in ordered_task_families(tasks):
        # Mirror the first display of the tree without persisting a new selection.
        active = root.active_child_id
        if active not in by_id:
            active = max(
                (row for row in by_id.values() if row.id != root.id), key=lambda row: row.created_time, default=root
            ).id
        for number, row in enumerate(by_id.values()):
            warnings = []
            parent = row.parent_id
            if row.id == root.id and row.group_id is not None:
                parent = None
                warnings.append("missing_root")
            elif row.id != root.id and parent not in by_id:
                # Historical versions may survive deletion of an intermediate parent.
                parent = root.id
                warnings.append("missing_parent")
            if row.status in {models.TaskStatus.PENDING, models.TaskStatus.RUNNING}:
                warnings.append("running")
            if not row.input_data_path:
                warnings.append("missing_inputs")
            node = ArchiveNode(
                key=str(row.id),
                root=str(root.id),
                parent=str(parent) if parent else None,
                number=number,
                active=row.id == active,
            )
            workspace = settings.project_home_path / f"code_user-{project.user_id}" / str(row.id)
            try:
                scripts = tuple(project_scripts.inventory(workspace))
            except (OSError, ValueError):
                scripts = ()
                warnings.append("excluded")
            members.append(_Member(row, node, warnings, scripts))
    validate_graph([v.node for v in members])
    fingerprint = [
        [
            m.node.model_dump(),
            m.task.name,
            m.task.tag,
            m.task.description,
            m.task.version_time.isoformat(),
            m.task.status,
            m.task.input_data_path,
            m.task.input_args,
            m.scripts,
        ]
        for m in members
    ]
    revision = hashlib.sha256(
        encode_json([str(project.id), project.name, project.description, project.icon, fingerprint])
    )
    return _Scope(project, members, revision.hexdigest())


def _prefix(task: models.Task) -> str | None:
    if not task.input_data_path:
        return None
    prefix = safe_path(task.input_data_path.rstrip("/")) + "/"
    require(prefix.startswith(f"tasks/{task.id}/"), "forbidden", 403)
    return prefix


def _estimate(root: Path) -> tuple[int, int, int]:
    """Estimate common local result groups without reading files or following symlinks."""
    sizes = [0, 0, 0]
    if root.is_symlink() or root.parent.is_symlink() or not root.is_dir():
        return tuple(sizes)
    count = 0
    for folder, dirs, names in os.walk(root):
        parts = Path(folder).relative_to(root).parts
        if not parts:
            dirs[:] = [d for d in dirs if d in {"llm4ad", ".git", "offline-git"}]
        elif parts == ("llm4ad",):
            dirs[:] = [d for d in dirs if d == "run"]
        elif parts == ("llm4ad", "run"):
            dirs[:] = [d for d in dirs if d in {"best", "generated", "state", "logs"}]
        for name in names:
            count += 1
            if count > 5000:
                return tuple(sizes)
            path = Path(folder) / name
            if path.is_symlink() or not path.is_file():
                continue
            if "best" in parts or name == "summary.txt":
                index = 0
            elif "generated" in parts or "state" in parts or name == ".final_state.json":
                index = 1
            elif name.endswith(".log") or "logs" in parts or ".git" in parts or "offline-git" in parts:
                index = 2
            else:
                continue
            try:
                sizes[index] += path.stat().st_size
            except FileNotFoundError:
                continue
    return tuple(sizes)


def _preview_settings(member: _Member) -> tuple[str, int, list[str]]:
    """Estimate settings without resolving account providers for unselected versions."""
    saved = member.task.input_args or {}
    try:
        config, _ = config_service._normalize(saved, exporting=True)
        evolution = config.get("evolution", {})
        if not isinstance(evolution, dict):
            raise ValueError("Invalid evolution parameters")
    except (ValueError, TypeError):
        member.warnings.append("invalid_config")
        return "", 0, []
    # Only advertise explicit safe model labels. Packing resolves any missing
    # labels from accessible provider records for the selected tasks.
    labels = []
    for role in ("planner", "coder", "evaluator"):
        section = saved.get(role) or {}
        provider = section.get("provider")
        if not provider or provider == "default":
            continue
        label = "mock" if provider == "mock" else section.get("provider_model")
        if config_service._model_name(label) and label not in labels:
            labels.append(label)
    return str(evolution.get("type", "")), len(encode_json(config)), labels


def get_options(db: Session, user: models.User, project_id: uuid.UUID, task_id: uuid.UUID | None) -> ArchivePreview:
    """Summarize the available scope and immutable source revision."""
    scope = _scope(db, user, project_id, task_id)
    project = scope.project
    home = settings.project_home_path
    owner = home / f"code_user-{project.user_id}"
    ids = [m.task.id for m in scope.members if m.task.status in _TERMINAL]
    log_sizes = defaultdict(lambda: [0, 0])
    if ids:
        log = models.TaskLog
        size = func.coalesce(func.length(cast(log.data, Text)), 0) + func.coalesce(func.length(log.message), 0)
        stmt = select(log.task_id, log.type, func.sum(size)).where(log.task_id.in_(ids)).group_by(log.task_id, log.type)
        for version, kind, total in db.exec(stmt):
            if kind in HISTORY_EVENTS or kind in LOG_EVENTS:
                log_sizes[version][int(kind in LOG_EVENTS)] += int(total or 0)
    versions = []
    for member in scope.members:
        task = member.task
        prefix = _prefix(task)
        source_size = storage.get_prefix_total_size(prefix) if prefix else 0
        results, history, logs = _estimate(owner / str(task.id)) if task.id in ids else (0, 0, 0)
        for name in member.scripts:
            try:
                code_size, measured_size = project_scripts.sizes(owner / str(task.id), name)
            except (OSError, ValueError):
                member.warnings.append("excluded")
                continue
            results += measured_size
            source_size += code_size
        evolution_type, config_size, labels = _preview_settings(member)
        versions.append(
            ArchiveVersion(
                **member.node.model_dump(),
                name=member.name,
                tag=task.tag,
                status=task.status,
                created_time=task.created_time,
                evolution_type=evolution_type,
                size=source_size + config_size,
                results_size=results + (len(encode_json(task.reports)) if task.reports else 0),
                history_size=history + log_sizes[task.id][0],
                logs_size=logs + log_sizes[task.id][1],
                warnings=member.warnings,
                models=labels,
            )
        )
    return ArchivePreview(
        format="evolution",
        name=scope.name,
        description=project.description or "",
        icon=project.icon,
        versions=versions,
        warnings=[],
        transfer_id=None,
        revision=scope.revision,
    )


def _archive_members(scope: _Scope, selection: ExportSelection) -> list[_Member]:
    """Use archive-local identifiers and preserve the original display number."""
    single = selection.scope == "single"
    result = []
    keys: dict[str, str] = {}
    families: dict[str, int] = {}
    multiple = selection.scope == "project" or (not single and len({m.node.root for m in scope.members}) > 1)
    for member in scope.members:
        node = member.node
        if single and member.task.id != selection.task_id:
            continue
        family = families.setdefault(node.root, len(families))
        key = f"t{family}-v{node.number}" if multiple else f"v{node.number}"
        keys[node.key] = key
        result.append(
            _Member(
                member.task,
                ArchiveNode(
                    key=key,
                    number=node.number,
                    root=key if single else keys[node.root],
                    parent=keys[node.parent] if node.parent and not single else None,
                    active=single or node.active,
                ),
                member.warnings.copy(),
                member.scripts,
            )
        )
    validate_graph([m.node for m in result])
    return result


def _sources(member: _Member) -> tuple[str, dict[str, str]]:
    """Remove one common upload folder, retaining flat and mixed relative paths."""
    prefix = _prefix(member.task)
    if not prefix:
        return "code", {}
    keys = storage.list_objects(prefix)
    bounded(len(keys) <= settings.EVOLUTION_ARCHIVE_MAX_FILES)
    files = {}
    for key in sorted(keys):
        require(key.startswith(prefix), "forbidden", 403)
        if key.endswith("/"):
            continue
        relative = safe_path(key[len(prefix) :])
        if relative == ".keep":
            continue
        # Check the whole path before considering a wrapper. For example,
        # .git/config must never turn into an innocuous-looking file "config".
        if relative.casefold() == "validation.json" or not config_service.safe_input(relative):
            member.warnings.append("excluded")
            continue
        require(relative not in files)
        files[relative] = key
    folders = {path.partition("/")[0] if "/" in path else "" for path in files}
    folder = next(iter(folders)) if len(folders) == 1 else ""
    sources = {}
    for relative, key in files.items():
        name = relative.removeprefix(f"{folder}/") if folder else relative
        if name.casefold() == "validation.json":
            member.warnings.append("excluded")
            continue
        sources[name] = key
    if not sources or all(name.split("/")[-1] == ".keep" for name in sources):
        member.warnings.append("missing_inputs")
    return folder or "code", sources


def _stage_inputs(
    member: _Member,
    root: Path,
    body: bytes,
    check: Callable[[], None],
    progress: Callable[[int], None],
) -> tuple[str, dict[str, str]]:
    """Stream the saved source with hard per-file and per-version bounds."""
    folder, objects = _sources(member)
    hashes = {}
    total = 0
    for index, (name, key) in enumerate(objects.items(), 1):
        check()
        target = root / name
        target.parent.mkdir(exist_ok=True, parents=True)
        digest = hashlib.sha256()
        # The user's saved task parameters take precedence over a stale uploaded config.
        stream = iter([body]) if name == "config.yaml" else storage.iter_download(key)
        try:
            with target.open("xb") as output:
                for chunk in stream:
                    check()
                    total += len(chunk)
                    bounded(total <= settings.TASK_MAX_STORAGE_MB * CHUNK)
                    bounded(output.tell() + len(chunk) <= settings.TASK_MAX_FILE_SIZE_MB * CHUNK)
                    digest.update(chunk)
                    output.write(chunk)
        finally:
            if hasattr(stream, "close"):
                stream.close()
        hashes[name] = digest.hexdigest()
        progress(5 + 15 * index // len(objects))
    return folder, hashes


def _write_version(
    db: Session,
    user: models.User,
    selection: ExportSelection,
    member: _Member,
    writer: ArchiveWriter,
    temporary: Path,
    shared: dict[str, str],
    check: Callable[[], None],
    progress: Callable[[int], None],
) -> None:
    """Write a fully self-contained version, referring only to prior identical inputs."""
    task = member.task
    base = f"versions/{member.node.key}"
    source = temporary / "source"
    source.mkdir()
    config, bindings = config_service.export_config(db, task)
    if "project_name" not in (task.input_args or {}):
        # Only the generated fallback may be adapted from a free-form title.
        config["project_name"] = re.sub(r"[/\\:]+", "-", member.name).strip(". ") or "llm4ad"
    body = yaml.safe_dump(config, allow_unicode=True, sort_keys=False).encode()
    saved = parse_yaml(body)
    progress(5)
    folder, hashes = _stage_inputs(member, source, body, check, progress)
    # Run the same validation the recipient will use. This never loads task code.
    _, issues = config_service.import_config(
        db, user, saved, bindings, source, draft=task.status == models.TaskStatus.UNINITIALIZED
    )
    member.warnings.extend(issues)
    writer.write(f"{base}/config.yaml", [body])
    writer.json(
        f"{base}/environment.json",
        {
            "llm4ad_version": llm4ad.__version__,
            "exporter_python": platform.python_version(),
            "models": bindings,
        },
    )
    reused = {}
    has_history = task.status in _TERMINAL and (selection.results or selection.history or selection.logs)
    progress(25)
    for index, (name, digest) in enumerate(hashes.items(), 1):
        check()
        target = f"{base}/source/{name}"
        path = source / name
        if digest in shared:
            reused[name] = shared[digest]
            writer.reference(target, path.stat().st_size)
        else:
            with path.open("rb") as stream:
                require(writer.write(target, chunks(stream)) == digest, "stale", 409)
            if path.stat().st_size >= CHUNK // 4:
                shared[digest] = target
        progress(25 + (10 if has_history else 70) * index // len(hashes))

    if member.scripts:
        owner = db.get(models.Project, task.project_id).user_id
        root = settings.project_home_path / f"code_user-{owner}" / str(task.id)
        included = set()
        for name in member.scripts:
            check()
            try:
                files = project_scripts.read_bundle(root, name)
            except (OSError, ValueError):
                member.warnings.append("excluded")
                continue
            if not selection.results:
                files.pop("measurements.json", None)
            key = project_scripts.folder_name(files["analysis.py"], files.get("measurements.json"))
            if key in included:
                continue
            included.add(key)
            for filename, content in files.items():
                writer.write(f"{base}/script/{key}/{filename}", [content])

    if has_history:
        from app.services.evolution_archive_history import capture_history

        evidence = temporary / "evidence"
        evidence.mkdir()
        progress(35)
        try:
            notices = capture_history(
                db,
                task,
                evidence,
                results=selection.results,
                history=selection.history,
                logs=selection.logs,
                limit=byte_limit() - writer.size,
                check=check,
                progress=lambda percent: progress(35 + 45 * percent // 100),
            )
        except ValueError as exc:
            raise HTTPException(400, "invalid_history") from exc
        member.warnings.extend(notices)
        check()
        items = sorted(evidence.rglob("*"))
        for index, item in enumerate(items, 1):
            require(not item.is_symlink())
            if item.is_file():
                with item.open("rb") as stream:
                    writer.write(f"{base}/{item.relative_to(evidence).as_posix()}", chunks(stream))
            progress(80 + 18 * index // len(items))
    writer.json(
        f"{base}/metadata.json",
        {
            "name": member.name,
            "description": task.description or "",
            "tag": task.tag,
            "created_time": task.created_time.isoformat(),
            "status": task.status,
            "source_folder": folder,
            "shared": reused,
            "warnings": sorted(set(member.warnings)),
        },
    )


def _download_name(scope: _Scope, members: list[_Member], selection: ExportSelection) -> str:
    """Label downloads with the chosen scope, keeping IDs out of filenames."""

    def short_label(text: str) -> str:
        return re.sub(r"[^\w-]+", "-", text).strip("-")[:22]

    labels = ["LLM4AD", short_label(scope.name)]
    if selection.scope != "project":
        labels.append(short_label(members[0].name))
    labels.append(f"v{members[0].node.number}" if selection.scope == "single" else selection.scope)
    labels.append(datetime.now(UTC).strftime("%Y%m%d-%H%M%S"))
    return "-".join(filter(None, labels)) + ".zip"


def build_archive(
    db: Session,
    user: models.User,
    selection: ExportSelection,
    path: Path,
    *,
    progress: Callable[[int], None],
    check: Callable[[], None],
) -> tuple[str, list[str]]:
    """Build all requested versions or discard the incomplete ZIP on any error.

    Args:
        db: Dedicated read session for this export.
        user: Authenticated requester.
        selection: Exact scope and options from the preview.
        path: Non-existent private destination.
        progress: Report completed packaging stages across the selected versions.
        check: Raise if the user cancelled this transfer.

    Returns:
        Suggested download name and omission or portability warnings.
    """
    check()
    source_id = selection.task_id
    scope = _scope(db, user, selection.project_id, source_id)
    if selection.scope == "single" and selection.revision != scope.revision:
        # The user can pick a single version directly from a full project preview.
        source_id = None
        scope = _scope(db, user, selection.project_id, source_id)
    require(scope.revision == selection.revision, "stale", 409)
    members = _archive_members(scope, selection)
    filename = _download_name(scope, members, selection)
    manifest = Manifest(llm4ad_version=llm4ad.__version__, versions=[v.node for v in members])
    shared = {}
    with ArchiveWriter(path, check) as writer:
        writer.json("manifest.json", manifest.model_dump())
        writer.json(
            "project.json",
            {
                "name": scope.name,
                "description": scope.project.description or "",
                "icon": scope.project.icon,
            },
        )
        writer.write("README.md", [_README])
        last = 0
        for i, member in enumerate(members):

            def report(percent: int, index: int = i) -> None:
                nonlocal last
                current = 1 + 97 * (index * 100 + percent) // (len(members) * 100)
                if current > last:
                    last = current
                    progress(current)

            with TemporaryDirectory(dir=path.parent) as directory:
                _write_version(db, user, selection, member, writer, Path(directory), shared, check, report)
            report(100)
        check()
        db.expire_all()
        require(
            _scope(db, user, selection.project_id, source_id).revision == scope.revision,
            "stale",
            409,
        )
    return filename, sorted({notice for item in members for notice in item.warnings})
