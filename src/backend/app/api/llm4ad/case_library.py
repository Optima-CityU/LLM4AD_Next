"""Authenticated curated case library API."""

from __future__ import annotations

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Response
from fastapi.responses import FileResponse
from loguru import logger
from sqlmodel import Session, select

from app import models
from app.api.deps import CurrentUser, SessionDep, require_permission
from app.models.case_library import CaseKind, CaseLibraryImport, CaseStatus
from app.schemas.case_library import (
    Capabilities,
    CaseDetail,
    CaseList,
    CaseSummary,
    DraftCreate,
    DraftUpdate,
    EntryActionRequest,
    EventView,
    ImportOriginView,
    ImportPreview,
    ImportPreviewRequest,
    ImportRequest,
    ImportResult,
    MyCaseView,
    ReasonRequest,
    ReviewQueue,
    ReviewRequest,
    TagFacet,
    VersionView,
)
from app.services import evolution_archive_transfers as uploads
from app.services.case_library import builds, catalog, importer, publishing, storage
from app.services.case_library.common import (
    OFFICIAL_PERMISSION,
    REVIEW_PERMISSION,
    archive_link,
    content_for,
    entry_for,
    is_official_publisher,
    is_reviewer,
    version_for,
    version_view,
)
from app.services.project_service import get_project_with_auth
from app.services.task_service.workspace_download import workspace_attachment_disposition

router = APIRouter(prefix="/case-library", tags=["llm4ad.case-library"])


def _view(db: Session, version: models.CaseLibraryVersion) -> VersionView:
    entry = entry_for(db, version.entry_id)
    return version_view(db, entry, version)


def _create_version(
    db: Session,
    user: models.User,
    payload: DraftCreate,
    background: BackgroundTasks,
    *,
    kind: CaseKind,
    entry_id: uuid.UUID | None = None,
    publish_official: bool = False,
) -> VersionView:
    source = payload.source
    auto_submit = payload.auto_submit and kind == CaseKind.COMMUNITY and not publish_official
    if source.kind == "upload":
        try:
            with uploads.staged_upload_path(user.id, source.transfer_id) as path:
                entry, version = publishing.create_draft(
                    db,
                    user,
                    payload,
                    kind=kind,
                    entry_id=entry_id,
                    archive_path=path,
                    publish_official=publish_official,
                )
                if auto_submit:
                    try:
                        version = publishing.submit_version(db, user, version.id)
                    except HTTPException as exc:
                        # The draft is already saved; keep it editable when automatic
                        # submission is blocked (for example another version is pending).
                        logger.info("Case draft created but not auto-submitted: {}", exc.detail)
        finally:
            uploads.discard(user.id, source.transfer_id)
    else:
        entry, version = publishing.create_draft(
            db,
            user,
            payload,
            kind=kind,
            entry_id=entry_id,
            archive_path=None,
        )
        background.add_task(
            builds.complete_project_draft,
            version.id,
            user.id,
            publish_official=publish_official,
            auto_submit=auto_submit,
        )
    return _view(db, version)


@router.get("/capabilities", response_model=Capabilities)
def capabilities(current_user: CurrentUser) -> Capabilities:
    """Tell the UI which management pages to offer; endpoints still enforce access."""
    return Capabilities(
        review=is_reviewer(current_user),
        publish_official=is_official_publisher(current_user),
    )


