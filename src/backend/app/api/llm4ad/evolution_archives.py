"""Authenticated export, resumable ZIP upload and two-phase evolution import."""

import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from app.api.deps import CurrentUser, SessionDep
from app.schemas.evolution_archive import (
    ArchiveExport,
    ArchiveImported,
    ArchivePreview,
    ArchiveUpload,
    ArchiveUploadRequest,
    ExportSelection,
    ImportSelection,
)
from app.services import evolution_archive_export as exports
from app.services import evolution_archive_transfers as transfers
from app.services.evolution_archive_format import bounded, require
from app.services.task_service.workspace_download import workspace_attachment_disposition

router = APIRouter(prefix="/evolution-archives", tags=["llm4ad.evolution-archives"])


@router.get("/options")
def get_evolution_archive_options(
    session: SessionDep,
    current_user: CurrentUser,
    project_id: uuid.UUID,
    task_id: uuid.UUID | None = None,
) -> ArchivePreview:
    """Read a project or version family without changing its active version."""
    try:
        return exports.get_options(session, current_user, project_id, task_id)
    except ValueError as exc:
        raise HTTPException(400, "invalid_config") from exc


@router.post("/exports", status_code=202)
def start_evolution_export(
    session: SessionDep,
    current_user: CurrentUser,
    selection: ExportSelection,
    background_tasks: BackgroundTasks,
) -> ArchiveExport:
    """Create a private packaging job."""
    return transfers.start_export(session, current_user, selection, background_tasks)


@router.get("/exports/{transfer_id}")
def get_evolution_export(current_user: CurrentUser, transfer_id: uuid.UUID) -> ArchiveExport:
    """Report progress or partial-content warnings."""
    return transfers.export_status(current_user.id, transfer_id)


def _download(current_user: CurrentUser, transfer_id: uuid.UUID) -> Iterator[tuple[Path, str]]:
    with transfers.download(current_user.id, transfer_id) as attachment:
        yield attachment


@router.get(
    "/exports/{transfer_id}/download",
    response_class=FileResponse,
    responses={200: {"content": {"application/zip": {"schema": {"type": "string", "format": "binary"}}}}},
)
def download_evolution_export(attachment: Annotated[tuple[Path, str], Depends(_download)]) -> FileResponse:
    """Stream a finalized ZIP, supporting range requests."""
    path, filename = attachment
    return FileResponse(
        path,
        media_type="application/zip",
        headers={
            "Content-Disposition": workspace_attachment_disposition(filename),
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.delete("/transfers/{transfer_id}", status_code=204)
def discard_evolution_transfer(current_user: CurrentUser, transfer_id: uuid.UUID) -> Response:
    """Cancel or release a transfer without deleting any saved project."""
    transfers.discard(current_user.id, transfer_id)
    return Response(status_code=204)


@router.post("/uploads", status_code=201)
def create_evolution_upload(current_user: CurrentUser, upload: ArchiveUploadRequest) -> ArchiveUpload:
    """Reserve an upload after checking the declared ZIP size."""
    return transfers.reserve_upload(current_user.id, upload.size)


@router.put(
    "/uploads/{transfer_id}",
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/octet-stream": {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
async def upload_evolution_chunk(
    current_user: CurrentUser,
    transfer_id: uuid.UUID,
    offset: Annotated[int, Query(ge=0)],
    request: Request,
) -> ArchiveUpload:
    """Enforce a per-chunk limit even if the client omits Content-Length."""
    require(
        request.headers.get("content-type", "").split(";")[0].lower() == "application/octet-stream",
        "invalid_chunk",
        415,
    )
    length = request.headers.get("content-length")
    if length is not None:
        require(length.isdecimal() and len(length) <= 20, "invalid_chunk")
        bounded(int(length) <= transfers.CHUNK_SIZE)
    buffer = bytearray()
    async for part in request.stream():
        bounded(len(buffer) + len(part) <= transfers.CHUNK_SIZE)
        buffer.extend(part)
    require(length is None or len(buffer) == int(length), "invalid_chunk")
    return await run_in_threadpool(transfers.append_chunk, current_user.id, transfer_id, offset, bytes(buffer))


@router.post("/uploads/{transfer_id}/inspect")
def inspect_evolution_upload(
    session: SessionDep,
    current_user: CurrentUser,
    transfer_id: uuid.UUID,
    language: Literal["en", "zh"] = "en",
) -> ArchivePreview:
    """Inspect all versions and present portable configuration and model binding notices."""
    return transfers.inspect_upload(session, current_user, transfer_id, language)


@router.post("/uploads/{transfer_id}/import")
def import_evolution_archive(
    session: SessionDep,
    current_user: CurrentUser,
    transfer_id: uuid.UUID,
    selection: ImportSelection,
) -> ArchiveImported:
    """Commit an inspected selection or return the original receipt for an exact retry."""
    return transfers.import_upload(session, current_user, transfer_id, selection)
