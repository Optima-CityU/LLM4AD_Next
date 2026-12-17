"""Transport contracts for portable evolution projects."""

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.models import TaskStatus


class ArchiveOrigin(BaseModel):
    """Distinguish a restored snapshot from a local execution."""

    number: int
    status: TaskStatus
    created_time: datetime
    imported_at: datetime
    has_evidence: bool
    platform_version: str


class ArchiveVersion(BaseModel):
    """Describe one selectable version without exposing private storage locations."""

    key: str
    number: int
    parent: str | None
    root: str
    active: bool
    name: str
    tag: str | None
    status: TaskStatus
    created_time: datetime
    evolution_type: str
    size: int
    results_size: int
    history_size: int
    logs_size: int
    warnings: list[str]
    models: list[str]


class ArchivePreview(BaseModel):
    """Describe the scope and binding decisions before any import."""

    format: Literal["evolution", "legacy"]
    name: str
    description: str
    icon: str | None
    versions: list[ArchiveVersion]
    warnings: list[str]
    transfer_id: uuid.UUID | None
    revision: str


class ExportSelection(BaseModel):
    """Select one version, a family, or all saved task families."""

    model_config = ConfigDict(extra="forbid")
    project_id: uuid.UUID
    task_id: uuid.UUID | None = None
    scope: Literal["single", "family", "project"]
    revision: str = Field(pattern="^[0-9a-f]{64}$")
    results: bool = True
    history: bool = True
    logs: bool = False

    @model_validator(mode="after")
    def validate_scope(self) -> "ExportSelection":
        """Reject ambiguous or incomplete scopes."""
        if (self.scope == "project") != (self.task_id is None):
            raise ValueError("Task scope requires a task ID and project scope excludes it")
        return self


class ArchiveExport(BaseModel):
    """Report the state of an owner-scoped packaging operation."""

    transfer_id: uuid.UUID
    phase: Literal["packing", "ready", "failed"]
    progress: int = Field(ge=0, le=100)
    size: int = 0
    detail: str | None = None
    warnings: list[str] = Field(default_factory=list)


class ArchiveUploadRequest(BaseModel):
    """Reserve space for one incoming ZIP."""

    model_config = ConfigDict(extra="forbid")
    size: int = Field(gt=0)


class ArchiveUpload(BaseModel):
    """Acknowledge the exact next byte for the upload."""

    transfer_id: uuid.UUID
    offset: int
    chunk_size: int


class ImportSelection(BaseModel):
    """Select a version and optional destination overrides."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    project_id: uuid.UUID | None = None
    version: str | None = Field(default=None, min_length=1, max_length=80)
    name: str | None = Field(default=None, max_length=255)
    description: str | None = Field(default=None, max_length=255)
    icon: str | None = Field(default=None, max_length=255)
    language: Literal["en", "zh"] = "en"
    enable_memory: bool | None = None


class ArchiveImported(BaseModel):
    """Return the active version link and counts for a committed import."""

    project_id: uuid.UUID
    task_id: uuid.UUID
    versions: int
    families: int
    warnings: list[str]
