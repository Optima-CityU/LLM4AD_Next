"""Publishing, review and catalog lifecycle operations."""

from __future__ import annotations

import re
import secrets
import unicodedata
import uuid
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import delete, func
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from app import models
from app.models.case_library import (
    AssetRole,
    CaseEventAction,
    CaseKind,
    CaseLibraryEntry,
    CaseLibraryTag,
    CaseLibraryVersion,
    CaseLibraryVersionAsset,
    CaseLibraryVersionContent,
    CaseLibraryVersionTag,
    CaseStatus,
    VersionStatus,
)
from app.schemas.case_library import DraftCreate, DraftPayload, DraftUpdate
from app.services.case_library import storage
from app.services.case_library.common import (
    actor_name,
    add_event,
    archive_link,
    content_for,
    entry_for,
    is_official_publisher,
    is_reviewer,
    require_manage_entry,
    utcnow,
    version_for,
)
from app.services.case_library.validation import failed_report, validate_archive

_TAG_SEPARATOR = re.compile(r"[\s_]+")


def _status_value(value) -> str:
    return value.value if hasattr(value, "value") else str(value)


def _slug(title: str) -> str:
    normalized = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode().lower()
    base = re.sub(r"[^a-z0-9]+", "-", normalized).strip("-")[:48]
    return f"{base or 'case'}-{secrets.token_hex(4)}"


def _new_entry(db: Session, kind: CaseKind, owner: models.User | None, title: str) -> CaseLibraryEntry:
    for _ in range(5):
        entry = CaseLibraryEntry(slug=_slug(title), kind=kind, owner_id=owner.id if owner else None)
        db.add(entry)
        try:
            db.flush()
            return entry
        except IntegrityError:
            db.rollback()
    raise HTTPException(409, "slug_collision")


def _tag_key(value: str) -> str:
    return _TAG_SEPARATOR.sub("-", unicodedata.normalize("NFKC", value).strip().lower()).strip("-")[:64]


def set_tags(db: Session, version: CaseLibraryVersion, values: list[str]) -> None:
    """Replace a draft's normalized tag set without duplicating strings."""
    seen: set[str] = set()
    db.exec(delete(CaseLibraryVersionTag).where(CaseLibraryVersionTag.version_id == version.id))
    for raw in values:
        label = raw.strip()[:64]
        key = _tag_key(label)
        if not key or key in seen:
            continue
        seen.add(key)
        tag = db.exec(select(CaseLibraryTag).where(CaseLibraryTag.key == key)).first()
        if tag is None:
            tag = CaseLibraryTag(key=key, label=label)
            db.add(tag)
            db.flush()
        db.add(CaseLibraryVersionTag(version_id=version.id, tag_id=tag.id))


def _set_content(db: Session, version: CaseLibraryVersion, payload: DraftPayload) -> None:
    content = db.exec(
        select(CaseLibraryVersionContent).where(CaseLibraryVersionContent.version_id == version.id)
    ).first()
    if content is None:
        content = CaseLibraryVersionContent(version_id=version.id, locale=payload.locale, title=payload.title)
        db.add(content)
    content.locale = payload.locale
    content.title = payload.title
    content.summary = payload.summary
    content.readme_markdown = payload.readme_markdown
    content.changelog = payload.changelog
    version.default_locale = payload.locale


def _apply_metadata(db: Session, version: CaseLibraryVersion, user: models.User, payload: DraftPayload) -> None:
    version.author_name = payload.author_name or version.author_name or actor_name(user)
    version.license_key = payload.license_key
    version.license_text = payload.license_text
    if payload.rights_confirmed:
        version.rights_confirmed_by_id = user.id
        version.rights_confirmed_at = utcnow()
    else:
        version.rights_confirmed_by_id = None
        version.rights_confirmed_at = None
    _set_content(db, version, payload)
    set_tags(db, version, payload.tags)


def attach_archive(db: Session, version: CaseLibraryVersion, source: Path) -> models.CaseLibraryAsset:
    """Store validated bytes and make them the draft's only archive attachment."""
    asset = storage.ingest(db, source, "application/zip")
    old = db.exec(
        select(CaseLibraryVersionAsset).where(
            CaseLibraryVersionAsset.version_id == version.id,
            CaseLibraryVersionAsset.role == AssetRole.ARCHIVE,
        )
    ).first()
    if old is not None:
        db.delete(old)
        db.flush()
    db.add(CaseLibraryVersionAsset(version_id=version.id, asset_id=asset.id, role=AssetRole.ARCHIVE))
    db.flush()
    return asset


