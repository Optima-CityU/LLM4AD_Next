"""Curated case library models.

An entry owns the stable catalog identity. Everything shown publicly and
everything approved by a reviewer belongs to an immutable version.
"""

import uuid
from datetime import UTC, datetime
from enum import StrEnum

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, String, Text, UniqueConstraint, Uuid, text
from sqlmodel import JSON, Column, Field, SQLModel

from app.models.base import TimeMixin


class CaseKind(StrEnum):
    """Who maintains an entry."""

    OFFICIAL = "official"
    COMMUNITY = "community"


class CaseStatus(StrEnum):
    """Visibility controlled by its owner or by an administrator."""

    ACTIVE = "active"
    UNLISTED = "unlisted"
    SUSPENDED = "suspended"


class VersionStatus(StrEnum):
    """Lifecycle of an immutable catalog release."""

    DRAFT = "draft"
    IN_REVIEW = "in_review"
    PUBLISHED = "published"
    REJECTED = "rejected"
    WITHDRAWN = "withdrawn"
    DELISTED = "delisted"


class AssetRole(StrEnum):
    """Purpose of a file attached to a version."""

    ARCHIVE = "archive"
    COVER = "cover"
    README_IMAGE = "readme_image"
    SCREENSHOT = "screenshot"


class CaseEventAction(StrEnum):
    """Append-only moderation and publication actions."""

    SUBMITTED = "submitted"
    PUBLISHED = "published"
    REJECTED = "rejected"
    WITHDRAWN = "withdrawn"
    DELISTED = "delisted"
    UNLISTED = "unlisted"
    RELISTED = "relisted"
    SUSPENDED = "suspended"
    RESTORED = "suspended_restored"


def _utcnow() -> datetime:
    return datetime.now(UTC)


class CaseLibraryEntry(SQLModel, TimeMixin, table=True):
    """Stable case identity and ownership, without public version content."""

    __tablename__ = "case_library_entry"
    __table_args__ = (
        UniqueConstraint("slug", name="uq_case_library_entry_slug"),
        Index("ix_case_library_entry_kind_status", "kind", "status"),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    slug: str = Field(max_length=80)
    kind: CaseKind = Field(default=CaseKind.COMMUNITY, sa_type=String(16))
    owner_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="user.id",
        ondelete="SET NULL",
        index=True,
    )
    status: CaseStatus = Field(default=CaseStatus.ACTIVE, sa_type=String(16), index=True)
    # The circular FK is deferred so both tables can be created together.
    current_version_id: uuid.UUID | None = Field(
        default=None,
        sa_column=Column(
            Uuid(as_uuid=True),
            ForeignKey(
                "case_library_version.id",
                name="fk_case_library_entry_current_version",
                ondelete="SET NULL",
                use_alter=True,
            ),
            nullable=True,
        ),
    )


class CaseLibraryVersion(SQLModel, TimeMixin, table=True):
    """One reviewable release. Content and license become immutable at submission."""

    __tablename__ = "case_library_version"
    __table_args__ = (
        UniqueConstraint("entry_id", "version_number", name="uq_case_library_version_number"),
        CheckConstraint("version_number IS NULL OR version_number >= 1", name="ck_case_library_version_number"),
        Index(
            "uq_case_library_version_in_review",
            "entry_id",
            unique=True,
            postgresql_where=text("status = 'in_review'"),
            sqlite_where=text("status = 'in_review'"),
        ),
        Index("ix_case_library_version_queue", "status", "submitted_at"),
        Index("ix_case_library_version_published", "status", "published_at"),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    entry_id: uuid.UUID = Field(
        foreign_key="case_library_entry.id",
        ondelete="RESTRICT",
        index=True,
    )
    version_number: int | None = Field(default=None, ge=1)
    status: VersionStatus = Field(default=VersionStatus.DRAFT, sa_type=String(16), index=True)
    default_locale: str = Field(default="zh-CN", max_length=16)
    author_name: str = Field(default="", max_length=255)
    license_key: str = Field(default="", max_length=64)
    license_text: str | None = Field(default=None, sa_type=Text)
    rights_confirmed_by_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="user.id",
        ondelete="SET NULL",
    )
    rights_confirmed_at: datetime | None = Field(
        default=None,
        sa_type=DateTime(timezone=True),
    )
    validation_report: dict | None = Field(default=None, sa_column=Column(JSON, nullable=True))
    source: dict | None = Field(default=None, sa_column=Column(JSON, nullable=True))
    created_by_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="user.id",
        ondelete="SET NULL",
    )
    submitted_at: datetime | None = Field(default=None, sa_type=DateTime(timezone=True))
    published_at: datetime | None = Field(default=None, sa_type=DateTime(timezone=True))


class CaseLibraryVersionContent(SQLModel, TimeMixin, table=True):
    """Localized public description belonging to an immutable version."""

    __tablename__ = "case_library_version_content"

    version_id: uuid.UUID = Field(
        foreign_key="case_library_version.id",
        ondelete="CASCADE",
        primary_key=True,
    )
    locale: str = Field(max_length=16, primary_key=True)
    title: str = Field(max_length=160)
    summary: str = Field(default="", max_length=1000)
    readme_markdown: str = Field(default="", sa_type=Text)
    changelog: str | None = Field(default=None, sa_type=Text)