@router.get("/cases", response_model=CaseList)
def list_cases(
    db: SessionDep,
    _current_user: CurrentUser,
    kind: CaseKind | None = None,
    tag: str | None = Query(default=None, max_length=64),
    q: str | None = Query(default=None, max_length=100),
    sort: Literal["newest", "popular"] = "newest",
    limit: int = Query(default=24, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
) -> CaseList:
    """Browse current public versions of listed catalog entries."""
    return catalog.list_cases(db, kind=kind, tag=tag, query=q, sort=sort, limit=limit, offset=offset)


@router.get("/tags", response_model=list[TagFacet])
def list_tags(db: SessionDep, _current_user: CurrentUser) -> list[TagFacet]:
    """List public tags with usage counts for catalog filtering."""
    return catalog.list_tags(db)


@router.get("/cases/{slug}", response_model=CaseDetail)
def get_case(
    db: SessionDep,
    current_user: CurrentUser,
    slug: str,
    version: int | None = Query(default=None, ge=1),
) -> CaseDetail:
    """Read the current or a selected historical version."""
    return catalog.get_case(db, current_user, slug=slug, version_number=version)


@router.get("/mine", response_model=list[MyCaseView])
def my_cases(db: SessionDep, current_user: CurrentUser) -> list[MyCaseView]:
    """List the current user's community entries and all versions."""
    return catalog.my_cases(db, current_user)


@router.get("/mine/entries", response_model=list[CaseSummary])
def my_entries(db: SessionDep, current_user: CurrentUser) -> list[CaseSummary]:
    """List the current user's entries as lightweight publish-target options."""
    return catalog.my_entries(db, current_user)


@router.post("/cases", response_model=VersionView, status_code=201)
def create_case_draft(
    db: SessionDep,
    current_user: CurrentUser,
    payload: DraftCreate,
    background: BackgroundTasks,
) -> VersionView:
    """Create a community case and its first draft version."""
    return _create_version(db, current_user, payload, background, kind=CaseKind.COMMUNITY)


@router.post("/cases/{entry_id}/versions", response_model=VersionView, status_code=201)
def create_next_version(
    db: SessionDep,
    current_user: CurrentUser,
    entry_id: uuid.UUID,
    payload: DraftCreate,
    background: BackgroundTasks,
) -> VersionView:
    """Start a new immutable version under an existing community case."""
    entry = entry_for(db, entry_id)
    if entry.kind != CaseKind.COMMUNITY:
        raise HTTPException(403, "forbidden")
    return _create_version(
        db,
        current_user,
        payload,
        background,
        kind=CaseKind.COMMUNITY,
        entry_id=entry_id,
    )


@router.patch("/versions/{version_id}", response_model=VersionView)
def update_draft(
    db: SessionDep,
    current_user: CurrentUser,
    version_id: uuid.UUID,
    payload: DraftUpdate,
) -> VersionView:
    """Edit form fields only while the version is still a draft."""
    version = publishing.update_draft(db, current_user, version_id, payload)
    return _view(db, version)


@router.post("/versions/{version_id}/submit", response_model=VersionView)
def submit_version(db: SessionDep, current_user: CurrentUser, version_id: uuid.UUID) -> VersionView:
    """Freeze the draft and place it in the moderation queue."""
    version = publishing.submit_version(db, current_user, version_id)
    return _view(db, version)


@router.delete("/versions/{version_id}", status_code=204)
def delete_draft(db: SessionDep, current_user: CurrentUser, version_id: uuid.UUID) -> Response:
    """Delete only a draft that was never submitted."""
    publishing.delete_draft(db, current_user, version_id)
    return Response(status_code=204)


@router.post("/versions/{version_id}/withdraw", response_model=VersionView)
def withdraw_version(
    db: SessionDep,
    current_user: CurrentUser,
    version_id: uuid.UUID,
    payload: ReasonRequest,
) -> VersionView:
    """Withdraw a pending submission or a published version without fallback."""
    version = publishing.withdraw_version(db, current_user, version_id, payload.reason)
    return _view(db, version)


@router.get("/versions/{version_id}", response_model=VersionView)
def get_version(db: SessionDep, current_user: CurrentUser, version_id: uuid.UUID) -> VersionView:
    """Read one version visible to the author, reviewer or current catalog."""
    _, version = catalog.get_version(db, current_user, version_id)
    return _view(db, version)


@router.get("/versions/{version_id}/archive")
def download_archive(db: SessionDep, current_user: CurrentUser, version_id: uuid.UUID) -> FileResponse:
    """Download an authorized immutable ZIP through an authenticated response."""
    entry, version = catalog.get_version(db, current_user, version_id)
    _, asset = archive_link(db, version.id)
    path = storage.verify(asset)
    filename = f"{entry.slug}-v{version.version_number or 'draft'}.zip"
    return FileResponse(
        path,
        media_type="application/zip",
        headers={
            "Content-Disposition": workspace_attachment_disposition(filename),
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/cases/{entry_id}/events", response_model=list[EventView])
def list_events(db: SessionDep, current_user: CurrentUser, entry_id: uuid.UUID) -> list[EventView]:
    """Read append-only moderation history for an author or reviewer."""
    return catalog.events(db, current_user, entry_id)


@router.post("/entries/{entry_id}/action", response_model=CaseDetail)
def change_entry_status(
    db: SessionDep,
    current_user: CurrentUser,
    entry_id: uuid.UUID,
    payload: EntryActionRequest,
) -> CaseDetail:
    """Unlist/relist as the author, or suspend/restore as a reviewer."""
    publishing.change_entry_status(db, current_user, entry_id, payload.action, payload.reason)
    return catalog.get_case(db, current_user, entry_id=entry_id)


@router.get("/official/cases", response_model=list[CaseSummary])
def official_cases(
    db: SessionDep,
    current_user: CurrentUser,
    _: Annotated[bool, require_permission(OFFICIAL_PERMISSION)],
) -> list[CaseSummary]:
    """List official catalog entries for administrators."""
    return catalog.official_entries(db, current_user)


@router.post("/official/cases", response_model=VersionView, status_code=201)
def publish_official_case(
    db: SessionDep,
    current_user: CurrentUser,
    payload: DraftCreate,
    background: BackgroundTasks,
    _: Annotated[bool, require_permission(OFFICIAL_PERMISSION)],
) -> VersionView:
    """Create an official case and publish its first version after validation."""
    return _create_version(
        db,
        current_user,
        payload,
        background,
        kind=CaseKind.OFFICIAL,
        publish_official=True,
    )


@router.post("/official/cases/{entry_id}/versions", response_model=VersionView, status_code=201)
def publish_official_version(
    db: SessionDep,
    current_user: CurrentUser,
    entry_id: uuid.UUID,
    payload: DraftCreate,
    background: BackgroundTasks,
    _: Annotated[bool, require_permission(OFFICIAL_PERMISSION)],
) -> VersionView:
    """Publish a new official version without entering the community queue."""
    entry = entry_for(db, entry_id)
    if entry.kind != CaseKind.OFFICIAL:
        raise HTTPException(409, "invalid_kind")
    return _create_version(
        db,
        current_user,
        payload,
        background,
        kind=CaseKind.OFFICIAL,
        entry_id=entry_id,
        publish_official=True,
    )


@router.get("/review/queue", response_model=ReviewQueue)
def review_queue(
    db: SessionDep,
    current_user: CurrentUser,
    _: Annotated[bool, require_permission(REVIEW_PERMISSION)],
) -> ReviewQueue:
    """List exact pending versions oldest first."""
    return catalog.review_queue(db, current_user)


@router.get("/review/cases", response_model=list[CaseSummary])
def review_cases(
    db: SessionDep,
    current_user: CurrentUser,
    _: Annotated[bool, require_permission(REVIEW_PERMISSION)],
    status: CaseStatus | None = None,
    kind: CaseKind | None = None,
) -> list[CaseSummary]:
    """List catalog entries for reviewers, including suspended and unlisted."""
    return catalog.review_cases(db, current_user, status=status, kind=kind)


@router.post("/review/{version_id}", response_model=VersionView)
def review_version(
    db: SessionDep,
    current_user: CurrentUser,
    version_id: uuid.UUID,
    payload: ReviewRequest,
    _: Annotated[bool, require_permission(REVIEW_PERMISSION)],
) -> VersionView:
    """Approve or reject the currently pending version."""
    version = publishing.review_version(
        db,
        current_user,
        version_id,
        approve=payload.approve,
        reason=payload.reason,
    )
    return _view(db, version)


@router.post("/versions/{version_id}/delist", response_model=VersionView)
def delist_version(
    db: SessionDep,
    current_user: CurrentUser,
    version_id: uuid.UUID,
    payload: ReasonRequest,
    _: Annotated[bool, require_permission(REVIEW_PERMISSION)],
) -> VersionView:
    """Remove a published version from new downloads and imports."""
    version = publishing.delist_version(db, current_user, version_id, payload.reason or "")
    return _view(db, version)


@router.post("/versions/{version_id}/import-preview", response_model=ImportPreview)
def import_preview(
    db: SessionDep,
    current_user: CurrentUser,
    version_id: uuid.UUID,
    payload: ImportPreviewRequest,
) -> ImportPreview:
    """Inspect the archive against the importing account's model bindings."""
    preview = importer.preview_import(
        db,
        current_user,
        version_id,
        request_id=payload.request_id,
        language=payload.language,
    )
    return ImportPreview(preview=preview)


@router.post("/versions/{version_id}/import", response_model=ImportResult)
def import_version(
    db: SessionDep,
    current_user: CurrentUser,
    version_id: uuid.UUID,
    payload: ImportRequest,
) -> ImportResult:
    """Create a new personal project from the exact published version."""
    stored = importer.import_version(db, current_user, version_id, payload)
    if stored.project_id is None or stored.selected_task_id is None:
        raise HTTPException(409, "project_deleted")
    result = stored.result or {}
    return ImportResult(
        project_id=stored.project_id,
        task_id=stored.selected_task_id,
        versions=int(result.get("versions", 1)),
        families=int(result.get("families", 1)),
        warnings=list(result.get("warnings", [])),
    )


@router.get("/imports/project/{project_id}", response_model=ImportOriginView)
def import_origin(db: SessionDep, current_user: CurrentUser, project_id: uuid.UUID) -> ImportOriginView:
    """Show the catalog source attached to an imported project."""
    get_project_with_auth(db, project_id, current_user)
    stored = db.exec(
        select(CaseLibraryImport).where(CaseLibraryImport.project_id == project_id).order_by(
            CaseLibraryImport.created_time.desc()
        )
    ).first()
    if stored is None:
        raise HTTPException(404, "not_imported")
    entry = entry_for(db, stored.entry_id)
    version = version_for(db, stored.version_id)
    content = content_for(db, version)
    return ImportOriginView(
        entry_id=entry.id,
        version_id=version.id,
        slug=entry.slug,
        kind=entry.kind,
        version_number=version.version_number,
        title=content.title,
        imported_at=stored.created_time,
    )
