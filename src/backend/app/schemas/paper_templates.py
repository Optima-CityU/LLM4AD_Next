"""Source-backed proposal layout selection and read-only template catalog contracts."""

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.schemas.paper import PaperSourceVersionResponse


class TemplateParameters(BaseModel):
    """Literal document metadata, never executable Typst or resource paths."""

    model_config = ConfigDict(extra="forbid", strict=True)

    title: str | None = Field(default=None, max_length=2000)
    authors: list[str] | None = Field(default=None, max_length=100)
    layout_language: Literal["zh", "en"] | None = None


class ProposalLayoutConfig(BaseModel):
    """Validated project-owned selection saved beside the editable source tree."""

    model_config = ConfigDict(extra="forbid", strict=True)

    schemaVersion: Literal[1] = 1
    templateId: str = Field(min_length=1, max_length=64)
    templateVersion: str = Field(min_length=1, max_length=128)
    parameters: TemplateParameters = Field(default_factory=TemplateParameters)


class TemplateItem(BaseModel):
    """Licensed, verified catalog entry with actual project-local resource paths."""

    id: str
    name: str
    description: str
    version: str
    upstream_url: str
    upstream_revision: str
    discovery_url: str
    license: str
    attribution: str
    style_paths: list[str]
    sample_pdf_url: str | None = None
    sample_image_url: str | None = None
    category: str
    is_default: bool = False
    capabilities: dict[str, list[str]] = Field(default_factory=dict)
    customized: bool | None = None


class TemplateCatalogResponse(BaseModel):
    """Read-only catalog; inspection neither saves source nor invokes compilers."""

    items: list[TemplateItem]
    fingerprint: str = ""
    default_template_id: str = "research-document"


class TemplateApplyRequest(BaseModel):
    """Author-confirmed source identity and an explicit customization reset choice."""

    model_config = ConfigDict(extra="forbid")

    template_id: str
    expected_source_version_id: uuid.UUID
    expected_source_hash: str = Field(min_length=1)
    parameters: TemplateParameters = Field(default_factory=TemplateParameters)
    reset_customizations: bool = Field(default=False, strict=True)
    upgrade_compatibility_style: bool = Field(default=False, strict=True)


class TemplateApplyResponse(BaseModel):
    """The exact saved revision to use for a subsequent explicit preview request."""

    source_version: PaperSourceVersionResponse
    template: TemplateItem


class ResolvedTemplate(BaseModel):
    """Actual saved template identity, including legacy and customized sources."""

    id: str
    name: str
    version: str
    parameters: TemplateParameters = Field(default_factory=TemplateParameters)
    config_path: str | None = None
    style_paths: list[str] = Field(default_factory=list)
    customized: bool = False
    legacy: bool = False
    style_hash: str | None = None
    upgrade_available: bool = False
    upgrade_to_version: str | None = None
