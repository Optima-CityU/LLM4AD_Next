"""Atomically rebuild task families using new database and object identities."""

from __future__ import annotations

import hashlib
import io
import shutil
import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path

from fastapi import HTTPException
from loguru import logger
from sqlmodel import Session

from app import models
from app.core.config import settings
from app.core.storage import storage
from app.schemas.evolution_archive import ArchiveImported, ArchiveOrigin, ImportSelection
from app.services import memory_service
from app.services.evolution_archive_format import encode_json, require
from app.services.evolution_archive_history import restore_history
from app.services.evolution_archive_read import InspectedArchive, VersionInput
from app.services.project_service import get_project_with_auth
from app.services.task_service.crud import merge_memory_defaults


def _fingerprint(selection: ImportSelection) -> str:
    return hashlib.sha256(encode_json(selection.model_dump(mode="json"))).hexdigest()


def receipt(
    db: Session,
    user: models.User,
    transfer_id: uuid.UUID,
    selection: ImportSelection,
) -> ArchiveImported | None:
    """Recover a lost acknowledgment only for the identical user and selection."""
    stored = db.get(models.EvolutionImportReceipt, transfer_id)
    if stored is None:
        return None
    require(stored.user_id == user.id, "expired", 404)
    require(stored.fingerprint == _fingerprint(selection), "stale", 409)
    result = ArchiveImported.model_validate(stored.response)
    get_project_with_auth(db, result.project_id, user)
    return result


def _upload(task: models.Task, item: VersionInput, uploaded: list[str]) -> None:
    """Keep one top-level directory per task, including empty drafts."""
    base = f"{task.input_data_path}/{item.folder}/"
    before = len(uploaded)
    for path in item.source.rglob("*"):
        if path.is_file():
            key = base + path.relative_to(item.source).as_posix()
            # The store may have persisted a write before returning an error.
            uploaded.append(key)
            with path.open("rb") as stream:
                storage.upload(key, stream)
    if len(uploaded) == before:
        key = base + ".keep"
        uploaded.append(key)
        storage.upload(key, io.BytesIO())


def _stage_evidence(db: Session, task: models.Task, item: VersionInput, temporary: Path) -> bool:
    """Prepare passive run artifacts, isolated from any previous task files."""
    if not item.evidence and not item.scripts:
        return False
    temporary.mkdir(mode=0o700)
    try:
        meaningful = restore_history(db, task, item.evidence, temporary) if item.evidence else False
    except ValueError as exc:
        raise HTTPException(400, "invalid_structure") from exc
    for source in item.source.rglob("*"):
        if source.is_file():
            dest = temporary / source.relative_to(item.source)
            require(not dest.exists())
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)
    if item.scripts:
        target = temporary / "script"
        require(not target.exists() or target.is_dir())
        for folder in item.scripts.iterdir():
            require(not (target / folder.name).exists())
            shutil.copytree(folder, target / folder.name)
    return meaningful


def _publish(workspace: Path, user_id: uuid.UUID, task_id: uuid.UUID) -> Path:
    """Atomically publish a complete directory using only server-minted names."""
    home = settings.project_home_path
    owner = home / f"code_user-{user_id}"
    owner.mkdir(exist_ok=True, parents=True)
    dest = owner / str(task_id)
    require(owner.is_dir() and not owner.is_symlink() and not dest.is_symlink() and not dest.exists())
    workspace.rename(dest)
    return dest


