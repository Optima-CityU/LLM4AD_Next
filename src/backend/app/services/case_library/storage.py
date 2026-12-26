"""Immutable content-addressed storage for published catalog files."""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import BinaryIO

from fastapi import HTTPException
from loguru import logger
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from app import models
from app.core.config import settings
from app.services.evolution_archive_format import CHUNK, bounded, file_digest, require

_HASH = re.compile(r"^[0-9a-f]{64}$")


def root() -> Path:
    """Return the persistent, non-user-writable catalog volume."""
    path = settings.project_home_path / ".case-library"
    require(not path.is_symlink(), "unavailable", 503)
    return path


def asset_path(asset: models.CaseLibraryAsset) -> Path:
    """Resolve a stored object without accepting a caller-controlled path."""
    require(_HASH.fullmatch(asset.storage_key), "corrupt")
    path = root() / "assets" / asset.storage_key[:2] / asset.storage_key
    require(path.is_file() and not path.is_symlink(), "asset_missing", 409)
    return path


def verify(asset: models.CaseLibraryAsset) -> Path:
    """Check size and digest before review approval or import."""
    path = asset_path(asset)
    require(path.stat().st_size == asset.byte_size, "asset_corrupt", 409)
    require(file_digest(path) == asset.sha256, "asset_corrupt", 409)
    return path


def _target(digest: str) -> Path:
    base = root() / "assets"
    base.mkdir(parents=True, exist_ok=True)
    folder = base / digest[:2]
    folder.mkdir(parents=True, exist_ok=True)
    return folder / digest


def ingest(db: Session, source: Path, media_type: str) -> models.CaseLibraryAsset:
    """Copy a validated local file into immutable storage and return its row."""
    require(source.is_file() and not source.is_symlink(), "invalid_structure")
    digest = file_digest(source)
    size = source.stat().st_size
    bounded(size <= settings.EVOLUTION_ARCHIVE_MAX_MB * CHUNK)
    existing = db.exec(
        select(models.CaseLibraryAsset).where(models.CaseLibraryAsset.sha256 == digest).with_for_update(key_share=True)
    ).first()
    if existing is not None:
        require(existing.byte_size == size, "corrupt")
        return existing

    target = _target(digest)
    if not target.exists():
        temporary = target.with_name(f".{uuid.uuid4().hex}.tmp")
        try:
            with source.open("rb") as incoming, temporary.open("xb") as outgoing:
                shutil.copyfileobj(incoming, outgoing, CHUNK)
                outgoing.flush()
                os.fsync(outgoing.fileno())
            if file_digest(temporary) != digest:
                raise HTTPException(409, "asset_corrupt")
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
    else:
        require(target.stat().st_size == size, "corrupt")

    asset = models.CaseLibraryAsset(
        sha256=digest,
        byte_size=size,
        media_type=media_type,
        storage_key=digest,
    )
    try:
        with db.begin_nested():
            db.add(asset)
            db.flush()
    except IntegrityError as exc:
        # Another request stored the same content concurrently. Reuse its row
        # instead of failing the caller's publication.
        existing = db.exec(
            select(models.CaseLibraryAsset)
            .where(models.CaseLibraryAsset.sha256 == digest)
            .with_for_update(key_share=True)
        ).first()
        if existing is None:
            raise HTTPException(409, "corrupt") from exc
        return existing
    return asset


def cleanup_unreferenced_assets(db: Session, asset_ids: list[uuid.UUID]) -> None:
    """Remove storage rows and bytes no version references after a commit.

    Each asset is locked before checking references and moving its file out of
    the content-addressed path. Concurrent ingests use a key-share lock, so
    they either attach a reference before cleanup runs or wait and store the
    bytes again after the row is gone.
    """
    for asset_id in sorted(set(asset_ids), key=str):
        _cleanup_asset(db, asset_id)


def _cleanup_asset(db: Session, asset_id: uuid.UUID) -> None:
    target: Path | None = None
    trash: Path | None = None
    try:
        asset = db.exec(
            select(models.CaseLibraryAsset)
            .where(models.CaseLibraryAsset.id == asset_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).first()
        if asset is None:
            db.rollback()
            return
        referenced = db.exec(
            select(models.CaseLibraryVersionAsset.id)
            .where(models.CaseLibraryVersionAsset.asset_id == asset.id)
            .limit(1)
        ).first()
        if referenced is not None:
            db.rollback()
            return
        if not _HASH.fullmatch(asset.storage_key):
            logger.warning("Skipped catalog asset cleanup with invalid storage key: {}", asset_id)
            db.rollback()
            return
        target = root() / "assets" / asset.storage_key[:2] / asset.storage_key
        if target.is_symlink():
            logger.warning("Skipped catalog asset cleanup for symbolic link: {}", target)
            db.rollback()
            return
        if target.is_file():
            trash = target.with_name(f".{uuid.uuid4().hex}.delete")
            os.replace(target, trash)
        db.delete(asset)
        db.commit()
    except Exception:
        db.rollback()
        if trash is not None and target is not None and trash.exists():
            try:
                row_exists = db.get(models.CaseLibraryAsset, asset_id) is not None
                if row_exists:
                    os.replace(trash, target)
                else:
                    trash.unlink(missing_ok=True)
            except Exception:
                logger.exception("Unable to restore catalog asset after failed cleanup: {}", asset_id)
        logger.exception("Unable to clean up unreferenced catalog asset: {}", asset_id)
        return
    if trash is not None:
        try:
            trash.unlink(missing_ok=True)
        except OSError:
            logger.exception("Unable to remove deleted catalog asset file: {}", trash)


def ingest_stream(db: Session, stream: BinaryIO, media_type: str) -> models.CaseLibraryAsset:
    """Stage an uploaded stream in the asset directory before hashing it."""
    staging = root() / "staging"
    staging.mkdir(parents=True, exist_ok=True)
    temporary = staging / f"{uuid.uuid4().hex}.bin"
    digest = hashlib.sha256()
    size = 0
    try:
        with temporary.open("xb") as target:
            for chunk in iter(lambda: stream.read(CHUNK), b""):
                size += len(chunk)
                bounded(size <= settings.EVOLUTION_ARCHIVE_MAX_MB * CHUNK)
                digest.update(chunk)
                target.write(chunk)
        asset = ingest(db, temporary, media_type)
        require(asset.sha256 == digest.hexdigest(), "corrupt")
        return asset
    finally:
        temporary.unlink(missing_ok=True)
