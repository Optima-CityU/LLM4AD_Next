"""Passive archive checks for catalog publication and review."""

from __future__ import annotations

import uuid
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlmodel import Session

from app import models
from app.services.case_library.common import utcnow
from app.services.evolution_archive_read import inspect_package


def validate_archive(
    db: Session,
    user: models.User,
    path: Path,
    *,
    transfer_id: uuid.UUID | None = None,
) -> dict:
    """Validate a ZIP without executing user code and return a stable report.

    The archive is inspected as the submitting account only to resolve safe
    defaults and binding notices. Those notices never affect approval; they
    are recomputed against the importer when a project is created.
    """
    with TemporaryDirectory(prefix="case-library-check-") as root:
        package = inspect_package(
            db,
            user,
            path,
            Path(root),
            transfer_id or uuid.uuid4(),
            "en",
        )
        preview = package.preview
    return {
        "state": "ready",
        "validator": 1,
        "format": preview.format,
        "platform_version": package.platform_version,
        "name": preview.name,
        "version_count": len(preview.versions),
        "warnings": list(preview.warnings),
        "versions": [
            {
                "key": item.key,
                "number": item.number,
                "name": item.name,
                "status": item.status.value,
                "warnings": list(item.warnings),
                "size": item.size,
            }
            for item in preview.versions
        ],
        "checked_at": utcnow().isoformat(),
    }


def failed_report(detail: str) -> dict:
    """Persist a bounded failure marker without exposing server paths."""
    return {"state": "failed", "validator": 1, "detail": detail[:128], "checked_at": utcnow().isoformat()}
