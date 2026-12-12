"""Private HTTP/SSE service for the workspace's official Claude executor."""

from __future__ import annotations

import asyncio
import hmac
import os
import re
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from agent_bridge_errors import (
    AgentExecutionError,
    _profile_secrets,
    make_error_detail,
    redact_error_text,
)
from agent_bridge_history import (
    capture_native_turn_anchor,
    import_legacy_session,
    legacy_error_annotations,
    read_native_session,
    withdraw_native_turn,
)
from agent_bridge_input import NativeCommandNotAllowedError, ensure_plain_chat_text
from agent_bridge_store import (
    BridgeStore,
    BusyConversationError,
    ConfigurationInProgressError,
    HistoryRevisionMismatchError,
    InteractionValidationError,
)
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field


class SendTurn(BaseModel):
    """Idempotent send command accepted before starting the SDK."""

    turn_id: uuid.UUID
    text: str = Field(min_length=1, strict=True)
    replace_message_id: str | None = None
    expected_profile_id: str | None = None
    expected_history_revision: int | None = Field(default=None, ge=0, strict=True)
    layout_source_version_id: uuid.UUID | None = None


class CancelTurn(BaseModel):
    """Identify the exact turn to cancel, including requests racing startup."""

    turn_id: uuid.UUID


def _public_snapshot(snapshot: dict) -> dict:
    """Project browser snapshot fields without exposing private workspace coordination."""
    fields = {
        "session_id",
        "messages",
        "active_turn",
        "runtime_status",
        "interactions",
        "cursor",
        "history_revision",
        "has_more",
        "before",
        "legacy_draft",
    }
    return {key: value for key, value in snapshot.items() if key in fields}


