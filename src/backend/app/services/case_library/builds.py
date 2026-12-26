"""Background conversion of a saved project selection into a draft archive."""

from __future__ import annotations

import uuid
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import HTTPException
from loguru import logger
from sqlmodel import Session

from app import models
from app.core.db import engine
from app.schemas.evolution_archive import ExportSelection
from app.services.case_library.publishing import (
    attach_archive,
    mark_build_failed,
    mark_publish_failed,
    publish_official_now,
    submit_version,
)
from app.services.case_library.validation import validate_archive
from app.services.evolution_archive_export import build_archive

_DETAIL_CODES = {
    "stale",
    "forbidden",
    "empty",
    "too_large",
    "invalid_config",
    "invalid_structure",
    "corrupt",
    "cancelled",
}


def _detail(exc: HTTPException) -> str:
    return exc.detail if isinstance(exc.detail, str) and exc.detail in _DETAIL_CODES else "build_failed"


def complete_project_draft(
    version_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    publish_official: bool = False,
    auto_submit: bool = False,
) -> None:
    """Build, inspect and attach the archive in a worker-owned session.

    Failures are recorded on the draft so the author can see that the source
    changed or became unavailable. No partial archive is attached.
    """
    with Session(engine) as db:
        version = db.get(models.CaseLibraryVersion, version_id)
        if version is None or version.status != models.VersionStatus.DRAFT:
            return
        if not version.source or version.source.get("kind") != "project":
            mark_build_failed(db, version_id, "invalid_source")
            return
        user = db.get(models.User, user_id)
        if user is None or not user.is_active:
            mark_build_failed(db, version_id, "forbidden")
            return
        try:
            selection = ExportSelection.model_validate(version.source["selection"])
            with TemporaryDirectory(prefix="case-library-build-") as temporary:
                path = Path(temporary) / "project.zip"
                build_archive(
                    db,
                    user,
                    selection,
                    path,
                    progress=lambda _value: None,
                    check=lambda: None,
                )
                report = validate_archive(db, user, path)
                attach_archive(db, version, path)
                version.validation_report = report
            db.add(version)
            db.commit()
        except HTTPException as exc:
            db.rollback()
            mark_build_failed(db, version_id, _detail(exc))
            return
        except Exception:
            db.rollback()
            logger.exception("Unable to build a catalog draft from an evolution project")
            mark_build_failed(db, version_id, "build_failed")
            return

        if publish_official:
            try:
                publish_official_now(db, user, version_id)
            except HTTPException as exc:
                db.rollback()
                detail = exc.detail if isinstance(exc.detail, str) and exc.detail else "publish_failed"
                mark_publish_failed(db, version_id, detail)
                logger.info("Official catalog draft built but not published: {}", detail)
        elif auto_submit:
            try:
                submit_version(db, user, version_id)
            except HTTPException as exc:
                # Keep the built draft available for manual submission when the
                # entry already has another version in the review queue.
                logger.info("Catalog draft built but not auto-submitted: {}", exc.detail)
