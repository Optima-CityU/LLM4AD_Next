"""Versioned regional editing contracts shared by the UI and runtime bridge."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.paper_publication import PaperMetadataFields

PaperRegionRequestState = Literal[
    "queued", "dispatched", "processing", "candidate", "applied", "rejected", "stale"
]


class PaperRegionSourceRef(BaseModel):
    """Owned original evidence, with explicit verification for legacy references."""

    review_id: UUID | None = None
    version: str | None = None
    quote: str | None = None
    path: str | None = None
    status: str = "unverified"


class PaperRegion(BaseModel):
    """One independently editable textual block and its optimistic revision."""

    id: str
    kind: str
    title: str
    content: str
    revision: str
    review_id: UUID | None = None
    source_refs: list[PaperRegionSourceRef] = Field(default_factory=list)


class PaperRegionSelection(BaseModel):
    """Exact selected substring, using browser UTF-16 code-unit offsets."""

    model_config = ConfigDict(extra="forbid")

    start: int = Field(ge=0)
    end: int = Field(ge=0)
    original_text: str = Field(min_length=1, max_length=1_000_000)

    @model_validator(mode="after")
    def validate_range(self) -> "PaperRegionSelection":
        """Reject empty and reversed selection ranges."""
        if self.end <= self.start:
            raise ValueError("Selection end must follow its start")
        return self


class PaperRegionPatch(BaseModel):
    """Author edit guarded by the exact region revision."""

    model_config = ConfigDict(extra="forbid")

    base_revision: str = Field(min_length=1, max_length=128)
    content: str = Field(max_length=1_000_000)


class PaperRegionRequestCreate(BaseModel):
    """Durable request to the existing native Agent Bridge conversation."""

    model_config = ConfigDict(extra="forbid")

    base_revision: str = Field(min_length=1, max_length=128)
    instruction: str = Field(min_length=1, max_length=50_000)
    answer: str | None = Field(default=None, max_length=100_000)
    selection: PaperRegionSelection | None = None
    idempotency_key: str = Field(min_length=1, max_length=200)


class PaperRegionCandidate(BaseModel):
    """Runtime-only candidate publication that never applies its replacement."""

    model_config = ConfigDict(extra="forbid")

    replacement_text: str = Field(max_length=1_000_000)
    reason: str | None = Field(default=None, max_length=20_000)


class PaperRegionApply(BaseModel):
    """Author approval guarded by the candidate's original region revision."""

    model_config = ConfigDict(extra="forbid")

    base_revision: str = Field(min_length=1, max_length=128)


class PaperRegionRequest(BaseModel):
    """Persisted request, including its diff and precise reusable agent prompt."""

    id: UUID
    region_id: str
    state: PaperRegionRequestState
    instruction: str
    answer: str | None = None
    base_revision: str
    original_text: str
    replacement_text: str | None = None
    message: str | None = None
    created_at: datetime
    prompt: str


class PaperAnnotationItemCreate(BaseModel):
    """One author remark anchored to an exact owned chapter revision."""

    model_config = ConfigDict(extra="forbid")

    id: UUID
    region_id: str = Field(min_length=1, max_length=1000)
    base_revision: str = Field(min_length=1, max_length=128)
    selection: PaperRegionSelection | None = None
    instruction: str = Field(min_length=1, max_length=50_000)

    @field_validator("instruction")
    @classmethod
    def validate_instruction(cls, value: str) -> str:
        """Require a meaningful remark without changing the author's text."""
        if not value.strip():
            raise ValueError("An annotation requires a modification instruction")
        return value


class PaperAnnotationItem(PaperAnnotationItemCreate):
    """An immutable target with an optional model-proposed replacement."""

    title: str
    original_text: str
    replacement_text: str | None = None
    message: str | None = None


class PaperAnnotationBatchCreate(BaseModel):
    """One idempotent native request for a selected set of author remarks."""

    model_config = ConfigDict(extra="forbid")

    items: list[PaperAnnotationItemCreate] = Field(min_length=1, max_length=50)
    instruction: str = Field(default="", max_length=50_000)
    idempotency_key: str = Field(min_length=1, max_length=200)
    parent_batch_id: UUID | None = None

    @model_validator(mode="after")
    def validate_ids(self) -> "PaperAnnotationBatchCreate":
        """Reject repeated annotation identities before creating a batch."""
        if len({item.id for item in self.items}) != len(self.items):
            raise ValueError("Annotation IDs must be unique")
        return self