def create_app(root: Path, token: str, executor_factory=None) -> FastAPI:
    """Build an independently testable, workspace-scoped bridge service.

    Args:
        root: Persistent mount containing source and native Claude history.
        token: Private service credential supplied only by the platform backend.
        executor_factory: Optional executor factory used by isolated tests.
    """
    store = BridgeStore(root / ".agent-bridge" / "state.sqlite3", secrets=(token,))
    tasks: dict[str, asyncio.Task] = {}
    executors: dict[str, object] = {}
    answers: dict[str, tuple[str, asyncio.Future]] = {}
    legacy_error_attempts: set[tuple[str, str | None]] = set()
    wake = asyncio.Event()

    def release_answers(turn_id: str):
        for owner, future in list(answers.values()):
            if owner == turn_id and not future.done():
                future.set_result(None)

    @asynccontextmanager
    async def lifespan(_app):
        store.recover()
        delivery = asyncio.create_task(deliver_notifications())
        yield
        delivery.cancel()
        pending = list(tasks.items())
        for turn_id, task in pending:
            release_answers(turn_id)
            task.cancel()
        await asyncio.gather(delivery, *(task for _, task in pending), return_exceptions=True)

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store = store

    def authorized(x_llm4ad_runtime_token: str | None = Header(default=None)):
        if (
            not token
            or not x_llm4ad_runtime_token
            or not hmac.compare_digest(token, x_llm4ad_runtime_token)
        ):
            raise HTTPException(status_code=401, detail="Invalid workspace credential")

    from agent_layout import register_layout_routes

    register_layout_routes(app, store, root, authorized)

    def ensure(session_id: str):
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,160}", session_id):
            raise HTTPException(status_code=422, detail="Invalid session ID")
        try:
            current = store.session(session_id)
        except KeyError:
            current = None
        if current is None or not current["imported"]:
            legacy = import_legacy_session(root, session_id)
            if legacy.get("warnings"):
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "HISTORY_IMPORT_INCOMPLETE",
                        "warnings": legacy["warnings"],
                    },
                )
            store.ensure_session(session_id, legacy)
        current = store.session(session_id)
        identity = (session_id, current["native_id"])
        if not current["legacy_errors_checked"] and identity not in legacy_error_attempts:
            legacy_error_attempts.add(identity)
            store.enrich_legacy_errors(
                session_id,
                lambda native_id, messages: legacy_error_annotations(root, native_id, messages),
            )

    @app.get("/health")
    async def health():
        return {"status": "ok", "runtime": "agent-bridge"}

    @app.put("/internal/runtime-profile", dependencies=[Depends(authorized)])
    async def configure(
        profile: dict, x_llm4ad_configuration_id: str | None = Header(default=None)
    ):
        session_id = profile.get("sessionId")
        if not isinstance(session_id, str):
            raise HTTPException(status_code=422, detail="A session is required")
        ensure(session_id)
        reservation = x_llm4ad_configuration_id or str(uuid.uuid4())
        completed = False
        try:
            if x_llm4ad_configuration_id is None:
                store.reserve_configuration(reservation)
            store.configure(session_id, profile, reservation_id=reservation)
            completed = True
        except ConfigurationInProgressError as exc:
            raise HTTPException(status_code=409, detail=exc.public_detail()) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            if x_llm4ad_configuration_id is None:
                store.release_configuration(reservation, completed=completed)
        return {"configured": True}

    @app.post(
        "/internal/runtime-profile/reservations/{reservation_id}",
        dependencies=[Depends(authorized)],
    )
    async def reserve_configuration(reservation_id: uuid.UUID):
        try:
            store.reserve_configuration(str(reservation_id))
        except ConfigurationInProgressError as exc:
            raise HTTPException(
                status_code=409,
                detail={**exc.public_detail(), "reservation_id": exc.reservation_id},
            ) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"reserved": True}

    @app.put(
        "/internal/runtime-profile/reservations/{reservation_id}",
        dependencies=[Depends(authorized)],
    )
    async def renew_configuration(reservation_id: uuid.UUID):
        if not store.renew_configuration(str(reservation_id)):
            raise HTTPException(
                status_code=409, detail="Workspace configuration reservation expired"
            )
        return {"renewed": True}

    @app.delete(
        "/internal/runtime-profile/reservations/{reservation_id}",
        dependencies=[Depends(authorized)],
    )
    async def release_configuration(reservation_id: uuid.UUID, completed: bool = False):
        store.release_configuration(str(reservation_id), completed=completed)
        return {"released": True}

    @app.get("/sessions/{session_id}", dependencies=[Depends(authorized)])
    async def snapshot(
        session_id: str,
        before: int | None = Query(default=None, ge=1),
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=100, ge=1, le=100),
    ):
        ensure(session_id)
        return store.snapshot(session_id, before=before, offset=offset, limit=limit)

    async def notify_end(profile: dict, event: dict) -> bool:
        url = profile.get("turnEndUrl")
        if not url:
            return True
        payload = {
            "workspace_id": profile["workspaceId"],
            "session_id": profile["sessionId"],
            "event": event,
        }
        async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
            for attempt in range(5):
                try:
                    response = await client.post(
                        url, json=payload, headers={"x-llm4ad-runtime-token": token}
                    )
                    response.raise_for_status()
                    return True
                except httpx.HTTPError:
                    await asyncio.sleep(min(2**attempt, 10))
        return False

    async def deliver_notifications():
        while True:
            for event in store.pending_notifications():
                turn = store.turn(event["turn_id"])
                profile = (
                    turn["execution_profile"]
                    if turn and turn["execution_profile"] is not None
                    else store.session(event["session_id"])["profile"]
                ) or {}
                if await notify_end(profile, event):
                    store.acknowledge_notification(event["seq"])
            await asyncio.sleep(2)

    async def execute(session_id: str, turn_id: str, text: str):
        turn = store.turn(turn_id)
        profile = turn["execution_profile"] or {}
        native_id = turn["native_id"]
        if turn["fresh_session"]:
            native_id = None
        if turn["resume_at"]:
            profile = {**profile, "resumeAt": turn["resume_at"]}
        config_dir = Path(
            profile.get("env", {}).get("CLAUDE_CONFIG_DIR")
            or os.environ.get("CLAUDE_CONFIG_DIR", str(root / ".cloudcli" / ".claude"))
        )
        anchor = None
        executor = None
        error = None
        error_detail = None
        error_message_ids = ()
        lease = None

        async def keep_active():
            async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
                while True:
                    await asyncio.sleep(30)
                    try:
                        await client.post(
                            profile["turnControlUrl"],
                            json={
                                "workspace_id": profile["workspaceId"],
                                "session_id": session_id,
                                "event": {"turn_id": turn_id, "active": True},
                            },
                            headers={"x-llm4ad-runtime-token": token},
                        )
                    except httpx.HTTPError:
                        continue

        async def emit(event: dict):
            store.append(session_id, turn_id, event)
            wake.set()

        async def interaction(tool_name: str, tool_input: dict, tool_use_id: str | None = None):
            interaction_id = str(uuid.uuid4())
            future = asyncio.get_running_loop().create_future()
            answers[interaction_id] = (turn_id, future)
            try:
                if not store.interaction(
                    session_id,
                    turn_id,
                    interaction_id,
                    {
                        "tool_name": tool_name,
                        "input": tool_input,
                        "tool_use_id": tool_use_id,
                    },
                ):
                    return None
                wake.set()
                return await future
            finally:
                answers.pop(interaction_id, None)
                if not future.done():
                    future.cancel()

        try:
            if native_id and not turn["resume_at"]:
                history = read_native_session(config_dir, native_id)
                # The CLI cannot resume an empty transcript after the first
                # turn was withdrawn. Inspect only the accepted native id.
                if not history["messages"] and not history.get("warnings"):
                    native_id = None
            anchor = capture_native_turn_anchor(
                config_dir, None if turn["resume_at"] else native_id
            )
            if store.turn(turn_id)["state"] != "cancelling":
                if profile.get("turnControlUrl"):
                    async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
                        response = await client.post(
                            profile["turnControlUrl"],
                            json={
                                "workspace_id": profile["workspaceId"],
                                "session_id": session_id,
                                "event": {"turn_id": turn_id},
                            },
                            headers={"x-llm4ad-runtime-token": token},
                        )
                        response.raise_for_status()
                    lease = asyncio.create_task(keep_active())
                factory = executor_factory
                if factory is None:
                    from agent_bridge_sdk import ClaudeExecutor

                    factory = ClaudeExecutor
                executor = factory(profile, emit, interaction)
                executors[turn_id] = executor
                if store.turn(turn_id)["state"] != "cancelling":
                    native_id = await executor.run(text, native_id) or native_id
                    if native_id:
                        store.append(
                            session_id, turn_id, {"type": "native_session", "session_id": native_id}
                        )
        except asyncio.CancelledError:
            if store.turn(turn_id)["state"] != "cancelling":
                error = (
                    "The agent runtime stopped. Saved work is retained; send a message to continue."
                )
                error_detail = make_error_detail(error, source="runtime")
        except Exception as exc:
            # SDK errors contain useful public diagnostics, but never expose a
            # runtime profile, token, or upstream request headers in events.
            secrets = (token, *_profile_secrets(profile))
            if isinstance(exc, AgentExecutionError):
                error_detail = {
                    **exc.detail,
                    "technical_detail": redact_error_text(
                        exc.detail.get("technical_detail", str(exc)), secrets
                    ),
                }
                error_message_ids = exc.message_ids
            else:
                error_detail = make_error_detail(
                    str(exc),
                    source="platform" if isinstance(exc, httpx.HTTPError) else "runtime",
                    http_status=(
                        exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
                    ),
                    secrets=secrets,
                )
            error = error_detail["technical_detail"]
        finally:
            release_answers(turn_id)
            if lease is not None:
                lease.cancel()
                await asyncio.gather(lease, return_exceptions=True)
            if executor is not None:
                try:
                    await asyncio.wait_for(executor.close(), timeout=10)
                except (Exception, asyncio.CancelledError):
                    error = (
                        error or "The agent process did not close cleanly; saved work is retained."
                    )
                    if error_detail is None:
                        error_detail = make_error_detail(
                            error, source="runtime", secrets=(token, *_profile_secrets(profile))
                        )
            turn = store.turn(turn_id)
            if turn["state"] == "cancelling" and not turn["meaningful"]:
                current_native = store.session(session_id)["native_id"] or native_id
                if (turn["resume_at"] or turn["fresh_session"]) and current_native == turn[
                    "native_id"
                ]:
                    # The accepted fork/fresh plan never reached a new native
                    # identity. The original transcript is not this attempt's.
                    current_native = None
                if current_native and not withdraw_native_turn(
                    config_dir, current_native, text, anchor=anchor
                ):
                    store.retain_turn(turn_id)
            store.finish(
                session_id,
                turn_id,
                error=error,
                error_detail=error_detail,
                error_message_ids=error_message_ids,
            )
            executors.pop(turn_id, None)
            wake.set()

    @app.post(
        "/sessions/{session_id}/turns",
        dependencies=[Depends(authorized)],
        status_code=202,
    )
    async def send(session_id: str, command: SendTurn):
        try:
            ensure_plain_chat_text(command.text)
        except NativeCommandNotAllowedError as exc:
            raise HTTPException(status_code=400, detail=exc.public_detail()) from exc
        ensure(session_id)
        if not store.session(session_id)["profile"]:
            raise HTTPException(
                status_code=409, detail="Configure the workspace model before sending"
            )
        if not command.text.strip():
            raise HTTPException(status_code=422, detail="A message is required")
        try:
            turn, created = store.accept(
                session_id,
                str(command.turn_id),
                command.text,
                command.replace_message_id,
                expected_profile_id=command.expected_profile_id,
                expected_history_revision=command.expected_history_revision,
                layout_source_version_id=command.layout_source_version_id,
            )
        except HistoryRevisionMismatchError as exc:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "HISTORY_REVISION_MISMATCH",
                    "message": str(exc),
                    "retryable": False,
                },
            ) from exc
        except ConfigurationInProgressError as exc:
            raise HTTPException(status_code=409, detail=exc.public_detail()) from exc
        except BusyConversationError as exc:
            raise HTTPException(
                status_code=409, detail={"code": "RUN_IN_PROGRESS", "message": str(exc)}
            ) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if created:
            task = asyncio.create_task(execute(session_id, str(command.turn_id), command.text))
            tasks[str(command.turn_id)] = task
            task.add_done_callback(lambda _task: tasks.pop(str(command.turn_id), None))
            wake.set()
        return {
            "turn_id": str(command.turn_id),
            "state": turn["state"],
            "created": created,
        }

    @app.get("/sessions/{session_id}/turns/{turn_id}", dependencies=[Depends(authorized)])
    async def turn_status(session_id: str, turn_id: uuid.UUID):
        ensure(session_id)
        turn = store.turn(str(turn_id))
        if turn is None or turn["session_id"] != session_id:
            raise HTTPException(status_code=404, detail="Agent turn not found")
        return {
            "turn_id": str(turn_id),
            "state": turn["state"],
            "withdrawn": bool(turn["withdrawn"]),
            "withdrawn_text": turn["text"] if turn["withdrawn"] else None,
        }

    @app.get(
        "/internal/finalization/sessions/{session_id}/approval-evidence",
        dependencies=[Depends(authorized)],
    )
    async def finalization_approval_evidence(session_id: str):
        """Verify native author permissions without relying on the visible history page."""
        return store.approval_evidence(session_id, "mcp__llm4ad_stage__confirm_final_document")

    @app.post("/sessions/{session_id}/cancel", dependencies=[Depends(authorized)])
    async def cancel(session_id: str, command: CancelTurn):
        ensure(session_id)
        turn_id = str(command.turn_id)
        cancelled = store.cancel(session_id, turn_id)
        wake.set()
        if cancelled:
            release_answers(turn_id)
            profile = store.turn(turn_id)["execution_profile"] or {}
            if profile.get("turnControlUrl"):
                try:
                    async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
                        await client.post(
                            profile["turnControlUrl"],
                            json={
                                "workspace_id": profile["workspaceId"],
                                "session_id": session_id,
                                "event": {"turn_id": turn_id, "cancelled": True},
                            },
                            headers={"x-llm4ad-runtime-token": token},
                        )
                except httpx.HTTPError:
                    pass
            executor = executors.get(turn_id)
            if executor is not None:
                try:
                    await asyncio.wait_for(executor.interrupt(), timeout=10)
                    await asyncio.wait_for(executor.close(), timeout=12)
                except (Exception, asyncio.CancelledError):
                    task = tasks.get(turn_id)
                    if task and not task.done():
                        task.cancel()
        return {"cancelled": cancelled, "turn_id": turn_id}

    @app.post(
        "/sessions/{session_id}/interactions/{interaction_id}",
        dependencies=[Depends(authorized)],
    )
    async def answer(session_id: str, interaction_id: str, payload: dict):
        ensure(session_id)
        try:
            answered = store.answer(session_id, interaction_id, payload)
        except InteractionValidationError as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "INVALID_INTERACTION_ANSWER",
                    "message": str(exc),
                    "retryable": False,
                },
            ) from exc
        if not answered:
            raise HTTPException(
                status_code=409,
                detail="This question has already been answered or cancelled",
            )
        pending = answers.get(interaction_id)
        if pending and not pending[1].done():
            pending[1].set_result(store.answer_for_sdk(session_id, interaction_id))
        wake.set()
        return {"answered": True}

    @app.get("/sessions/{session_id}/events", dependencies=[Depends(authorized)])
    async def events(session_id: str, after: int | None = Query(default=None, ge=0)):
        import json

        ensure(session_id)

        async def stream():
            cursor = after
            current = _public_snapshot(store.snapshot(session_id))
            if cursor is None or cursor > current["cursor"]:
                cursor = current["cursor"]
                yield f"id: {cursor}\nevent: snapshot\ndata: {json.dumps(current, ensure_ascii=False)}\n\n"
            else:
                yield "event: connected\ndata: {}\n\n"
            while True:
                wake.clear()
                pending = store.events(session_id, cursor)
                for event in pending:
                    cursor = event["seq"]
                    yield f"id: {cursor}\nevent: agent\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
                if pending:
                    continue
                try:
                    await asyncio.wait_for(wake.wait(), timeout=15)
                except TimeoutError:
                    yield ": heartbeat\n\n"

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    return app


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        create_app(Path("/workspace"), os.environ["LLM4AD_RUNTIME_TOKEN"]),
        host="0.0.0.0",
        port=3001,
        access_log=False,
    )
