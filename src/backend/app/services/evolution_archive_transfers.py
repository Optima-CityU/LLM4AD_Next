"""Share bounded transfer files between API workers on the project volume."""

from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from fastapi import BackgroundTasks, HTTPException
from loguru import logger
from sqlmodel import Session

from app import models
from app.core.config import settings
from app.schemas.evolution_archive import (
    ArchiveExport,
    ArchiveImported,
    ArchivePreview,
    ArchiveUpload,
    ExportSelection,
    ImportSelection,
)
from app.services.evolution_archive_config import MissingInput
from app.services.evolution_archive_export import build_archive
from app.services.evolution_archive_format import bounded, byte_limit, encode_json, read_json, require
from app.services.evolution_archive_import import commit_import, receipt
from app.services.evolution_archive_read import InspectedArchive, inspect_package
from app.services.project_service import get_project_with_auth

CHUNK_SIZE = 8 * 1024 * 1024
_MAX_TRANSFERS = 3
_DISPATCH_GRACE_SECONDS = 60
_FILE = "project.zip"
_STATE = "state.json"


def _root() -> Path:
    """Keep untrusted ZIPs outside both user IDE mounts and executable workspaces."""
    return settings.project_home_path / ".evolution-archives"


def _path(user_id: uuid.UUID, transfer_id: uuid.UUID) -> Path:
    root = _root()
    parent = root / str(user_id)
    path = parent / str(transfer_id)
    require(
        not root.is_symlink() and not parent.is_symlink() and not path.is_symlink() and path.is_dir(),
        "expired",
        404,
    )
    return path


@contextmanager
def _lock(path: Path) -> Iterator[None]:
    """Use a nonblocking process lock that the OS drops on worker exit."""
    try:
        stream = (path / ".lock").open("a+b")
    except FileNotFoundError as exc:
        raise HTTPException(404, "expired") from exc
    with stream:
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise HTTPException(409, "busy") from exc
        yield


def _expired(path: Path) -> bool:
    try:
        timestamp = (path / _STATE).stat().st_mtime
    except FileNotFoundError:
        timestamp = path.stat().st_mtime
    return timestamp + settings.EVOLUTION_ARCHIVE_TTL_MINUTES * 60 <= time.time()


def _state(path: Path) -> dict:
    if not (path / _STATE).is_file() or _expired(path) or (path / "cancel").exists():
        raise HTTPException(404, "expired")
    return read_json(path / _STATE)


def _store(path: Path, state: dict) -> None:
    temporary = path / ".state.tmp"
    temporary.write_bytes(encode_json(state))
    temporary.replace(path / _STATE)


def _purge(path: Path, *, keep_state: bool = False) -> None:
    """Drop all potentially large files while holding the transfer lock."""
    for entry in path.iterdir():
        if entry.name == ".lock" or (keep_state and entry.name in {_STATE, "cancel"}):
            continue
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink(missing_ok=True)


def _remove(path: Path) -> None:
    # Windows cannot remove the lock itself until its handle is closed.
    with suppress(FileNotFoundError):
        (path / ".lock").unlink(missing_ok=True)
        path.rmdir()


def _directories(path: Path) -> Iterator[Path]:
    for entry in path.iterdir():
        if entry.is_symlink() or not entry.is_dir():
            continue
        with suppress(ValueError):
            if str(uuid.UUID(entry.name)) == entry.name:
                yield entry


def _reap(owner: Path) -> None:
    for path in _directories(owner):
        with suppress(FileNotFoundError, HTTPException):
            if _expired(path) or (path / "cancel").exists():
                with _lock(path):
                    if not _expired(path) and not (path / "cancel").exists():
                        continue
                    _purge(path)
                _remove(path)


def cleanup_expired() -> None:
    """Expire abandoned reservations without interrupting active transfers."""
    root = _root()
    if root.is_dir() and not root.is_symlink():
        for owner in _directories(root):
            _reap(owner)


async def run_archive_cleanup_loop() -> None:
    """Clean up even if a browser never receives its transfer ID."""
    while True:
        try:
            await asyncio.to_thread(cleanup_expired)
        except OSError:
            logger.warning("Could not expire one or more evolution transfers")
        await asyncio.sleep(300)


def _reserve(user_id: uuid.UUID, state: dict) -> tuple[uuid.UUID, Path]:
    root = _root()
    owner = root / str(user_id)
    require(not root.is_symlink() and not owner.is_symlink(), "unavailable", 503)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    owner.mkdir(mode=0o700, exist_ok=True)
    with _lock(owner):
        _reap(owner)
        require(sum(1 for _ in _directories(owner)) < _MAX_TRANSFERS, "busy", 409)
        key = uuid.uuid4()
        path = owner / str(key)
        path.mkdir(mode=0o700)
        try:
            _store(path, state)
        except Exception:
            shutil.rmtree(path, ignore_errors=True)
            raise
    return key, path


