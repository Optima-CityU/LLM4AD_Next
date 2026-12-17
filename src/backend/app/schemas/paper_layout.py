"""Constrained AI layout plans and owner-scoped final review jobs."""

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.schemas.paper_rendering import PaperRenderResponse


class LayoutPlan(BaseModel):
    """Presentation choices only; no manuscript text, code, paths or tool commands."""

    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    schema_version: Literal[1] = 1
    rationale: str = Field(min_length=1, max_length=2000)
    body_font_size: float = Field(default=11, ge=8, le=14)
    table_font_size: float = Field(default=8, ge=7, le=11)
    leading_em: float = Field(default=0.65, ge=0.4, le=1.2)
    heading_numbering: Literal["preserve", "automatic"] = "preserve"
    table_width_strategy: Literal["content", "authored"] = "content"
    break_tables: Literal[True] = True
    wrap_identifiers: Literal[True] = True
    preserve_template_geometry: Literal[True] = True


class LayoutJobCreate(BaseModel):
    """An explicit idempotent final-stage action against an observed source."""

    model_config = ConfigDict(extra="forbid")

    job_id: uuid.UUID
    expected_source_hash: str = Field(min_length=1, max_length=128)
    entry_paths: list[str] = Field(min_length=1, max_length=100)
    adaptation: Literal["model", "template"] = "model"


class LayoutConfirmation(BaseModel):
    """Confirm only the exact successfully checked source and PDF build."""

    model_config = ConfigDict(extra="forbid")

    expected_source_hash: str = Field(min_length=1, max_length=128)
    build_id: str = Field(pattern=r"^[a-f0-9]{64}$")
    acknowledge_warnings: bool = Field(default=False, strict=True)


class LayoutIssue(BaseModel):
    """One actionable job or full-document check finding."""

    code: str
    message: str
    severity: Literal["error", "warning", "info"] = "error"
    page: int | None = None


class LayoutJob(BaseModel):
    """Observable final-stage work; reading this object never starts a model."""

    id: uuid.UUID
    workspace_id: uuid.UUID
    source_version_id: uuid.UUID
    source_hash: str
    entry_paths: list[str]
    adaptation: Literal["model", "template"] = "model"
    state: Literal[
        "queued",
        "planning",
        "compiling",
        "checking",
        "repairing",
        "ready",
        "needs_review",
        "failed",
        "cancelled",
        "interrupted",
    ] = "queued"
    attempt: int = Field(default=0, ge=0, le=3)
    updated_at: str
    plan: LayoutPlan | None = None
    result: PaperRenderResponse | None = None
    issues: list[LayoutIssue] = Field(default_factory=list)
    error: dict[str, str] | None = None
    confirmed: bool = False
    version: int = Field(default=1, ge=1)
