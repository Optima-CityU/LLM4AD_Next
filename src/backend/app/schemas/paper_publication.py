"""Small, discoverable publication contracts for the two research assistants."""

from __future__ import annotations

import uuid
from pathlib import PurePosixPath, PureWindowsPath
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, TypeAdapter, field_validator, model_validator

from app.schemas.paper import PaperCitation, ProposalContextPatch, RebuttalEntry, RebuttalGlobalResponse


class _Artifact(BaseModel):
    """Reject misspelled fields instead of silently ignoring agent input."""

    model_config = ConfigDict(extra="forbid")


class ProposalRevisionArtifact(_Artifact):
    """Optional document metadata; changed files are discovered by the platform."""

    type: Literal["proposal"] = "proposal"
    entry_path: str | None = None
    context_patch: ProposalContextPatch = Field(default_factory=ProposalContextPatch)
    findings: list[str] = Field(default_factory=list)


class PaperMetadataFields(_Artifact):
    """Manuscript facts shared by extraction and author corrections."""

    title: str = Field(min_length=1, max_length=2000, pattern=r"\S")
    authors: list[Annotated[str, Field(max_length=500, pattern=r"\S")]] = Field(default_factory=list, max_length=2000)
    venue: str = Field(default="", max_length=1000)
    submission_id: str = Field(default="", max_length=500)
    abstract: str = Field(default="", max_length=100_000)
    source_path: str = Field(
        min_length=1,
        max_length=2048,
        pattern=r"\S",
        description="Exact relative path of the active main manuscript file.",
    )

    @field_validator("source_path")
    @classmethod
    def require_relative_file(cls, value: str) -> str:
        """Accept only canonical relative paths from the saved source manifest."""
        path = PurePosixPath(value)
        if (
            not path.parts
            or path.is_absolute()
            or PureWindowsPath(value).drive
            or ".." in path.parts
            or "\\" in value
            or path.as_posix() != value
            or any(ord(char) < 32 for char in value)
        ):
            raise ValueError("Select a relative manuscript file path")
        return value


class PaperMetadataRevisionArtifact(PaperMetadataFields):
    """Extract the main paper's metadata, leaving unknown optional facts empty."""

    type: Literal["paper_metadata"] = "paper_metadata"


class ReviewSource(_Artifact):
    """An original review linked to the platform's existing review panel."""

    review_id: uuid.UUID
    reviewer_id: str
    display_label: str
    title: str | None = None
    source_system: str = "manual"
    external_id: str | None = None
    source_url: str | None = None
    review_markdown: str | None = None


class ReviewConstraints(_Artifact):
    """Author-provided submission context, without inferred requirements."""

    venue: str | None = None
    venue_year: int | None = None
    response_mode: Literal["per_reviewer", "shared_global"] = "per_reviewer"
    output_format: Literal["markdown", "text"] = "markdown"
    author_notes: list[str] = Field(default_factory=list)
    forbidden_claims: list[str] = Field(default_factory=list)


class ReviewIntake(_Artifact):
    """Only the intake fields used by the right-side reader."""

    summary: str = ""
    paper_summary: str = ""
    constraints: ReviewConstraints = Field(default_factory=ReviewConstraints)
    reviewer_sources: list[ReviewSource] = Field(default_factory=list)
    open_questions: list[str] = Field(default_factory=list)


class ReviewConcern(_Artifact):
    """Display metadata for one concern; scientific policy belongs to the Skill."""

    id: str
    reviewer_id: str
    label: Literal["W", "Q", "M"]
    concern: str
    concern_type: str = ""
    severity: str = ""
    answer_source: str = ""
    draft_move: str = ""
    source_refs: list[str] = Field(default_factory=list)
    citations: list[PaperCitation] = Field(default_factory=list, exclude_if=lambda value: not value)


class ReviewerCard(_Artifact):
    """Optional reviewer analysis rendered alongside the original report."""

    reviewer_id: str
    sentiment: str = ""
    movability: str = ""
    attitude: str = ""
    primary_concerns: list[str] = Field(default_factory=list)
    concern_ids: list[str] = Field(default_factory=list)


class ReviewAnalysis(_Artifact):
    """The UI's concern and reviewer index, without completion gates."""

    summary: str = ""
    concerns: list[ReviewConcern] = Field(default_factory=list)
    reviewer_cards: list[ReviewerCard] = Field(default_factory=list)


class BaselineRevisionArtifact(_Artifact):
    """A baseline may be saved independently of a rebuttal draft."""

    type: Literal["baseline"] = "baseline"
    intake: ReviewIntake = Field(default_factory=ReviewIntake)
    analysis: ReviewAnalysis = Field(default_factory=ReviewAnalysis)
    findings: list[str] = Field(default_factory=list)


class RebuttalRevisionArtifact(_Artifact):
    """One current response, without duplicate strategy/draft/compliance bodies."""

    type: Literal["rebuttal"] = "rebuttal"
    entries: list[RebuttalEntry] = Field(default_factory=list)
    global_response: RebuttalGlobalResponse | None = None
    rendered_text: str = Field(min_length=1)
    output_format: Literal["markdown", "text"] = "markdown"
    findings: list[str] = Field(default_factory=list)
    open_placeholders: list[str] = Field(default_factory=list)


