"""Read-side queries and version selection for the catalog."""

from __future__ import annotations

import uuid

from fastapi import HTTPException
from sqlalchemy import func
from sqlmodel import Session, select

from app import models
from app.models.case_library import (
    CaseEventAction,
    CaseKind,
    CaseLibraryEntry,
    CaseLibraryImport,
    CaseLibraryTag,
    CaseLibraryVersion,
    CaseLibraryVersionContent,
    CaseLibraryVersionTag,
    CaseStatus,
    VersionStatus,
)
from app.schemas.case_library import (
    CaseDetail,
    CaseList,
    CaseSummary,
    EventView,
    MyCaseView,
    ReviewItem,
    ReviewQueue,
    TagFacet,
)
from app.services.case_library.common import (
    can_manage_entry,
    can_view_entry,
    can_view_version,
    event_view,
    is_official_publisher,
    is_reviewer,
    require_view_version,
    version_for,
    version_summary,
    version_view,
)


def _import_counts(db: Session, entry_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    if not entry_ids:
        return {}
    rows = db.exec(
        select(CaseLibraryImport.entry_id, func.count())
        .where(CaseLibraryImport.entry_id.in_(entry_ids))
        .group_by(CaseLibraryImport.entry_id)
    ).all()
    return {entry_id: int(count) for entry_id, count in rows}


def _status_events(
    db: Session, entries: list[CaseLibraryEntry]
) -> dict[uuid.UUID, models.CaseLibraryEvent]:
    """Load the latest case-level visibility event matching each entry's status."""
    wanted: dict[uuid.UUID, str] = {}
    for entry in entries:
        if entry.status == CaseStatus.SUSPENDED:
            wanted[entry.id] = CaseEventAction.SUSPENDED.value
        elif entry.status == CaseStatus.UNLISTED:
            wanted[entry.id] = CaseEventAction.UNLISTED.value
    if not wanted:
        return {}
    rows = db.exec(
        select(models.CaseLibraryEvent)
        .where(
            models.CaseLibraryEvent.entry_id.in_(list(wanted)),
            models.CaseLibraryEvent.version_id.is_(None),
            models.CaseLibraryEvent.action.in_(list(set(wanted.values()))),
        )
        .order_by(models.CaseLibraryEvent.entry_id, models.CaseLibraryEvent.created_time.desc())
    ).all()
    matched: dict[uuid.UUID, models.CaseLibraryEvent] = {}
    for row in rows:
        if row.entry_id not in matched and row.action == wanted.get(row.entry_id):
            matched[row.entry_id] = row
    return matched


def _summary(
    db: Session,
    entry: CaseLibraryEntry,
    count: int,
    status_event: models.CaseLibraryEvent | None = None,
) -> CaseSummary:
    version = db.get(CaseLibraryVersion, entry.current_version_id) if entry.current_version_id else None
    return CaseSummary(
        id=entry.id,
        slug=entry.slug,
        kind=entry.kind,
        status=entry.status,
        owner_id=entry.owner_id,
        current_version_id=entry.current_version_id,
        version=version_summary(db, entry, version) if version else None,
        import_count=count,
        status_reason=status_event.reason if status_event else None,
        status_actor_name=status_event.actor_name if status_event else None,
        status_changed_at=status_event.created_time if status_event else None,
        created_time=entry.created_time,
        updated_time=entry.updated_time,
    )


def list_cases(
    db: Session,
    *,
    kind: CaseKind | None,
    tag: str | None,
    query: str | None,
    sort: str,
    limit: int,
    offset: int,
) -> CaseList:
    """List only entries whose current version is published and publicly listed."""
    stmt = (
        select(CaseLibraryEntry.id)
        .join(CaseLibraryVersion, CaseLibraryVersion.id == CaseLibraryEntry.current_version_id)
        .join(
            CaseLibraryVersionContent,
            (CaseLibraryVersionContent.version_id == CaseLibraryVersion.id)
            & (CaseLibraryVersionContent.locale == CaseLibraryVersion.default_locale),
        )
        .where(
            CaseLibraryEntry.status == CaseStatus.ACTIVE,
            CaseLibraryEntry.current_version_id.is_not(None),
            CaseLibraryVersion.status == VersionStatus.PUBLISHED,
        )
    )
    if kind is not None:
        stmt = stmt.where(CaseLibraryEntry.kind == kind)
    if tag:
        tag_exists = (
            select(CaseLibraryVersionTag.version_id)
            .join(CaseLibraryTag, CaseLibraryTag.id == CaseLibraryVersionTag.tag_id)
            .where(
                CaseLibraryVersionTag.version_id == CaseLibraryVersion.id,
                CaseLibraryTag.key == tag,
            )
            .exists()
        )
        stmt = stmt.where(tag_exists)
    if query and query.strip():
        pattern = f"%{query.strip()}%"
        stmt = stmt.where(
            CaseLibraryVersionContent.title.ilike(pattern) | CaseLibraryVersionContent.summary.ilike(pattern)
        )
    total = db.exec(select(func.count()).select_from(stmt.subquery())).one()
    count_expr = (
        select(func.count(CaseLibraryImport.id))
        .where(CaseLibraryImport.entry_id == CaseLibraryEntry.id)
        .correlate(CaseLibraryEntry)
        .scalar_subquery()
    )
    if sort == "popular":
        order = (count_expr.desc(), CaseLibraryVersion.published_at.desc())
    else:
        order = (CaseLibraryVersion.published_at.desc(), CaseLibraryEntry.updated_time.desc())
    ids = db.exec(stmt.order_by(*order).offset(offset).limit(limit)).all()
    entries = [db.get(CaseLibraryEntry, entry_id) for entry_id in ids]
    counts = _import_counts(db, list(ids))
    items = [_summary(db, entry, counts.get(entry.id, 0)) for entry in entries if entry is not None]
    return CaseList(items=items, total=int(total or 0), limit=limit, offset=offset)


def list_tags(db: Session) -> list[TagFacet]:
    """Return tags used by at least one listed case, ordered by usage."""
    usage = func.count(func.distinct(CaseLibraryEntry.id))
    stmt = (
        select(CaseLibraryTag.key, CaseLibraryTag.label, usage)
        .join(CaseLibraryVersionTag, CaseLibraryVersionTag.tag_id == CaseLibraryTag.id)
        .join(CaseLibraryEntry, CaseLibraryEntry.current_version_id == CaseLibraryVersionTag.version_id)
        .join(CaseLibraryVersion, CaseLibraryVersion.id == CaseLibraryEntry.current_version_id)
        .where(
            CaseLibraryEntry.status == CaseStatus.ACTIVE,
            CaseLibraryEntry.current_version_id.is_not(None),
            CaseLibraryVersion.status == VersionStatus.PUBLISHED,
        )
        .group_by(CaseLibraryTag.id, CaseLibraryTag.key, CaseLibraryTag.label)
        .order_by(usage.desc(), CaseLibraryTag.label.asc())
    )
    rows = db.exec(stmt).all()
    return [TagFacet(key=key, label=label, count=int(count)) for key, label, count in rows]


def _versions(db: Session, entry: CaseLibraryEntry, all_versions: bool) -> list[CaseLibraryVersion]:
    stmt = select(CaseLibraryVersion).where(CaseLibraryVersion.entry_id == entry.id)
    if not all_versions:
        stmt = stmt.where(CaseLibraryVersion.status == VersionStatus.PUBLISHED)
    rows = db.exec(
        stmt.order_by(
            CaseLibraryVersion.version_number.desc().nulls_last(),
            CaseLibraryVersion.created_time.desc(),
        )
    ).all()
    return list(rows)


def get_case(
    db: Session,
    user: models.User,
    *,
    slug: str | None = None,
    entry_id: uuid.UUID | None = None,
    version_number: int | None = None,
) -> CaseDetail:
    stmt = select(CaseLibraryEntry)
    if entry_id is not None:
        stmt = stmt.where(CaseLibraryEntry.id == entry_id)
    elif slug:
        stmt = stmt.where(CaseLibraryEntry.slug == slug)
    else:
        raise HTTPException(404, "case_not_found")
    entry = db.exec(stmt).first()
    if entry is None or not can_view_entry(user, entry):
        raise HTTPException(404, "case_not_found")
    private = can_manage_entry(user, entry) or is_reviewer(user)
    if version_number is not None:
        version = db.exec(
            select(CaseLibraryVersion).where(
                CaseLibraryVersion.entry_id == entry.id,
                CaseLibraryVersion.version_number == version_number,
            )
        ).first()
        if version is None:
            raise HTTPException(404, "version_not_found")
    else:
        version = db.get(CaseLibraryVersion, entry.current_version_id) if entry.current_version_id else None
    if version is not None:
        require_view_version(user, entry, version)
    counts = _import_counts(db, [entry.id])
    # Drafts have no version number and are managed from "my cases"; the detail
    # page only offers submitted and published versions in its selector.
    history = [
        item
        for item in _versions(db, entry, private)
        if item.version_number is not None and can_view_version(user, entry, item)
    ]
    views = [version_summary(db, entry, item) for item in history]
    return CaseDetail(
        id=entry.id,
        slug=entry.slug,
        kind=entry.kind,
        status=entry.status,
        owner_id=entry.owner_id,
        current_version_id=entry.current_version_id,
        version=version_view(db, entry, version) if version else None,
        versions=views,
        import_count=counts.get(entry.id, 0),
        created_time=entry.created_time,
        updated_time=entry.updated_time,
    )


def get_version(db: Session, user: models.User, version_id: uuid.UUID) -> tuple[CaseLibraryEntry, CaseLibraryVersion]:
    version = version_for(db, version_id)
    entry = db.get(CaseLibraryEntry, version.entry_id)
    if entry is None:
        raise HTTPException(404, "case_not_found")
    require_view_version(user, entry, version)
    return entry, version


def my_entries(db: Session, user: models.User) -> list[CaseSummary]:
    """List the current user's community entries without full version content."""
    entries = db.exec(
        select(CaseLibraryEntry)
        .where(CaseLibraryEntry.owner_id == user.id)
        .order_by(CaseLibraryEntry.updated_time.desc())
    ).all()
    counts = _import_counts(db, [entry.id for entry in entries])
    return [_summary(db, entry, counts.get(entry.id, 0)) for entry in entries]


def my_cases(db: Session, user: models.User) -> list[MyCaseView]:
    entries = db.exec(
        select(CaseLibraryEntry)
        .where(CaseLibraryEntry.owner_id == user.id)
        .order_by(CaseLibraryEntry.updated_time.desc())
    ).all()
    counts = _import_counts(db, [entry.id for entry in entries])
    result = []
    for entry in entries:
        versions = _versions(db, entry, True)
        current = db.get(CaseLibraryVersion, entry.current_version_id) if entry.current_version_id else None
        result.append(
            MyCaseView(
                id=entry.id,
                slug=entry.slug,
                kind=entry.kind,
                status=entry.status,
                owner_id=entry.owner_id,
                current_version_id=entry.current_version_id,
                version=version_view(db, entry, current) if current else None,
                versions=[version_summary(db, entry, item) for item in versions],
                import_count=counts.get(entry.id, 0),
                created_time=entry.created_time,
                updated_time=entry.updated_time,
            )
        )
    return result


def review_queue(db: Session, user: models.User) -> ReviewQueue:
    if not is_reviewer(user):
        raise HTTPException(403, "forbidden")
    rows = db.exec(
        select(CaseLibraryVersion, CaseLibraryEntry)
        .join(CaseLibraryEntry, CaseLibraryEntry.id == CaseLibraryVersion.entry_id)
        .where(CaseLibraryVersion.status == VersionStatus.IN_REVIEW)
        .order_by(CaseLibraryVersion.submitted_at, CaseLibraryVersion.created_time)
    ).all()
    return ReviewQueue(
        items=[
            ReviewItem(
                entry_id=entry.id,
                slug=entry.slug,
                kind=entry.kind,
                version=version_view(db, entry, version),
            )
            for version, entry in rows
        ]
    )


def events(db: Session, user: models.User, entry_id: uuid.UUID) -> list[EventView]:
    entry = db.get(CaseLibraryEntry, entry_id)
    if entry is None:
        raise HTTPException(404, "case_not_found")
    if not (can_manage_entry(user, entry) or is_reviewer(user)):
        raise HTTPException(404, "case_not_found")
    rows = db.exec(
        select(models.CaseLibraryEvent)
        .where(models.CaseLibraryEvent.entry_id == entry_id)
        .order_by(models.CaseLibraryEvent.created_time.desc())
    ).all()
    return [event_view(row) for row in rows]


def review_cases(
    db: Session,
    user: models.User,
    *,
    status: CaseStatus | None = None,
    kind: CaseKind | None = None,
) -> list[CaseSummary]:
    """List every catalog entry for reviewers, including hidden states."""
    if not is_reviewer(user):
        raise HTTPException(403, "forbidden")
    stmt = select(CaseLibraryEntry)
    if status is not None:
        stmt = stmt.where(CaseLibraryEntry.status == status)
    if kind is not None:
        stmt = stmt.where(CaseLibraryEntry.kind == kind)
    entries = db.exec(stmt.order_by(CaseLibraryEntry.updated_time.desc())).all()
    counts = _import_counts(db, [entry.id for entry in entries])
    events = _status_events(db, list(entries))
    return [
        _summary(db, entry, counts.get(entry.id, 0), events.get(entry.id))
        for entry in entries
    ]


def official_entries(db: Session, user: models.User) -> list[CaseSummary]:
    if not is_official_publisher(user):
        raise HTTPException(403, "forbidden")
    entries = db.exec(
        select(CaseLibraryEntry)
        .where(CaseLibraryEntry.kind == CaseKind.OFFICIAL)
        .order_by(CaseLibraryEntry.updated_time.desc())
    ).all()
    counts = _import_counts(db, [entry.id for entry in entries])
    events = _status_events(db, list(entries))
    return [
        _summary(db, entry, counts.get(entry.id, 0), events.get(entry.id))
        for entry in entries
    ]
