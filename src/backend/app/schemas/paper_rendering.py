"""Immutable proposal render results and owner-authenticated artifact links."""

import uuid
from typing import Literal

from pydantic import BaseModel, Field

from app.schemas.paper_templates import ResolvedTemplate


class PaperRenderDiagnostic(BaseModel):
    """An actual conversion or compilation diagnostic, never an editorial gate."""

    message: str
    path: str | None = None
    line: int | None = Field(default=None, ge=1)
    severity: Literal["error", "warning", "info"] = "error"


class PaperRenderFile(BaseModel):
    """One persisted generated artifact served through an authenticated route."""

    path: str
    mime_type: str
    url: str


class PaperRenderCheck(BaseModel):
    """One measured document-quality finding with an optional PDF location."""

    code: str
    severity: Literal["error", "warning", "info"]
    message: str
    page: int | None = Field(default=None, ge=1)
    bbox: list[float] | None = Field(default=None, min_length=4, max_length=4)


class PaperRenderValidation(BaseModel):
    """Whole-document quality evidence, separate from compiler completion."""

    status: Literal["passed", "needs_review", "failed"]
    page_count: int = Field(default=0, ge=0)
    checked_pages: int = Field(default=0, ge=0)
    counts: dict[str, int] = Field(default_factory=dict)
    checks: list[PaperRenderCheck] = Field(default_factory=list)


class PaperRenderRequest(BaseModel):
    """Author-confirmed ordered inputs and the source snapshot being approved."""

    entry_paths: list[str] | None = None
    expected_source_hash: str | None = None


class PaperRenderResponse(BaseModel):
    """Build outputs tied to one immutable source revision and converter build."""

    status: Literal["ready", "failed"]
    source_version_id: uuid.UUID
    source_hash: str
    entry_path: str
    entry_paths: list[str] = Field(default_factory=list)
    diagnostics: list[PaperRenderDiagnostic] = Field(default_factory=list)
    files: list[PaperRenderFile] = Field(default_factory=list)
    pdf_url: str | None = None
    typst_url: str | None = None
    resolved_template: ResolvedTemplate | None = None
    template_id: str | None = None
    template_version: str | None = None
    template_name: str | None = None
    template_customized: bool | None = None
    build_id: str | None = None
    expected_build_id: str | None = None
    is_current_build: bool | None = None
    validation: PaperRenderValidation | None = None
    layout_plan: dict | None = None
    layout_plan_hash: str | None = None
    layout_adapter_hash: str | None = None
    layout_adapter: str | None = Field(default=None, max_length=32 * 1024)
    confirmation_required: bool = False
    confirmed: bool = False