class PaperAnnotationChange(BaseModel):
    """One replacement keyed to an immutable annotation identity."""

    model_config = ConfigDict(extra="forbid")

    annotation_id: UUID
    replacement_text: str = Field(max_length=1_000_000)
    reason: str | None = Field(default=None, max_length=20_000)


class PaperAnnotationCandidate(BaseModel):
    """Complete proposal-only output for one annotation batch."""

    model_config = ConfigDict(extra="forbid")

    changes: list[PaperAnnotationChange] = Field(min_length=1, max_length=50)


class PaperAnnotationApply(BaseModel):
    """An explicit subset approved together as one source version."""

    model_config = ConfigDict(extra="forbid")

    annotation_ids: list[UUID] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def validate_ids(self) -> "PaperAnnotationApply":
        """Reject ambiguous duplicate approvals."""
        if len(set(self.annotation_ids)) != len(self.annotation_ids):
            raise ValueError("Approved annotation IDs must be unique")
        return self


class PaperAnnotationBatch(BaseModel):
    """Owned batch history and immutable, individually reviewable suggestions."""

    id: UUID
    state: PaperRegionRequestState
    items: list[PaperAnnotationItem]
    instruction: str
    created_at: datetime
    prompt: str
    parent_batch_id: UUID | None = None
    message: str | None = None
    applied_annotation_ids: list[UUID] = Field(default_factory=list)


class PaperMetadata(PaperMetadataFields):
    """Current facts and the revision needed to correct them."""

    source_version_id: UUID
    origin: Literal["assistant", "author"]
    revision: str


class PaperMetadataPatch(PaperMetadataFields):
    """Correct the active paper, using a null base only for initial entry."""

    source_version_id: UUID
    base_revision: str | None = Field(min_length=1, max_length=128)


class PaperReplyCheck(BaseModel):
    """Author verification of one exact individual or shared response."""

    model_config = ConfigDict(extra="forbid")

    region_id: str = Field(min_length=1, max_length=1000)
    base_revision: str = Field(min_length=1, max_length=128)
    checked: bool = Field(strict=True)


class PaperReviewerResponse(BaseModel):
    """A saved reviewer response and the freshness of its exact author confirmations."""

    opening: str
    text: str
    revision: str
    current: bool


class PaperCitationRect(BaseModel):
    """A PDF highlight in normalized top-left page coordinates."""

    page: int = Field(ge=1)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    width: float = Field(ge=0, le=1)
    height: float = Field(ge=0, le=1)


class PaperCitationMatch(BaseModel):
    """A versioned source excerpt with exclusive UTF-16 end offset or PDF highlights."""

    id: str
    target_id: str
    source: Literal["review", "paper", "supplement"]
    path: str
    review_id: str
    version: str
    quote: str
    section: str
    page: int | None = Field(default=None, ge=1)
    claim: str
    before: str
    after: str
    start: int | None = Field(default=None, ge=0)
    end: int | None = Field(default=None, ge=0)
    rects: list[PaperCitationRect] = Field(default_factory=list)
    status: Literal["located", "ambiguous", "missing", "stale"]


class PaperRegionSnapshot(BaseModel):
    """Current editable regions and durable request queue/history."""

    regions: list[PaperRegion]
    requests: list[PaperRegionRequest]
    batches: list[PaperAnnotationBatch] = Field(default_factory=list)
    checked_region_ids: list[str] = Field(default_factory=list)
    paper_metadata: PaperMetadata | None = None
    reviewer_responses: dict[str, PaperReviewerResponse] = Field(default_factory=dict)
    ac_current: bool | None = None
    citations: list[PaperCitationMatch] = Field(default_factory=list)


class PaperRegenerationRequest(BaseModel):
    """Explicit scope and preview token for author-initiated redrafting."""

    model_config = ConfigDict(extra="forbid")

    source_version_id: UUID
    review_id: UUID | None
    base_revision: str | None = Field(pattern=r"^[0-9a-f]{64}$")


class PaperRegenerationResult(BaseModel):
    """Describe the exact impact and, after confirmation, the recovery point."""

    revision: str
    review_ids: list[UUID]
    concern_count: int
    reply_count: int
    summary_count: int
    shared_changed: bool
    clears_chair: bool
    clears_full: bool
    has_work: bool
    checkpoint_id: str | None = None