def _source_snapshot(payload: DraftCreate) -> dict:
    source = payload.source
    if source.kind == "upload":
        return {"kind": "upload"}
    return {
        "kind": "project",
        "selection": source.model_dump(mode="json", exclude={"kind"}),
    }


def create_draft(
    db: Session,
    user: models.User,
    payload: DraftCreate,
    *,
    kind: CaseKind = CaseKind.COMMUNITY,
    entry_id: uuid.UUID | None = None,
    archive_path: Path | None = None,
    publish_official: bool = False,
) -> tuple[CaseLibraryEntry, CaseLibraryVersion]:
    """Create a draft for an upload or a project build.

    Upload paths have already been inspected by the caller and are ingested
    now. Project sources keep a build marker until the background packer
    validates and attaches the generated archive.
    """
    if kind == CaseKind.OFFICIAL and not is_official_publisher(user):
        raise HTTPException(403, "forbidden")
    if archive_path is not None:
        report = validate_archive(db, user, archive_path)
    else:
        report = {"state": "building", "validator": 1}

    if entry_id is not None:
        entry = entry_for(db, entry_id, lock=True)
        require_manage_entry(user, entry)
        if entry.kind != kind:
            raise HTTPException(409, "invalid_kind")
    else:
        entry = _new_entry(db, kind, user if kind == CaseKind.COMMUNITY else None, payload.title)

    version = CaseLibraryVersion(
        entry_id=entry.id,
        status=VersionStatus.DRAFT,
        validation_report=report,
        source=_source_snapshot(payload),
        created_by_id=user.id,
        author_name=payload.author_name or actor_name(user),
    )
    db.add(version)
    db.flush()
    _apply_metadata(db, version, user, payload)
    if archive_path is not None:
        attach_archive(db, version, archive_path)
    db.add(version)
    try:
        if publish_official:
            _publish_official_version(db, user, entry, version)
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(entry)
    db.refresh(version)
    return entry, version


def update_draft(db: Session, user: models.User, version_id: uuid.UUID, payload: DraftUpdate) -> CaseLibraryVersion:
    version = version_for(db, version_id)
    entry = entry_for(db, version.entry_id, lock=True)
    require_manage_entry(user, entry)
    version = version_for(db, version_id, lock=True)
    if version.status != VersionStatus.DRAFT:
        raise HTTPException(409, "version_frozen")
    values = payload.model_dump(exclude_unset=True)
    # Explicit nulls are treated as "no change" for required fields; the draft
    # schema keeps them nullable so partial updates can omit them entirely.
    for required in ("title", "summary", "readme_markdown", "locale", "license_key", "author_name"):
        if values.get(required) is None:
            values.pop(required, None)
    rights = values.pop("rights_confirmed", None)
    tags = values.pop("tags", None)
    existing = content_for(db, version)
    content_payload = DraftPayload(
        title=values.get("title", existing.title),
        summary=values.get("summary", existing.summary),
        readme_markdown=values.get("readme_markdown", existing.readme_markdown),
        changelog=values.get("changelog", existing.changelog),
        locale=values.get("locale", existing.locale),
        license_key=values.get("license_key", version.license_key),
        license_text=values.get("license_text", version.license_text),
        author_name=values.get("author_name", version.author_name),
        tags=[],
        rights_confirmed=version.rights_confirmed_at is not None if rights is None else rights,
    )
    if "author_name" in values:
        version.author_name = content_payload.author_name or actor_name(user)
    if "license_key" in values:
        version.license_key = content_payload.license_key
    if "license_text" in values:
        version.license_text = content_payload.license_text
    if rights is not None:
        version.rights_confirmed_by_id = user.id if rights else None
        version.rights_confirmed_at = utcnow() if rights else None
    _set_content(db, version, content_payload)
    if tags is not None:
        set_tags(db, version, tags)
    version.updated_time = utcnow()
    db.add(version)
    db.commit()
    db.refresh(version)
    return version


