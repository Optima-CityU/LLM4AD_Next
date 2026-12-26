"""Request and response contracts for the curated case library."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.models.case_library import AssetRole, CaseKind, CaseStatus, VersionStatus
from app.schemas.evolution_archive import ArchivePreview


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class ProjectSource(_Strict):
    """Build the submitted archive from one saved evolution task version."""

    kind: Literal["project"] = "project"
    project_id: uuid.UUID
    task_id: uuid.UUID
    scope: Literal["single"] = "single"
    revision: str = Field(pattern="^[0-9a-f]{64}$")
    results: bool = True
    history: bool = True
    logs: bool = False


class UploadSource(_Strict):
    """Promote a validated upload transfer into an immutable draft archive."""

    kind: Literal["upload"] = "upload"
    transfer_id: uuid.UUID


DraftSource = Annotated[ProjectSource | UploadSource, Field(discriminator="kind")]


class DraftPayload(_Strict):
    """Editable fields of a draft. The same payload is accepted by draft updates."""

    title: str = Field(min_length=1, max_length=160)
    summary: str = Field(default="", max_length=1000)
    readme_markdown: str = Field(default="", max_length=200_000)
    changelog: str | None = Field(default=None, max_length=20_000)
    locale: str = Field(default="zh-CN", min_length=2, max_length=16)
    license_key: str = Field(default="", max_length=64)
    license_text: str | None = Field(default=None, max_length=50_000)
    author_name: str = Field(default="", max_length=255)
    tags: list[str] = Field(default_factory=list, max_length=8)
    rights_confirmed: bool = False


class DraftCreate(DraftPayload):
    """Create a new version, either as a new case or under an existing one."""

    source: DraftSource
    # Community publications enter the moderation queue after creation when set.
    auto_submit: bool = False


class DraftUpdate(_Strict):
    """Change a draft before submission. Submitted content is rejected by service."""

    title: str | None = Field(default=None, min_length=1, max_length=160)
    summary: str | None = Field(default=None, max_length=1000)
    readme_markdown: str | None = Field(default=None, max_length=200_000)
    changelog: str | None = Field(default=None, max_length=20_000)
    locale: str | None = Field(default=None, min_length=2, max_length=16)
    license_key: str | None = Field(default=None, max_length=64)
    license_text: str | None = Field(default=None, max_length=50_000)
    author_name: str | None = Field(default=None, max_length=255)
    tags: list[str] | None = Field(default=None, max_length=8)
    rights_confirmed: bool | None = None


class VersionAssetView(BaseModel):
    """Client-visible metadata for an immutable attachment."""

    id: uuid.UUID
    role: AssetRole
    position: int
    media_type: str
    byte_size: int
    alt_text: str | None = None
    sha256: str


class TagView(BaseModel):
    id: uuid.UUID
    key: str
    label: str


class TagFacet(BaseModel):
    """Public tag with the number of listed cases currently using it."""

    key: str
    label: str
    count: int


class VersionSummary(BaseModel):
    """Lightweight version metadata for cards, lists and version selectors."""

    id: uuid.UUID
    entry_id: uuid.UUID
    number: int | None
    status: VersionStatus
    title: str
    summary: str
    author_name: str
    tags: list[TagView]
    submitted_at: datetime | None
    published_at: datetime | None
    created_time: datetime
    updated_time: datetime
    is_current: bool = False
    rejection_reason: str | None = None
    build_state: Literal["ready", "pending", "failed"] = "ready"
    build_detail: str | None = None


class VersionView(BaseModel):
    """A complete version including content needed by an author or reviewer."""

    id: uuid.UUID
    entry_id: uuid.UUID
    number: int | None
    status: VersionStatus
    locale: str
    title: str
    summary: str
    readme_markdown: str
    changelog: str | None
    author_name: str
    license_key: str
    license_text: str | None
    tags: list[TagView]
    assets: list[VersionAssetView]
    submitted_at: datetime | None
    published_at: datetime | None
    created_time: datetime
    updated_time: datetime
    is_current: bool = False
    rejection_reason: str | None = None
    build_state: Literal["ready", "pending", "failed"] = "ready"
    build_detail: str | None = None
    validation_report: dict | None = None


class CaseSummary(BaseModel):
    """Catalog card backed by the entry and its current published version."""

    id: uuid.UUID
    slug: str
    kind: CaseKind
    status: CaseStatus
    owner_id: uuid.UUID | None
    current_version_id: uuid.UUID | None
    version: VersionSummary | None
    import_count: int = 0
    status_reason: str | None = None
    status_actor_name: str | None = None
    status_changed_at: datetime | None = None
    created_time: datetime
    updated_time: datetime


class CaseDetail(BaseModel):
    """Catalog detail with one selected version and available public history."""

    id: uuid.UUID
    slug: str
    kind: CaseKind
    status: CaseStatus
    owner_id: uuid.UUID | None
    current_version_id: uuid.UUID | None
    version: VersionView | None
    versions: list[VersionSummary]
    import_count: int = 0
    created_time: datetime
    updated_time: datetime


class CaseList(BaseModel):
    items: list[CaseSummary]
    total: int
    limit: int
    offset: int


class MyCaseView(CaseDetail):
    """Owner-facing view including drafts and their latest review outcome."""


class ReviewItem(BaseModel):
    entry_id: uuid.UUID
    slug: str
    kind: CaseKind
    version: VersionView


class ReviewQueue(BaseModel):
    items: list[ReviewItem]


class ReviewRequest(_Strict):
    reason: str | None = Field(default=None, max_length=4000)
    approve: bool


class ReasonRequest(_Strict):
    reason: str | None = Field(default=None, max_length=4000)


class EntryActionRequest(_Strict):
    action: Literal["unlist", "relist", "suspend", "restore"]
    reason: str | None = Field(default=None, max_length=4000)


class EventView(BaseModel):
    id: uuid.UUID
    version_id: uuid.UUID | None
    actor_name: str
    action: str
    from_status: str | None
    to_status: str | None
    reason: str | None
    created_time: datetime


class ImportRequest(_Strict):
    """Import a published version into a new or existing personal project."""

    request_id: uuid.UUID
    project_id: uuid.UUID | None = None
    version: str | None = Field(default=None, max_length=80)
    name: str | None = Field(default=None, max_length=255)
    description: str | None = Field(default=None, max_length=255)
    icon: str | None = Field(default=None, max_length=255)
    language: Literal["en", "zh"] = "en"
    enable_memory: bool | None = None


class ImportPreview(BaseModel):
    preview: ArchivePreview


class ImportPreviewRequest(_Strict):
    """Identify an import attempt without creating anything."""

    request_id: uuid.UUID
    language: Literal["en", "zh"] = "en"


class ImportOriginView(BaseModel):
    """Provenance shown for a project created from the catalog."""

    entry_id: uuid.UUID
    version_id: uuid.UUID
    slug: str
    kind: CaseKind
    version_number: int | None
    title: str
    imported_at: datetime


class ImportResult(BaseModel):
    project_id: uuid.UUID
    task_id: uuid.UUID
    versions: int
    families: int
    warnings: list[str]


class Capabilities(BaseModel):
    review: bool
    publish_official: bool