def commit_import(
    db: Session,
    user: models.User,
    transfer_id: uuid.UUID,
    selection: ImportSelection,
    package: InspectedArchive,
    temporary: Path,
    *,
    before_commit: Callable[[models.Project, ArchiveImported], None] | None = None,
) -> ArchiveImported:
    """Restore exactly the selection and persist its receipt in one SQL transaction.

    Args:
        db: Request-scoped session without unrelated pending mutations.
        user: Account authorizing this import.
        transfer_id: Locked upload ID, also the retry key.
        selection: Destination overrides and optional local version key.
        package: Revalidated private archive.
        temporary: Private directory on the project volume.

    Returns:
        The selected active destination, suitable for a direct link to the workspace.
    """
    prior = receipt(db, user, transfer_id, selection)
    if prior is not None:
        return prior
    preview = package.preview
    require(transfer_id == preview.transfer_id, "stale", 409)
    selected = [item for item in package.inputs if selection.version is None or selection.version == item.version.key]
    require(selected, "stale", 409)
    single = len(selected) == 1
    ids = {item.version.key: uuid.uuid4() for item in selected}
    active = {item.version.root: ids[item.version.key] for item in selected if item.version.active}
    if selection.project_id:
        project = get_project_with_auth(db, selection.project_id, user)
        require(project.user_id == user.id, "forbidden", 403)
    else:
        project = models.Project(
            name=selection.name or preview.name,
            description=preview.description if selection.description is None else selection.description,
            icon=preview.icon if selection.icon is None else selection.icon,
            user_id=user.id,
        )

    uploaded = []
    published = []
    committing = False
    warnings = set(preview.warnings)
    now = datetime.now(UTC)
    try:
        db.add(project)
        db.flush()
        # The normal lazy initializers can commit. Create these defaults inside this transaction instead.
        defaults = memory_service.get_project_memory_config(db, project.id, user, commit=False)
        binding_error = memory_service.get_mindmemos_provider_binding_error(db, user)
        for i, item in enumerate(selected):
            version = item.version
            warnings.update(version.warnings)
            parent = None if single else version.parent
            config = dict(item.config)
            memory = dict(config.get("memory") or {})
            if selection.enable_memory is not None:
                memory["enabled"] = selection.enable_memory
            config["memory"] = memory
            merge_memory_defaults(config, defaults, binding_error, memory)
            task_id = ids[version.key]
            # Keep chronological UI numbering even when several rows are created within one millisecond.
            created = now - timedelta(milliseconds=len(selected) - i)
            task = models.Task(
                id=task_id,
                project_id=project.id,
                name=selection.name if selection.project_id and single and selection.name else version.name,
                description=item.description,
                tag=version.tag,
                created_time=created,
                updated_time=now,
                version_time=now,
                input_args=config,
                input_data_path=f"tasks/{task_id}/{uuid.uuid4().hex}",
                parent_id=ids[parent] if parent else None,
                group_id=ids[version.root] if parent else None,
                active_child_id=(task_id if single else active[version.root]) if not parent else None,
                status=models.TaskStatus.UNINITIALIZED,
                ai_built=False,
                celery_task_id=None,
            )
            db.add(task)
            db.flush()
            _upload(task, item, uploaded)
            workspace = temporary / str(task.id)
            evidence = _stage_evidence(db, task, item, workspace)
            if evidence:
                task.status = version.status
            task.archive_origin = ArchiveOrigin(
                number=version.number,
                created_time=version.created_time,
                imported_at=now,
                status=version.status,
                has_evidence=evidence,
                platform_version=package.platform_version,
            ).model_dump(mode="json")
            # Older imports may need a read-only lookup of orphaned planner
            # documents. This internal marker is never accepted from the ZIP.
            task.archive_origin["graph_indexed"] = True
            if workspace.exists():
                published.append(_publish(workspace, user.id, task.id))
        first = selected[0].version
        result = ArchiveImported(
            project_id=project.id,
            task_id=ids[first.key] if single else active[first.root],
            versions=len(selected),
            families=1 if single else len(active),
            warnings=sorted(warnings),
        )
        if before_commit is not None:
            before_commit(project, result)
        db.add(
            models.EvolutionImportReceipt(
                id=transfer_id,
                task_id=result.task_id,
                user_id=user.id,
                response=result.model_dump(mode="json"),
                fingerprint=_fingerprint(selection),
            )
        )
        db.flush()
        committing = True
        db.commit()
        return result
    except Exception:
        db.rollback()
        if committing:
            # A lost COMMIT response is ambiguous. Compensate only after a fresh
            # read proves that the newly minted task was not committed.
            with Session(db.get_bind()) as probe:
                stored = probe.get(models.EvolutionImportReceipt, transfer_id)
                if stored and stored.task_id == result.task_id:
                    return ArchiveImported.model_validate(stored.response)
        for path in published:
            shutil.rmtree(path, ignore_errors=True)
        if uploaded:
            try:
                storage.delete_many(uploaded)
            except Exception:
                logger.exception("Unable to remove orphan inputs for an interrupted evolution archive import")
        raise