def _require_submittable(db: Session, version: CaseLibraryVersion) -> None:
    report = version.validation_report or {}
    if report.get("state") == "building":
        raise HTTPException(409, "archive_building")
    if report.get("state") != "ready":
        raise HTTPException(409, "archive_invalid")
    content = content_for(db, version)
    if not content.title.strip():
        raise HTTPException(400, "title_required")
    if not content.readme_markdown.strip():
        raise HTTPException(400, "readme_required")
    if not version.license_key.strip():
        raise HTTPException(400, "license_required")
    if version.rights_confirmed_at is None:
        raise HTTPException(400, "rights_required")
    _, asset = archive_link(db, version.id)
    storage.verify(asset)


def _next_number(db: Session, entry_id: uuid.UUID) -> int:
    current = db.exec(
        select(func.max(CaseLibraryVersion.version_number)).where(CaseLibraryVersion.entry_id == entry_id)
    ).one()
    return int(current or 0) + 1


def submit_version(db: Session, user: models.User, version_id: uuid.UUID) -> CaseLibraryVersion:
    version = version_for(db, version_id)
    entry = entry_for(db, version.entry_id, lock=True)
    require_manage_entry(user, entry)
    if entry.kind == CaseKind.OFFICIAL:
        raise HTTPException(409, "official_direct_publish_required")
    if entry.status == CaseStatus.SUSPENDED:
        raise HTTPException(409, "suspended")
    version = version_for(db, version_id, lock=True)
    if version.status != VersionStatus.DRAFT:
        raise HTTPException(409, "invalid_state")
    pending = db.exec(
        select(CaseLibraryVersion.id).where(
            CaseLibraryVersion.entry_id == entry.id,
            CaseLibraryVersion.status == VersionStatus.IN_REVIEW,
        )
    ).first()
    if pending is not None:
        raise HTTPException(409, "review_in_progress")
    _require_submittable(db, version)
    version.version_number = _next_number(db, entry.id)
    version.status = VersionStatus.IN_REVIEW
    version.submitted_at = utcnow()
    version.updated_time = utcnow()
    add_event(
        db,
        entry,
        version,
        user,
        CaseEventAction.SUBMITTED,
        from_status=VersionStatus.DRAFT.value,
        to_status=VersionStatus.IN_REVIEW.value,
    )
    db.add(version)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(409, "review_in_progress") from exc
    db.refresh(version)
    return version


def _publish_official_version(
    db: Session,
    user: models.User,
    entry: CaseLibraryEntry,
    version: CaseLibraryVersion,
) -> CaseLibraryVersion:
    """Mark a flushed official draft as published without committing."""
    if entry.status == CaseStatus.SUSPENDED:
        raise HTTPException(409, "suspended")
    _require_submittable(db, version)
    now = utcnow()
    version.version_number = _next_number(db, entry.id)
    version.status = VersionStatus.PUBLISHED
    version.submitted_at = now
    version.published_at = now
    version.updated_time = now
    entry.current_version_id = version.id
    entry.updated_time = now
    add_event(
        db,
        entry,
        version,
        user,
        CaseEventAction.SUBMITTED,
        from_status=VersionStatus.DRAFT.value,
        to_status=VersionStatus.IN_REVIEW.value,
    )
    add_event(
        db,
        entry,
        version,
        user,
        CaseEventAction.PUBLISHED,
        from_status=VersionStatus.IN_REVIEW.value,
        to_status=VersionStatus.PUBLISHED.value,
        reason="official publication",
    )
    db.add(entry)
    db.add(version)
    return version


def publish_official_now(db: Session, user: models.User, version_id: uuid.UUID) -> CaseLibraryVersion:
    """Publish an official version directly while preserving its audit trail."""
    if not is_official_publisher(user):
        raise HTTPException(403, "forbidden")
    version = version_for(db, version_id)
    entry = entry_for(db, version.entry_id, lock=True)
    if entry.kind != CaseKind.OFFICIAL:
        raise HTTPException(409, "invalid_kind")
    version = version_for(db, version_id, lock=True)
    if version.status != VersionStatus.DRAFT:
        raise HTTPException(409, "invalid_state")
    _publish_official_version(db, user, entry, version)
    db.commit()
    db.refresh(version)
    return version