def _try_release(path: Path) -> None:
    """Discard a cancelled transfer now, or leave teardown to its current lock holder."""
    try:
        with _lock(path):
            _purge(path)
        _remove(path)
    except (HTTPException, FileNotFoundError):
        return
    except OSError:
        logger.warning("Deferred cleanup for evolution transfer {}", path.name)


@contextmanager
def _active(path: Path) -> Iterator[None]:
    """Check cancellation after releasing the lock, including on failed inspections."""
    try:
        with _lock(path):
            yield
    finally:
        if (path / "cancel").exists():
            _try_release(path)


def discard(user_id: uuid.UUID, transfer_id: uuid.UUID) -> None:
    """Cancel or release a transfer without interrupting a confirmed database import."""
    try:
        path = _path(user_id, transfer_id)
        require(not (path / "committing").exists(), "busy", 409)
        (path / "cancel").touch()
        _try_release(path)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
    except FileNotFoundError:
        return


@contextmanager
def staged_upload_path(user_id: uuid.UUID, transfer_id: uuid.UUID) -> Iterator[Path]:
    """Yield a verified uploaded ZIP while its private transfer remains locked.

    Publication services ingest their own immutable copy before leaving this
    context and never retain the transfer path.
    """
    path = _path(user_id, transfer_id)
    with _active(path):
        state = _state(path)
        file = path / _FILE
        require(file.is_file() and file.stat().st_size == state["size"], "invalid_chunk", 409)
        yield file


def reserve_upload(user_id: uuid.UUID, size: int) -> ArchiveUpload:
    """Reserve one owner-scoped incoming ZIP, without preallocating the file."""
    bounded(0 < size <= byte_limit())
    transfer_id, _ = _reserve(user_id, {"size": size})
    return ArchiveUpload(transfer_id=transfer_id, offset=0, chunk_size=CHUNK_SIZE)


def append_chunk(user_id: uuid.UUID, transfer_id: uuid.UUID, offset: int, data: bytes) -> ArchiveUpload:
    """Accept sequential chunks and tolerate retries only for byte-identical ranges."""
    path = _path(user_id, transfer_id)
    with _active(path):
        state = _state(path)
        require("phase" not in state, "expired", 404)
        file = path / _FILE
        current = file.stat().st_size if file.exists() else 0
        end = offset + len(data)
        require(
            0 < len(data) <= CHUNK_SIZE and 0 <= offset <= current and end <= state["size"],
            "invalid_chunk",
            409,
        )
        if offset < current:
            with file.open("rb") as stream:
                stream.seek(offset)
                require(end <= current and stream.read(len(data)) == data, "invalid_chunk", 409)
        else:
            with file.open("ab") as stream:
                try:
                    stream.write(data)
                    stream.flush()
                except OSError:
                    stream.truncate(current)
                    raise
        (path / _STATE).touch()
        return ArchiveUpload(transfer_id=transfer_id, offset=end, chunk_size=CHUNK_SIZE)


def _upload(path: Path) -> dict:
    state = _state(path)
    require("phase" not in state, "expired", 404)
    file = path / _FILE
    require(file.is_file() and file.stat().st_size == state["size"], "invalid_chunk", 409)
    return state


def _bindings(package: InspectedArchive) -> str:
    """Ensure model choices have not silently changed after inspection."""
    return hashlib.sha256(encode_json([item.config for item in package.inputs])).hexdigest()


def inspect_upload(
    db: Session,
    user: models.User,
    transfer_id: uuid.UUID,
    language: Literal["en", "zh"],
) -> ArchivePreview:
    """Validate uploaded bytes in a disposable directory and retain only the review basis."""
    path = _path(user.id, transfer_id)
    with _active(path), TemporaryDirectory(dir=path) as root:
        state = _upload(path)
        package = inspect_package(db, user, path / _FILE, Path(root), transfer_id, language)
        state.update(revision=package.preview.revision, bindings=_bindings(package))
        _store(path, state)
        return package.preview


