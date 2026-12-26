"""Import a published catalog snapshot into a personal project."""

from __future__ import annotations

import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from fastapi import HTTPException
from sqlmodel import Session, select

from app import models
from app.models.case_library import CaseLibraryImport, CaseStatus, VersionStatus
from app.schemas.case_library import ImportRequest
from app.schemas.evolution_archive import ArchivePreview, ImportSelection
from app.services.case_library import storage
from app.services.case_library.common import archive_link, version_for
from app.services.evolution_archive_import import commit_import
from app.services.evolution_archive_read import inspect_package

_NAMESPACE = uuid.UUID("8b52ed6c-7c2f-4f6b-9a63-2a8e37e0a51e")


def _transfer_id(user_id: uuid.UUID, request_id: uuid.UUID) -> uuid.UUID:
    return uuid.uuid5(_NAMESPACE, f"{user_id}:{request_id}")


def _importable(db: Session, version_id: uuid.UUID) -> tuple[models.CaseLibraryEntry, models.CaseLibraryVersion, Path]:
    version = version_for(db, version_id)
    entry = db.get(models.CaseLibraryEntry, version.entry_id)
    if entry is None:
        raise HTTPException(404, "case_not_found")
    if (
        entry.status != CaseStatus.ACTIVE
        or entry.current_version_id is None
        or version.status != VersionStatus.PUBLISHED
    ):
        raise HTTPException(404, "version_not_found")
    _, asset = archive_link(db, version.id)
    return entry, version, storage.verify(asset)


def preview_import(
    db: Session,
    user: models.User,
    version_id: uuid.UUID,
    *,
    request_id: uuid.UUID,
    language: Literal["zh", "en"],
) -> ArchivePreview:
    """Show archive versions and importer-specific model bindings without writing."""
    _, _, archive = _importable(db, version_id)
    with TemporaryDirectory(prefix="case-library-import-") as root:
        package = inspect_package(
            db,
            user,
            archive,
            Path(root),
            _transfer_id(user.id, request_id),
            language,
        )
        return package.preview


def import_version(
    db: Session,
    user: models.User,
    version_id: uuid.UUID,
    request: ImportRequest,
) -> models.CaseLibraryImport:
    """Create a new project or append tasks to an existing one atomically.

    When ``project_id`` is set the importer must own that project; ``name``
    then becomes the optional imported task name. Repeated requests use the
    same deterministic transfer ID and return the original import.
    """
    key = str(request.request_id)
    prior = db.exec(
        select(CaseLibraryImport).where(
            CaseLibraryImport.importer_id == user.id,
            CaseLibraryImport.idempotency_key == key,
        )
    ).first()
    if prior is not None:
        if prior.version_id != version_id:
            raise HTTPException(409, "idempotency_conflict")
        if prior.project_id is None:
            raise HTTPException(409, "project_deleted")
        return prior

    if request.project_id is not None:
        target = db.get(models.Project, request.project_id)
        if target is None:
            raise HTTPException(404, "project_not_found")
        if target.user_id != user.id:
            raise HTTPException(403, "forbidden")

    entry, version, archive = _importable(db, version_id)
    transfer_id = _transfer_id(user.id, request.request_id)
    selection = ImportSelection(
        project_id=request.project_id,
        version=request.version,
        name=request.name,
        description=request.description,
        icon=request.icon,
        language=request.language,
        enable_memory=request.enable_memory,
    )
    with TemporaryDirectory(prefix="case-library-import-") as root:
        package = inspect_package(db, user, archive, Path(root), transfer_id, request.language)
        if request.version is not None and not any(item.version.key == request.version for item in package.inputs):
            raise HTTPException(409, "stale")

        def record_source(project: models.Project, result) -> None:
            db.add(
                CaseLibraryImport(
                    entry_id=entry.id,
                    version_id=version.id,
                    importer_id=user.id,
                    project_id=project.id,
                    idempotency_key=key,
                    selection=selection.model_dump(mode="json"),
                    selected_task_id=result.task_id,
                    result=result.model_dump(mode="json"),
                )
            )

        try:
            result = commit_import(
                db,
                user,
                transfer_id,
                selection,
                package,
                Path(root),
                before_commit=record_source,
            )
        except HTTPException:
            raise
    db.expire_all()
    stored = db.exec(
        select(CaseLibraryImport).where(
            CaseLibraryImport.importer_id == user.id,
            CaseLibraryImport.idempotency_key == key,
        )
    ).first()
    if stored is None:
        # commit_import persists its own receipt; recover the source row by project.
        stored = db.exec(
            select(CaseLibraryImport).where(
                CaseLibraryImport.version_id == version.id,
                CaseLibraryImport.project_id == result.project_id,
            )
        ).first()
    if stored is None:
        raise HTTPException(409, "import_not_recorded")
    return stored