def review_version(
    db: Session,
    user: models.User,
    version_id: uuid.UUID,
    *,
    approve: bool,
    reason: str | None,
) -> CaseLibraryVersion:
    """Approve or reject an exact pending version under an entry row lock."""
    if not is_reviewer(user):
        raise HTTPException(403, "forbidden")
    version = version_for(db, version_id)
    entry = entry_for(db, version.entry_id, lock=True)
    version = version_for(db, version_id, lock=True)
    if version.status != VersionStatus.IN_REVIEW:
        raise HTTPException(409, "invalid_state")
    if approve:
        if entry.status == CaseStatus.SUSPENDED:
            raise HTTPException(409, "suspended")
        if entry.kind == CaseKind.COMMUNITY and version.created_by_id == user.id and not user.is_superuser:
            raise HTTPException(403, "self_review")
        _, asset = archive_link(db, version.id)
        storage.verify(asset)
        now = utcnow()
        version.status = VersionStatus.PUBLISHED
        version.published_at = now
        version.updated_time = now
        entry.current_version_id = version.id
        entry.updated_time = now
        action = CaseEventAction.PUBLISHED
        to_status = VersionStatus.PUBLISHED
    else:
        if not reason or not reason.strip():
            raise HTTPException(400, "reason_required")
        version.status = VersionStatus.REJECTED
        version.updated_time = utcnow()
        action = CaseEventAction.REJECTED
        to_status = VersionStatus.REJECTED
    add_event(
        db,
        entry,
        version,
        user,
        action,
        from_status=VersionStatus.IN_REVIEW.value,
        to_status=to_status.value,
        reason=reason,
    )
    db.add(entry)
    db.add(version)
    db.commit()
    db.refresh(version)
    return version


def withdraw_version(db: Session, user: models.User, version_id: uuid.UUID, reason: str | None) -> CaseLibraryVersion:
    """Remove a pending or published version without choosing an older release."""
    version = version_for(db, version_id)
    entry = entry_for(db, version.entry_id, lock=True)
    require_manage_entry(user, entry)
    version = version_for(db, version_id, lock=True)
    allowed = {VersionStatus.IN_REVIEW, VersionStatus.PUBLISHED}
    if version.status not in allowed:
        raise HTTPException(409, "invalid_state")
    previous = version.status
    now = utcnow()
    version.status = VersionStatus.WITHDRAWN
    version.updated_time = now
    if entry.current_version_id == version.id:
        entry.current_version_id = None
        entry.updated_time = now
    add_event(
        db,
        entry,
        version,
        user,
        CaseEventAction.WITHDRAWN,
        from_status=_status_value(previous),
        to_status=VersionStatus.WITHDRAWN.value,
        reason=reason,
    )
    db.add(entry)
    db.add(version)
    db.commit()
    db.refresh(version)
    return version


def delist_version(db: Session, user: models.User, version_id: uuid.UUID, reason: str) -> CaseLibraryVersion:
    if not is_reviewer(user):
        raise HTTPException(403, "forbidden")
    if not reason.strip():
        raise HTTPException(400, "reason_required")
    version = version_for(db, version_id)
    entry = entry_for(db, version.entry_id, lock=True)
    version = version_for(db, version_id, lock=True)
    if version.status != VersionStatus.PUBLISHED:
        raise HTTPException(409, "invalid_state")
    now = utcnow()
    version.status = VersionStatus.DELISTED
    version.updated_time = now
    if entry.current_version_id == version.id:
        entry.current_version_id = None
        entry.updated_time = now
    add_event(
        db,
        entry,
        version,
        user,
        CaseEventAction.DELISTED,
        from_status=VersionStatus.PUBLISHED.value,
        to_status=VersionStatus.DELISTED.value,
        reason=reason,
    )
    db.add(entry)
    db.add(version)
    db.commit()
    db.refresh(version)
    return version


def delete_draft(db: Session, user: models.User, version_id: uuid.UUID) -> None:
    version = version_for(db, version_id)
    entry = entry_for(db, version.entry_id, lock=True)
    require_manage_entry(user, entry)
    version = version_for(db, version_id, lock=True)
    if version.status != VersionStatus.DRAFT:
        raise HTTPException(409, "version_frozen")
    asset_ids = list(
        db.exec(select(CaseLibraryVersionAsset.asset_id).where(CaseLibraryVersionAsset.version_id == version.id)).all()
    )
    db.exec(delete(CaseLibraryVersionTag).where(CaseLibraryVersionTag.version_id == version.id))
    db.exec(delete(CaseLibraryVersionAsset).where(CaseLibraryVersionAsset.version_id == version.id))
    db.exec(delete(CaseLibraryVersionContent).where(CaseLibraryVersionContent.version_id == version.id))
    db.delete(version)
    db.flush()
    remaining = db.exec(
        select(func.count()).select_from(CaseLibraryVersion).where(CaseLibraryVersion.entry_id == entry.id)
    ).one()
    if not remaining and entry.current_version_id is None:
        # Event rows reference entries with ON DELETE RESTRICT. Keep an entry
        # that has moderation history so deleting a draft never turns into a 500.
        history = db.exec(
            select(models.CaseLibraryEvent.id).where(models.CaseLibraryEvent.entry_id == entry.id).limit(1)
        ).first()
        if history is None:
            db.delete(entry)
    db.commit()
    storage.cleanup_unreferenced_assets(db, asset_ids)