def import_upload(
    db: Session,
    user: models.User,
    transfer_id: uuid.UUID,
    selection: ImportSelection,
) -> ArchiveImported:
    """Revalidate the inspected upload and recover receipts after lost HTTP responses."""
    prior = receipt(db, user, transfer_id, selection)
    if prior is not None:
        return prior
    path = _path(user.id, transfer_id)
    with _active(path):
        committing = path / "committing"
        committing.touch()
        try:
            state = _upload(path)
            require("revision" in state, "stale", 409)
            with TemporaryDirectory(dir=path) as root:
                package = inspect_package(
                    db, user, path / _FILE, Path(root), transfer_id, selection.language, revision=state["revision"]
                )
                require(_bindings(package) == state.get("bindings"), "stale", 409)
                result = commit_import(db, user, transfer_id, selection, package, Path(root))
            (path / "cancel").touch()
            return result
        finally:
            committing.unlink(missing_ok=True)


def start_export(
    db: Session,
    user: models.User,
    selection: ExportSelection,
    jobs: BackgroundTasks,
) -> ArchiveExport:
    """Authorize synchronously, then pack in a worker with its own database session."""
    project = get_project_with_auth(db, selection.project_id, user)
    if selection.task_id:
        task = db.get(models.Task, selection.task_id)
        require(task and task.project_id == project.id, "forbidden", 403)
    transfer_id, _ = _reserve(user.id, {"phase": "packing", "progress": 0})
    jobs.add_task(_pack, db.get_bind(), user.id, transfer_id, selection)
    return ArchiveExport(transfer_id=transfer_id, phase="packing", progress=0)


def _pack(engine, user_id: uuid.UUID, transfer_id: uuid.UUID, selection: ExportSelection) -> None:
    """Publish a ZIP only after the final source check and checksum index succeed."""
    try:
        path = _path(user_id, transfer_id)
        with _active(path):
            state = _state(path)
            if state.get("phase") != "packing" or state["progress"] != 0:
                return
            cancel = path / "cancel"
            file = path / _FILE

            def check() -> None:
                if cancel.exists():
                    raise HTTPException(409, "cancelled")

            def progress(value: int) -> None:
                check()
                if value > state["progress"]:
                    state["progress"] = value
                    _store(path, state)

            try:
                # Only the lock holder can advertise that dispatch has completed.
                progress(1)
                with Session(engine) as db:
                    user = db.get(models.User, user_id)
                    require(user and user.is_active, "forbidden", 403)
                    filename, notices = build_archive(db, user, selection, file, progress=progress, check=check)
                check()
                _store(
                    path,
                    {
                        "phase": "ready",
                        "progress": 100,
                        "size": file.stat().st_size,
                        "warnings": notices,
                        "filename": filename,
                    },
                )
            except Exception as exc:
                file.unlink(missing_ok=True)
                detail = "unavailable"
                if isinstance(exc, HTTPException):
                    detail = "forbidden" if exc.status_code in {403, 404} else exc.detail
                elif isinstance(exc, MissingInput):
                    detail = "missing_input"
                elif isinstance(exc, ValueError):
                    detail = "invalid_config"
                else:
                    logger.warning("Evolution packing failed for {} ({})", transfer_id, type(exc).__name__)
                _store(path, {"phase": "failed", "progress": 0, "detail": detail})
    except (FileNotFoundError, HTTPException):
        # A cancellation can race the start of the worker.
        return


def export_status(user_id: uuid.UUID, transfer_id: uuid.UUID) -> ArchiveExport:
    """Fail abandoned jobs once the packer's OS lock is no longer held."""
    path = _path(user_id, transfer_id)
    state = _state(path)
    require("phase" in state, "expired", 404)
    if state["phase"] == "packing":
        try:
            # A queued job has no worker yet. Never race normal dispatch for the lock.
            if state["progress"] or time.time() - (path / _STATE).stat().st_mtime > _DISPATCH_GRACE_SECONDS:
                with _active(path):
                    # A worker may have published a ready archive since the first read.
                    state = _state(path)
                    if state["phase"] == "packing":
                        state.update(phase="failed", detail="interrupted")
                        _store(path, state)
                        _purge(path, keep_state=True)
        except FileNotFoundError as exc:
            raise HTTPException(404, "expired") from exc
        except HTTPException as exc:
            if exc.detail != "busy":
                raise
    return ArchiveExport(transfer_id=transfer_id, **state)


@contextmanager
def download(user_id: uuid.UUID, transfer_id: uuid.UUID) -> Iterator[tuple[Path, str]]:
    """Keep the packer and expiry worker from removing an in-flight response."""
    path = _path(user_id, transfer_id)
    with _active(path):
        state = _state(path)
        require("phase" in state, "expired", 404)
        status = ArchiveExport(transfer_id=transfer_id, **state)
        require(status.phase == "ready", status.detail or "busy", 409)
        file = path / _FILE
        require(file.is_file() and file.stat().st_size == status.size, "expired", 404)
        yield file, state.get("filename", "LLM4AD-evolution.zip")
