"""Owned HTTP commands and SSE for the independent agent workspace service."""

import asyncio
import json
import re
import uuid
from collections.abc import AsyncIterator

import httpx
from docker.errors import DockerException
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from redis.exceptions import RedisError
from starlette.concurrency import run_in_threadpool

from app.api.deps import CurrentUser, SessionDep
from app.api.llm4ad.paper_runtime import (
    _runtime_configuration_id,
    _runtime_upstream_url,
    _wait_until_ready,
)
from app.api.llm4ad.sse_utils import sse_response
from app.models import LLMProvider, PaperWorkspace
from app.schemas.agent_bridge import (
    AgentCancelRequest,
    AgentInteractionAnswer,
    AgentSnapshot,
    AgentTurnCreate,
    AgentTurnResponse,
    AgentTurnSnapshot,
)
from app.services import knowledge_service, paper_service, runtime_health
from app.services.paper_workspace_runtime import (
    PaperWorkspaceExecSpec,
    ensure_paper_workspace_container,
    paper_workspace_runtime_token,
)

router = APIRouter(prefix="/papers/workspaces/{workspace_id}/agent", tags=["llm4ad.agent-bridge"])


def _check_layout_source(workspace: PaperWorkspace, source_id: uuid.UUID | None) -> None:
    """Require an explicit layout action to target the current saved proposal."""
    if source_id is None:
        return
    if workspace.mode != "proposal":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "PROPOSAL_REQUIRED",
                "message": "Open a proposal workspace to use document layout.",
                "retryable": False,
            },
        )
    if workspace.active_source_version_id != source_id:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "SOURCE_CHANGED",
                "message": "Refresh the proposal and review the current saved manuscript before retrying layout.",
                "retryable": False,
            },
        )


def _turn_provider(workspace, db, user, *, refresh=False):
    """Read and validate the current binding before any new prompt is accepted."""
    if refresh:
        db.refresh(workspace)
    if not workspace.analysis_provider_id or not workspace.analysis_model_name:
        raise HTTPException(status_code=409, detail="Configure the research model before sending")
    provider = db.get(LLMProvider, workspace.analysis_provider_id)
    if provider is None:
        raise HTTPException(status_code=409, detail="Research model provider is unavailable")
    if refresh:
        db.refresh(provider)
    knowledge_service.validate_parser_binding(provider, user.id, workspace.analysis_model_name)
    return provider


async def _prepare(workspace_id: uuid.UUID, session_id: str, db, user) -> dict[str, str]:
    """Authorize before resolving any container, source path or history."""
    workspace = db.get(PaperWorkspace, workspace_id)
    if workspace is None or workspace.user_id != user.id:
        raise HTTPException(status_code=404, detail="Research workspace not found")
    from app.services import paper_workflow

    stages = {*paper_workflow.get_research_workflow(workspace.mode).stages, "workflow"}
    if session_id not in {f"{workspace_id.hex}-{stage}" for stage in stages}:
        raise HTTPException(status_code=404, detail="Agent conversation not found")
    try:
        await run_in_threadpool(
            ensure_paper_workspace_container,
            PaperWorkspaceExecSpec(
                workspace_id,
                user.id,
                str(paper_service.paper_workspace_root(user.id, workspace_id)),
            ),
        )
    except (DockerException, RedisError) as exc:
        raise HTTPException(
            status_code=503, detail="The agent workspace could not be prepared; retry shortly"
        ) from exc
    await _wait_until_ready(workspace_id)
    return {"x-llm4ad-runtime-token": paper_workspace_runtime_token(workspace_id)}


async def _request(
    workspace_id: uuid.UUID, session_id: str, headers: dict, method: str, suffix: str = "", **kwargs
) -> dict:
    """Forward a typed command, preserving actionable validation errors."""
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(30, connect=5), trust_env=False
        ) as client:
            response = await client.request(
                method,
                _runtime_upstream_url(workspace_id, f"sessions/{session_id}{suffix}"),
                headers=headers,
                **kwargs,
            )
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=503, detail="The agent service is unavailable; retry shortly"
        ) from exc
    if not response.is_success:
        try:
            detail = response.json().get("detail", "The agent request failed")
        except ValueError:
            detail = "The agent request failed"
        raise HTTPException(status_code=response.status_code, detail=detail)
    return response.json()


@router.get("/messages", response_model=AgentSnapshot, response_model_exclude_unset=True)
async def get_agent_messages(
    workspace_id: uuid.UUID,
    session_id: str,
    db: SessionDep,
    current_user: CurrentUser,
    before: int | None = Query(default=None, ge=1),
) -> dict:
    """Read native or migrated history without starting a model turn."""
    headers = await _prepare(workspace_id, session_id, db, current_user)
    return await _request(
        workspace_id, session_id, headers, "GET", params={"before": before} if before else {}
    )