def _stable_id(value: str) -> str:
    """Reserve positional IDs generated for historical regions without an ID."""
    if value.startswith("legacy-") and value.removeprefix("legacy-").isdigit():
        raise ValueError("Use a stable ID instead of a legacy row position")
    return value


_ScopedId = Annotated[
    str,
    Field(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$"),
    AfterValidator(_stable_id),
]


class ScopedReviewConcern(ReviewConcern):
    """One durable concern owned by the selected platform report."""

    id: _ScopedId
    reviewer_id: str = Field(min_length=1, max_length=128)
    concern: str = Field(min_length=1, pattern=r"\S")


class ReviewAnalysisRevisionArtifact(_Artifact):
    """Replace one report's complete concern list and optionally its reviewer card."""

    type: Literal["review_analysis"] = "review_analysis"
    review_id: uuid.UUID = Field(description="Platform report UUID for the active submitted paper.")
    concerns: list[ScopedReviewConcern]
    reviewer_card: ReviewerCard | None = Field(default=None, description="Omit to keep the current card.")

    @model_validator(mode="after")
    def validate_concern_links(self) -> ReviewAnalysisRevisionArtifact:
        """Keep all card links unique and within this complete report analysis."""
        ids = {item.id for item in self.concerns}
        if len(ids) != len(self.concerns):
            raise ValueError("Concern IDs must be unique within the report")
        if self.reviewer_card:
            links = self.reviewer_card.concern_ids
            if len(set(links)) != len(links) or not ids.issuperset(links):
                raise ValueError("Reviewer card links must be unique IDs from this report's concerns")
        return self


class ScopedRebuttalEntry(RebuttalEntry):
    """A single response with stable identity and optional links to saved concerns."""

    model_config = ConfigDict(extra="forbid")

    id: _ScopedId = Field(description="Stable response ID, never global, rendered, findings or open_placeholders.")
    concern_ids: list[_ScopedId] = Field(
        default_factory=list, max_length=100, description="Saved concern IDs for this reviewer, or [] without analysis."
    )

    @field_validator("id")
    @classmethod
    def avoid_reserved_regions(cls, value: str) -> str:
        """Protect the shared response and other non-entry rebuttal regions."""
        if value in {"global", "rendered", "findings", "open_placeholders"}:
            raise ValueError("Reserved rebuttal region ID")
        return value

    @field_validator("title", "response", "reviewer_id")
    @classmethod
    def require_text(cls, value: str) -> str:
        """Reject empty values without normalizing the author's response."""
        if not value.strip():
            raise ValueError("A response field cannot be blank")
        return value

    @field_validator("concern_ids")
    @classmethod
    def require_unique_links(cls, value: list[str]) -> list[str]:
        """Prevent ambiguous duplicate links to the same issue."""
        if len(set(value)) != len(value):
            raise ValueError("Response concern IDs must be unique")
        return value


class RebuttalEntryRevisionArtifact(_Artifact):
    """Save one response by ID without replacing sibling replies or assembling the submission."""

    type: Literal["rebuttal_entry"] = "rebuttal_entry"
    entry: ScopedRebuttalEntry


class ReviewerResponseRevisionArtifact(_Artifact):
    """Supply only the opening. The server appends all confirmed answers verbatim."""

    type: Literal["reviewer_response"] = "reviewer_response"
    review_id: uuid.UUID = Field(description="Platform UUID of one active reviewer report.")
    opening: str = Field(min_length=1, max_length=20_000, pattern=r"\S")


class ChairRevisionArtifact(_Artifact):
    """An independently editable message to the AC or chair."""

    type: Literal["ac_summary"] = "ac_summary"
    message: str = Field(min_length=1)
    citations: list[PaperCitation] = Field(default_factory=list, exclude_if=lambda value: not value)


ResearchRevisionArtifact = Annotated[
    ProposalRevisionArtifact
    | PaperMetadataRevisionArtifact
    | BaselineRevisionArtifact
    | ReviewAnalysisRevisionArtifact
    | RebuttalRevisionArtifact
    | RebuttalEntryRevisionArtifact
    | ReviewerResponseRevisionArtifact
    | ChairRevisionArtifact,
    Field(discriminator="type"),
]


class ResearchRevisionPublication(BaseModel):
    """Save a revision against both its document and generated-output base."""

    model_config = ConfigDict(extra="forbid")

    summary: str = Field(min_length=1, max_length=20_000)
    idempotency_key: str = Field(min_length=1, max_length=128)
    base_revision: str = Field(min_length=1)
    artifact: ResearchRevisionArtifact | None = None


def publication_schemas() -> dict:
    """Expose the exact tool contract to the assistant without a second schema."""
    return ResearchRevisionPublication.model_json_schema()


def parse_artifact(value: dict) -> ResearchRevisionArtifact:
    """Parse a legacy adapter payload using the same disclosed artifact union."""
    return TypeAdapter(ResearchRevisionArtifact).validate_python(value)
