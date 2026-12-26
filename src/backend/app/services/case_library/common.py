"""Shared authorization, event and response helpers for case library services."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlmodel import Session, select

from app import models
from app.models.case_library import AssetRole, CaseEventAction, CaseKind, VersionStatus
from app.schemas.case_library import EventView, TagView, VersionAssetView, VersionSummary, VersionView

REVIEW_PERMISSION = "case_library:review"
OFFICIAL_PERMISSION = "case_library:publish_official"


def utcnow() -> datetime:
    """Return an aware timestamp used in all new catalog rows."""
    return datetime.now(UTC)


def has_permission(user: models.User, name: str) -> bool:
    """Check the same RBAC grant used by API dependencies."""
    if user.is_superuser:
        return True
    return any(permission.name == name for role in user.roles for permission in role.permissions)


def is_reviewer(user: models.User) -> bool:
    return has_permission(user, REVIEW_PERMISSION)


def is_official_publisher(user: models.User) -> bool:
    return has_permission(user, OFFICIAL_PERMISSION)


def actor_name(user: models.User) -> str:
    return (user.full_name or user.email or str(user.id))[:255]


def entry_for(db: Session, entry_id: uuid.UUID, *, lock: bool = False) -> models.CaseLibraryEntry:
    stmt = select(models.CaseLibraryEntry).where(models.CaseLibraryEntry.id == entry_id)
    if lock:
        stmt = stmt.with_for_update().execution_options(populate_existing=True)
    entry = db.exec(stmt).first()
    if entry is None:
        raise HTTPException(404, "case_not_found")
    return entry


def version_for(db: Session, version_id: uuid.UUID, *, lock: bool = False) -> models.CaseLibraryVersion:
    stmt = select(models.CaseLibraryVersion).where(models.CaseLibraryVersion.id == version_id)
    if lock:
        stmt = stmt.with_for_update().execution_options(populate_existing=True)
    version = db.exec(stmt).first()
    if version is None:
        raise HTTPException(404, "version_not_found")
    return version


def can_manage_entry(user: models.User, entry: models.CaseLibraryEntry) -> bool:
    if entry.kind == CaseKind.OFFICIAL:
        return is_official_publisher(user)
    return user.is_superuser or entry.owner_id == user.id


def can_view_entry(user: models.User, entry: models.CaseLibraryEntry) -> bool:
    if entry.status == models.CaseStatus.ACTIVE and entry.current_version_id is not None:
        return True
    return can_manage_entry(user, entry) or is_reviewer(user)


def can_view_version(user: models.User, entry: models.CaseLibraryEntry, version: models.CaseLibraryVersion) -> bool:
    if version.status == models.VersionStatus.PUBLISHED and can_view_entry(user, entry):
        return True
    if can_manage_entry(user, entry):
        return True
    return version.status == models.VersionStatus.IN_REVIEW and is_reviewer(user)


def require_view_version(user: models.User, entry: models.CaseLibraryEntry, version: models.CaseLibraryVersion) -> None:
    if not can_view_version(user, entry, version):
        raise HTTPException(404, "version_not_found")


def require_manage_entry(user: models.User, entry: models.CaseLibraryEntry) -> None:
    if not can_manage_entry(user, entry):
        raise HTTPException(403, "forbidden")


def add_event(
    db: Session,
    entry: models.CaseLibraryEntry,
    version: models.CaseLibraryVersion | None,
    actor: models.User | None,
    action: CaseEventAction,
    *,
    from_status: str | None = None,
    to_status: str | None = None,
    reason: str | None = None,
    details: dict | None = None,
) -> models.CaseLibraryEvent:
    """Append one moderation record without mutating earlier decisions."""
    event = models.CaseLibraryEvent(
        entry_id=entry.id,
        version_id=version.id if version else None,
        actor_id=actor.id if actor else None,
        actor_name=actor_name(actor) if actor else "system",
        action=action.value,
        from_status=from_status,
        to_status=to_status,
        reason=reason.strip() if reason and reason.strip() else None,
        details=details,
    )
    db.add(event)
    return event


def content_for(db: Session, version: models.CaseLibraryVersion) -> models.CaseLibraryVersionContent:
    row = db.exec(
        select(models.CaseLibraryVersionContent).where(
            models.CaseLibraryVersionContent.version_id == version.id,
            models.CaseLibraryVersionContent.locale == version.default_locale,
        )
    ).first()
    if row is None:
        row = db.exec(
            select(models.CaseLibraryVersionContent).where(models.CaseLibraryVersionContent.version_id == version.id)
        ).first()
    if row is None:
        raise HTTPException(409, "invalid_structure")
    return row


def _latest_rejection(db: Session, version_id: uuid.UUID) -> str | None:
    row = db.exec(
        select(models.CaseLibraryEvent)
        .where(
            models.CaseLibraryEvent.version_id == version_id,
            models.CaseLibraryEvent.action == CaseEventAction.REJECTED.value,
        )
        .order_by(models.CaseLibraryEvent.created_time.desc())
    ).first()
    return row.reason if row else None


def _asset_views(db: Session, version_id: uuid.UUID) -> list[VersionAssetView]:
    rows = db.exec(
        select(models.CaseLibraryVersionAsset, models.CaseLibraryAsset)
        .join(models.CaseLibraryAsset, models.CaseLibraryAsset.id == models.CaseLibraryVersionAsset.asset_id)
        .where(models.CaseLibraryVersionAsset.version_id == version_id)
        .order_by(models.CaseLibraryVersionAsset.role, models.CaseLibraryVersionAsset.position)
    ).all()
    return [
        VersionAssetView(
            id=link.id,
            role=link.role,
            position=link.position,
            media_type=asset.media_type,
            byte_size=asset.byte_size,
            alt_text=link.alt_text,
            sha256=asset.sha256,
        )
        for link, asset in rows
    ]


def _tag_views(db: Session, version_id: uuid.UUID) -> list[TagView]:
    rows = db.exec(
        select(models.CaseLibraryTag)
        .join(models.CaseLibraryVersionTag, models.CaseLibraryVersionTag.tag_id == models.CaseLibraryTag.id)
        .where(models.CaseLibraryVersionTag.version_id == version_id)
        .order_by(models.CaseLibraryTag.label)
    ).all()
    return [TagView(id=row.id, key=row.key, label=row.label) for row in rows]


def _build_state(report: dict) -> tuple[str, str | None]:
    state = report.get("state")
    build_state = "pending" if state == "building" else "failed" if state == "failed" else "ready"
    detail = report.get("detail")
    build_detail = detail if build_state == "failed" and isinstance(detail, str) else None
    return build_state, build_detail


def version_summary(
    db: Session,
    entry: models.CaseLibraryEntry,
    version: models.CaseLibraryVersion,
) -> VersionSummary:
    """Serialize the metadata shown on cards and version selectors without README payloads."""
    content = content_for(db, version)
    build_state, build_detail = _build_state(version.validation_report or {})
    return VersionSummary(
        id=version.id,
        entry_id=entry.id,
        number=version.version_number,
        status=version.status,
        title=content.title,
        summary=content.summary,
        author_name=version.author_name,
        tags=_tag_views(db, version.id),
        submitted_at=version.submitted_at,
        published_at=version.published_at,
        created_time=version.created_time,
        updated_time=version.updated_time,
        is_current=entry.current_version_id == version.id,
        rejection_reason=_latest_rejection(db, version.id) if version.status == VersionStatus.REJECTED else None,
        build_state=build_state,
        build_detail=build_detail,
    )


def version_view(
    db: Session,
    entry: models.CaseLibraryEntry,
    version: models.CaseLibraryVersion,
) -> VersionView:
    """Serialize the current stored snapshot without resolving a newer one."""
    content = content_for(db, version)
    tag_rows = _tag_views(db, version.id)
    build_state, build_detail = _build_state(version.validation_report or {})
    return VersionView(
        id=version.id,
        entry_id=entry.id,
        number=version.version_number,
        status=version.status,
        locale=content.locale,
        title=content.title,
        summary=content.summary,
        readme_markdown=content.readme_markdown,
        changelog=content.changelog,
        author_name=version.author_name,
        license_key=version.license_key,
        license_text=version.license_text,
        tags=tag_rows,
        assets=_asset_views(db, version.id),
        submitted_at=version.submitted_at,
        published_at=version.published_at,
        created_time=version.created_time,
        updated_time=version.updated_time,
        is_current=entry.current_version_id == version.id,
        rejection_reason=_latest_rejection(db, version.id) if version.status == VersionStatus.REJECTED else None,
        build_state=build_state,
        build_detail=build_detail,
        validation_report=version.validation_report,
    )


def event_view(event: models.CaseLibraryEvent) -> EventView:
    return EventView(
        id=event.id,
        version_id=event.version_id,
        actor_name=event.actor_name,
        action=event.action,
        from_status=event.from_status,
        to_status=event.to_status,
        reason=event.reason,
        created_time=event.created_time,
    )


def archive_link(db: Session, version_id: uuid.UUID) -> tuple[models.CaseLibraryVersionAsset, models.CaseLibraryAsset]:
    link = db.exec(
        select(models.CaseLibraryVersionAsset).where(
            models.CaseLibraryVersionAsset.version_id == version_id,
            models.CaseLibraryVersionAsset.role == AssetRole.ARCHIVE,
        )
    ).first()
    if link is None:
        raise HTTPException(409, "archive_missing")
    asset = db.get(models.CaseLibraryAsset, link.asset_id)
    if asset is None:
        raise HTTPException(409, "asset_missing")
    return link, asset