@router.post("/turns", response_model=AgentTurnResponse, status_code=202)
async def send_agent_turn(
    workspace_id: uuid.UUID,
    session_id: str,
    command: AgentTurnCreate,
    http_request: Request,
    db: SessionDep,
    current_user: CurrentUser,
) -> dict:
    """Accept and broadcast a stable user turn before invoking Claude Code."""
    workspace = db.get(PaperWorkspace, workspace_id)
    if workspace is None or workspace.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Research workspace not found")
    if re.match(r"^[\s\ufeff]*/", command.text):
        raise HTTPException(
            status_code=400,
            detail={
                "code": "NATIVE_COMMAND_NOT_ALLOWED",
                "message": (
                    "This chat accepts ordinary text messages; native commands are not supported."
                ),
                "retryable": False,
            },
        )
    _check_layout_source(workspace, command.layout_source_version_id)
    _turn_provider(workspace, db, current_user)
    headers = await _prepare(workspace_id, session_id, db, current_user)
    provider = _turn_provider(workspace, db, current_user, refresh=True)
    # The active source can change while the container is being prepared.
    _check_layout_source(workspace, command.layout_source_version_id)
    if workspace.mode == "autodesign":
        from app.services.autodesign_service import ensure_session_editable

        ensure_session_editable(db, current_user, workspace_id)
    result = await _request(
        workspace_id,
        session_id,
        headers,
        "POST",
        "/turns",
        json={
            **command.model_dump(mode="json", exclude_none=True),
            "expected_profile_id": _runtime_configuration_id(
                workspace, provider, http_request.headers.get("accept-language")
            ),
        },
    )
    return result


@router.post("/cancel")
async def cancel_agent_turn(
    workspace_id: uuid.UUID,
    session_id: str,
    command: AgentCancelRequest,
    db: SessionDep,
    current_user: CurrentUser,
) -> dict:
    """Intentional cancellation is a normal terminal state rather than API 499."""
    headers = await _prepare(workspace_id, session_id, db, current_user)
    result = await _request(
        workspace_id, session_id, headers, "POST", "/cancel", json=command.model_dump(mode="json")
    )
    if result.get("cancelled") is True:
        await asyncio.to_thread(
            runtime_health.record_runtime_chat_control,
            str(workspace_id),
            json.dumps(
                {"type": "chat.abort", "sessionId": session_id, "turnId": str(command.turn_id)}
            ),
        )
    return result


@router.get("/turns/{turn_id}", response_model=AgentTurnSnapshot)
async def get_agent_turn(
    workspace_id: uuid.UUID,
    session_id: str,
    turn_id: uuid.UUID,
    db: SessionDep,
    current_user: CurrentUser,
) -> dict:
    """Restore only an authorized sender's exact persisted turn outcome."""
    headers = await _prepare(workspace_id, session_id, db, current_user)
    return await _request(workspace_id, session_id, headers, "GET", f"/turns/{turn_id}")


@router.post("/interactions/{interaction_id}")
async def answer_agent_interaction(
    workspace_id: uuid.UUID,
    session_id: str,
    interaction_id: uuid.UUID,
    command: AgentInteractionAnswer,
    db: SessionDep,
    current_user: CurrentUser,
) -> dict:
    """Answer a persisted question exactly once, from any authorized viewer."""
    headers = await _prepare(workspace_id, session_id, db, current_user)
    return await _request(
        workspace_id,
        session_id,
        headers,
        "POST",
        f"/interactions/{interaction_id}",
        json=command.model_dump(mode="json", exclude_none=True),
    )


@router.get("/events")
async def agent_events(
    workspace_id: uuid.UUID,
    session_id: str,
    db: SessionDep,
    current_user: CurrentUser,
    request: Request,
    after: int | None = Query(default=None, ge=0),
) -> StreamingResponse:
    """Subscribe while idle and replay a durable cursor across successive turns."""
    headers = await _prepare(workspace_id, session_id, db, current_user)
    # Authorization is complete; an idle SSE reader must not pin a database
    # transaction or connection for the lifetime of its browser tab.
    db.close()
    if after is None and request.headers.get("last-event-id", "").isdigit():
        after = int(request.headers["last-event-id"])

    async def stream() -> AsyncIterator[str]:
        # No read timeout: the private service emits heartbeats while the SDK
        # waits on a slow upstream. Disconnecting this reader never stops it.
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(None, connect=5), trust_env=False
        ) as client:
            async with client.stream(
                "GET",
                _runtime_upstream_url(workspace_id, f"sessions/{session_id}/events"),
                headers=headers,
                params={"after": after} if after is not None else {},
            ) as upstream:
                upstream.raise_for_status()
                async for chunk in upstream.aiter_text():
                    yield chunk

    return sse_response(stream())