class CaseLibraryTag(SQLModel, TimeMixin, table=True):
    """Normalized tag used for catalog filtering."""

    __tablename__ = "case_library_tag"
    __table_args__ = (UniqueConstraint("key", name="uq_case_library_tag_key"),)

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    key: str = Field(max_length=64)
    label: str = Field(max_length=64)


class CaseLibraryVersionTag(SQLModel, table=True):
    """Version-to-tag link; the set is frozen when a version is submitted."""

    __tablename__ = "case_library_version_tag"
    __table_args__ = (Index("ix_case_library_version_tag_tag_id", "tag_id"),)

    version_id: uuid.UUID = Field(
        foreign_key="case_library_version.id",
        ondelete="CASCADE",
        primary_key=True,
    )
    tag_id: uuid.UUID = Field(
        foreign_key="case_library_tag.id",
        ondelete="RESTRICT",
        primary_key=True,
    )


class CaseLibraryAsset(SQLModel, TimeMixin, table=True):
    """Content-addressed immutable bytes shared by versions."""

    __tablename__ = "case_library_asset"
    __table_args__ = (UniqueConstraint("sha256", name="uq_case_library_asset_sha256"),)

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    sha256: str = Field(max_length=64)
    byte_size: int = Field(ge=0)
    media_type: str = Field(max_length=128)
    storage_key: str = Field(max_length=255, unique=True)


class CaseLibraryVersionAsset(SQLModel, table=True):
    """An archive, cover or other file attached to a version."""

    __tablename__ = "case_library_version_asset"
    __table_args__ = (
        UniqueConstraint("version_id", "role", "position", name="uq_case_library_version_asset_position"),
        CheckConstraint("position >= 0", name="ck_case_library_version_asset_position"),
        Index(
            "uq_case_library_version_archive",
            "version_id",
            unique=True,
            postgresql_where=text("role = 'archive'"),
            sqlite_where=text("role = 'archive'"),
        ),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    version_id: uuid.UUID = Field(
        foreign_key="case_library_version.id",
        ondelete="CASCADE",
        index=True,
    )
    asset_id: uuid.UUID = Field(
        foreign_key="case_library_asset.id",
        ondelete="RESTRICT",
        index=True,
    )
    role: AssetRole = Field(default=AssetRole.ARCHIVE, sa_type=String(24))
    position: int = Field(default=0, ge=0)
    alt_text: str | None = Field(default=None, max_length=255)
    attributes: dict | None = Field(default=None, sa_column=Column(JSON, nullable=True))
    created_time: datetime = Field(default_factory=_utcnow, sa_type=DateTime(timezone=True))


class CaseLibraryImport(SQLModel, table=True):
    """Provenance of a project created from a published catalog version."""

    __tablename__ = "case_library_import"
    __table_args__ = (
        UniqueConstraint("importer_id", "idempotency_key", name="uq_case_library_import_request"),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    entry_id: uuid.UUID = Field(
        foreign_key="case_library_entry.id",
        ondelete="RESTRICT",
        index=True,
    )
    version_id: uuid.UUID = Field(
        foreign_key="case_library_version.id",
        ondelete="RESTRICT",
        index=True,
    )
    importer_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="user.id",
        ondelete="SET NULL",
        index=True,
    )
    project_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="project.id",
        ondelete="SET NULL",
        index=True,
    )
    idempotency_key: str = Field(max_length=64)
    selection: dict = Field(default_factory=dict, sa_column=Column(JSON, nullable=False))
    selected_task_id: uuid.UUID | None = Field(default=None)
    result: dict | None = Field(default=None, sa_column=Column(JSON, nullable=True))
    created_time: datetime = Field(default_factory=_utcnow, sa_type=DateTime(timezone=True))


class CaseLibraryEvent(SQLModel, table=True):
    """Append-only record of submission and moderation decisions."""

    __tablename__ = "case_library_event"
    __table_args__ = (
        Index("ix_case_library_event_entry_time", "entry_id", "created_time"),
        Index("ix_case_library_event_version_time", "version_id", "created_time"),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    entry_id: uuid.UUID = Field(
        foreign_key="case_library_entry.id",
        ondelete="RESTRICT",
        index=True,
    )
    version_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="case_library_version.id",
        ondelete="RESTRICT",
        index=True,
    )
    actor_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="user.id",
        ondelete="SET NULL",
    )
    actor_name: str = Field(max_length=255)
    action: str = Field(max_length=32)
    from_status: str | None = Field(default=None, max_length=16)
    to_status: str | None = Field(default=None, max_length=16)
    reason: str | None = Field(default=None, sa_type=Text)
    details: dict | None = Field(default=None, sa_column=Column(JSON, nullable=True))
    created_time: datetime = Field(default_factory=_utcnow, sa_type=DateTime(timezone=True))
