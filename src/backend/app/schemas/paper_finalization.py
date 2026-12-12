"""Visible manuscript review and native-conversation finalization contracts."""

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.schemas.paper_rendering import PaperRenderResponse
from app.schemas.paper_templates import ResolvedTemplate


class FinalizationChapter(BaseModel):
    """One saved chapter and the author's acknowledgement of its exact bytes."""

    id: str
    title: str
    path: str
    content_hash: str
    has_content: bool
    reviewed: bool
    reviewed_at: str | None = None


class PaperFinalization(BaseModel):
    """Read-only state shared by the right panel and existing native assistant."""

    workspace_id: uuid.UUID
    source_version_id: uuid.UUID
    source_hash: str
    entry_paths: list[str]
    chapters: list[FinalizationChapter]
    resolved_template: ResolvedTemplate
    template_selected: bool
    result: PaperRenderResponse | None = None
    confirmed: bool = False


class ChapterReviewUpdate(BaseModel):
    """An explicit owner action, never inferred from opening a chapter."""

    model_config = ConfigDict(extra="forbid")

    expected_source_version_id: uuid.UUID
    expected_source_hash: str = Field(min_length=1, max_length=64)
    path: str = Field(min_length=1, max_length=1024)
    content_hash: str = Field(min_length=64, max_length=64)
    reviewed: bool = Field(strict=True)


class FinalizationToolRequest(BaseModel):
    """Workspace-bound operations invoked by tools in the existing conversation."""

    model_config = ConfigDict(extra="forbid")

    workspace_id: uuid.UUID
    run_id: uuid.UUID
    operation: Literal["context", "render", "confirm"]
    source_version_id: uuid.UUID | None = None
    expected_source_hash: str | None = Field(default=None, max_length=64)
    adapter_path: str | None = Field(default=None, max_length=1024)
    layout_plan: dict | None = None
    build_id: str | None = Field(default=None, max_length=64)
    acknowledge_warnings: bool = Field(default=False, strict=True)
