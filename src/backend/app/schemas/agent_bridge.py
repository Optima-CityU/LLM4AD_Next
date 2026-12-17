"""Public transport contracts for the native Claude Code bridge."""

import uuid
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class AgentErrorDetail(BaseModel):
    """Describe a confirmed failure without prescribing a model retry.

    Original diagnostics are sanitized before crossing the public boundary.
    Native categories and HTTP status remain separate from localized UI text.
    """

    code: Literal[
        "connection_reset",
        "connection_failed",
        "timeout",
        "rate_limit",
        "overloaded",
        "authentication_failed",
        "permission_denied",
        "billing_error",
        "invalid_request",
        "context_length_exceeded",
        "runtime_unavailable",
        "runtime_failed",
        "response_parse_failed",
        "tool_failed",
        "request_failed",
        "unknown",
    ]
    source: Literal["provider", "runtime", "tool", "transport", "platform"]
    occurred_at: str | None = None
    technical_detail: str
    http_status: int | None = Field(default=None, ge=100, le=599)
    request_id: str | None = None
    sdk_error: str | None = None
    retryable: bool = False
    historical: bool = False


class AgentRuntimeStatus(BaseModel):
    """Describe verified activity of the current turn without transcript content."""

    turn_id: str
    phase: Literal[
        "initializing",
        "waiting_model",
        "responding",
        "thinking",
        "tool_running",
        "waiting_user",
        "compacting",
        "retrying",
        "rate_limited",
    ]
    source: Literal["runtime", "sdk"]
    updated_at: str
    retry_attempt: int | None = Field(default=None, ge=1, strict=True)
    max_retries: int | None = Field(default=None, ge=0, strict=True)
    retry_delay_ms: float | None = Field(default=None, ge=0, strict=True, allow_inf_nan=False)
    http_status: int | None = Field(default=None, ge=100, le=599, strict=True)
    tool_name: str | None = None


class AgentInteractionAnswer(BaseModel):
    """An explicit response to one persisted native question or approval."""

    model_config = ConfigDict(extra="forbid")

    answers: dict[str, str | list[str]] = Field(default_factory=dict)
    approved: bool | None = Field(default=None, strict=True)


class AgentInteractionPayload(BaseModel):
    """Retain pending and resolved requests at their owning tool's history position."""

    model_config = ConfigDict(extra="allow")

    id: str
    turn_id: str
    tool_name: str
    tool_use_id: str | None = None
    input: dict[str, Any]
    state: Literal["pending", "answered", "denied", "cancelled", "interrupted"] = "pending"
    answer: AgentInteractionAnswer | None = None
    created_at: str | None = None
    updated_at: str | None = None
    parent_tool_use_id: str | None = None
    agent_id: str | None = None


class AgentMessagePayload(BaseModel):
    """Keep extensible native content while exposing typed error metadata."""

    model_config = ConfigDict(extra="allow")

    id: str
    role: str
    error_detail: AgentErrorDetail | None = None
    interaction: AgentInteractionPayload | None = None
    parent_tool_use_id: str | None = None
    agent_id: str | None = None
    task_id: str | None = None
    task_type: str | None = None
    tool_use_id: str | None = None


class AgentTurnCreate(BaseModel):
    """A caller-owned turn ID makes a retried HTTP send idempotent."""

    turn_id: uuid.UUID
    text: str = Field(min_length=1, strict=True)
    replace_message_id: str | None = None
    expected_history_revision: int | None = Field(default=None, ge=0, strict=True)
    layout_source_version_id: uuid.UUID | None = None


class AgentTurnResponse(BaseModel):
    """Acceptance is separate from the model's eventual response."""

    turn_id: uuid.UUID
    state: str
    created: bool


class AgentTurnSnapshot(BaseModel):
    """Recover a sender's confirmed outcome without replaying its prompt."""

    turn_id: uuid.UUID
    state: str
    withdrawn: bool = False
    withdrawn_text: str | None = None


class AgentCancelRequest(BaseModel):
    """Cancel only this turn, never whichever run happens to be newest."""

    turn_id: uuid.UUID


class AgentSnapshot(BaseModel):
    """Consistent history page, activity and durable SSE cursor."""

    session_id: str
    messages: list[AgentMessagePayload]
    active_turn: dict[str, Any] | None = None
    runtime_status: AgentRuntimeStatus | None = None
    interactions: list[AgentInteractionPayload] = Field(default_factory=list)
    cursor: int
    history_revision: int = Field(default=0, ge=0)
    has_more: bool = False
    before: int | None = None
    legacy_draft: str | None = None


class AgentTurnEnd(BaseModel):
    """Private durable lifecycle notification sent by the isolated executor."""

    workspace_id: uuid.UUID
    session_id: str
    event: dict[str, Any]