def _restore_target(db: Session, entry: CaseLibraryEntry) -> CaseStatus:
    """Return the entry to the visibility it had before an administrator suspended it."""
    current = db.get(CaseLibraryVersion, entry.current_version_id) if entry.current_version_id else None
    if current is None or current.status != VersionStatus.PUBLISHED:
        return CaseStatus.UNLISTED
    previous = db.exec(
        select(models.CaseLibraryEvent.from_status)
        .where(
            models.CaseLibraryEvent.entry_id == entry.id,
            models.CaseLibraryEvent.action == CaseEventAction.SUSPENDED.value,
        )
        .order_by(models.CaseLibraryEvent.created_time.desc())
    ).first()
    if previous == CaseStatus.UNLISTED.value:
        return CaseStatus.UNLISTED
    return CaseStatus.ACTIVE


def change_entry_status(
    db: Session,
    user: models.User,
    entry_id: uuid.UUID,
    action: str,
    reason: str | None,
) -> CaseLibraryEntry:
    """Apply an entry-level visibility action with owner/admin separation."""
    entry = entry_for(db, entry_id, lock=True)
    if action == "suspend":
        if not is_reviewer(user):
            raise HTTPException(403, "forbidden")
        if not reason or not reason.strip():
            raise HTTPException(400, "reason_required")
        if entry.status == CaseStatus.SUSPENDED:
            raise HTTPException(409, "invalid_state")
        target = CaseStatus.SUSPENDED
        event = CaseEventAction.SUSPENDED
    elif action == "restore":
        if not is_reviewer(user):
            raise HTTPException(403, "forbidden")
        if entry.status != CaseStatus.SUSPENDED:
            raise HTTPException(409, "invalid_state")
        target = _restore_target(db, entry)
        event = CaseEventAction.RESTORED
    else:
        require_manage_entry(user, entry)
        if entry.status == CaseStatus.SUSPENDED:
            raise HTTPException(409, "suspended")
        if action == "unlist":
            if entry.status != CaseStatus.ACTIVE:
                raise HTTPException(409, "invalid_state")
            target = CaseStatus.UNLISTED
            event = CaseEventAction.UNLISTED
        elif action == "relist":
            if entry.status != CaseStatus.UNLISTED:
                raise HTTPException(409, "invalid_state")
            if entry.current_version_id is None:
                raise HTTPException(409, "no_current_version")
            target = CaseStatus.ACTIVE
            event = CaseEventAction.RELISTED
        else:
            raise HTTPException(400, "invalid_action")
    previous = entry.status
    entry.status = target
    entry.updated_time = utcnow()
    add_event(
        db,
        entry,
        None,
        user,
        event,
        from_status=_status_value(previous),
        to_status=_status_value(target),
        reason=reason,
    )
    db.add(entry)
    db.commit()
    db.refresh(entry)
    return entry


def mark_build_failed(db: Session, version_id: uuid.UUID, detail: str) -> None:
    """Record a bounded build failure without losing the author's draft."""
    version = db.get(CaseLibraryVersion, version_id)
    if version is None or version.status != VersionStatus.DRAFT:
        return
    version.validation_report = failed_report(detail)
    version.updated_time = utcnow()
    db.add(version)
    db.commit()


def mark_publish_failed(db: Session, version_id: uuid.UUID, detail: str) -> None:
    """Keep a ready archive and record why a direct official publish was blocked."""
    version = db.get(CaseLibraryVersion, version_id)
    if version is None or version.status != VersionStatus.DRAFT:
        return
    report = dict(version.validation_report or {})
    if report.get("state") != "ready":
        return
    report["publish_error"] = detail[:128]
    version.validation_report = report
    version.updated_time = utcnow()
    db.add(version)
    db.commit()
