"""Asynchronous layout adaptation over immutable manuscript snapshots."""

from __future__ import annotations

import asyncio
import hashlib
import json
import uuid
from datetime import UTC, datetime
from pathlib import PurePosixPath

import httpx
from fastapi import HTTPException, Request
from sqlmodel import Session, select

from app import models
from app.core.db import engine
from app.core.redis import get_async_redis
from app.schemas.paper import PaperRuntimeSessionCreate
from app.schemas.paper_layout import (
    LayoutConfirmation,
    LayoutIssue,
    LayoutJob,
    LayoutJobCreate,
    LayoutPlan,
)
from app.services import paper_rendering, paper_service, paper_templates
from app.services.paper_workspace_runtime import paper_workspace_runtime_token
from app.services.runtime_presentation import browser_language

_TTL = 7 * 24 * 3600
_LEASE = 45
_TERMINAL = {"ready", "needs_review", "failed", "cancelled", "interrupted"}
_TASKS: dict[str, asyncio.Task] = {}


def command_identity(
    source_id: uuid.UUID, source_hash: str, paths: list[str], adaptation: str = "model"
) -> str:
    """Hash an exact source and ordered input set for command deduplication."""
    material = [str(source_id), source_hash, paths]
    if adaptation != "model":
        material.append(adaptation)
    return hashlib.sha256(json.dumps(material, ensure_ascii=False).encode()).hexdigest()


def parse_plan(text: str) -> LayoutPlan:
    """Accept one schema-valid JSON object, optionally in one Markdown fence."""
    value = text.strip()
    if value.startswith("```json") and value.endswith("```"):
        value = value[7:-3].strip()
    return LayoutPlan.model_validate(json.loads(value))


def _key(job_id) -> str:
    return f"paper:layout:job:{job_id}"


def _lock(workspace_id) -> str:
    return f"paper:layout:workspace:{workspace_id}"


def _latest(source_id, paths) -> str:
    return f"paper:layout:latest:{command_identity(source_id, '', paths)}"


def _now() -> str:
    return datetime.now(UTC).isoformat()


async def _write(redis, job: LayoutJob, owner: str, identity: str) -> None:
    if job.state not in _TERMINAL and await redis.get(_lock(job.workspace_id)) != str(job.id):
        raise asyncio.CancelledError
    job.updated_at = _now()
    job.version += 1
    await redis.set(
        _key(job.id),
        json.dumps({"owner": owner, "identity": identity, "job": job.model_dump(mode="json")}),
        ex=_TTL,
    )


async def _read(redis, job_id) -> dict | None:
    value = await redis.get(_key(job_id))
    return json.loads(value) if value else None


async def read_job(db, user, job_id) -> LayoutJob:
    """Authorize a job and report a lost worker as interrupted without starting one."""
    redis = await get_async_redis()
    record = await _read(redis, job_id)
    if not record or record["owner"] != str(user.id):
        raise HTTPException(status_code=404, detail="Layout job not found")
    job = LayoutJob.model_validate(record["job"])
    if db is not None:
        paper_service._owned_source_version(db, user.id, job.source_version_id)
    if job.state not in _TERMINAL and await redis.get(_lock(job.workspace_id)) != str(job.id):
        # A worker publishes its terminal snapshot before releasing the lease.
        # Read again after observing the release to avoid overwriting completion
        # with an interruption inferred from an earlier snapshot.
        latest = await _read(redis, job_id)
        if latest:
            current = LayoutJob.model_validate(latest["job"])
            if current.version > job.version or current.state in _TERMINAL:
                return current
        job.state = "interrupted"
        job.error = {
            "code": "WORKER_INTERRUPTED",
            "message": "Layout work was interrupted. Retry explicitly; your source is unchanged.",
        }
        await _write(redis, job, record["owner"], record["identity"])
    return job


async def latest_job(db, user, source_id, paths) -> LayoutJob | None:
    """Read the most recent job for exactly these owned ordered source inputs."""
    workspace, source = paper_service._owned_source_version(db, user.id, source_id)
    selected = paper_rendering._entries_for_source(
        paper_service._source_entries(source), None, paths, workspace.proposal_entry_path
    )
    redis = await get_async_redis()
    identity = await redis.get(_latest(source.id, selected))
    return await read_job(db, user, identity) if identity else None


def _binding(db, workspace, user):
    """Revalidate the configured provider, including revocation and model removal."""
    from app.services import knowledge_service

    provider = (
        db.get(models.LLMProvider, workspace.analysis_provider_id)
        if workspace.analysis_provider_id
        else None
    )
    if provider is None or not workspace.analysis_model_name:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "MODEL_NOT_CONFIGURED",
                "message": "Configure the research model before AI typesetting",
            },
        )
    knowledge_service.validate_parser_binding(provider, user.id, workspace.analysis_model_name)
    return provider


async def create_job(
    db, user, source_id, body: LayoutJobCreate, *, language: str = "", access_token: str = ""
) -> LayoutJob:
    """Accept one explicit job before starting model I/O; duplicate IDs never replay."""
    workspace, source = paper_service._owned_source_version(db, user.id, source_id)
    if (
        source.content_hash != body.expected_source_hash
        or workspace.active_source_version_id != source.id
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "SOURCE_CHANGED",
                "message": "Source changed; reopen final review before typesetting",
            },
        )
    entries = paper_service._source_entries(source)
    paths = paper_rendering._entries_for_source(
        entries, None, body.entry_paths, workspace.proposal_entry_path
    )
    if any(PurePosixPath(path).suffix.lower() == ".typ" for path in paths):
        raise HTTPException(
            status_code=422, detail="Native Typst keeps its own layout; use compile and preview"
        )
    if body.adaptation == "model":
        _binding(db, workspace, user)
    identity = command_identity(source.id, source.content_hash, paths, body.adaptation)
    redis = await get_async_redis()
    prior = await _read(redis, body.job_id)
    if prior:
        if prior["owner"] != str(user.id) or prior["identity"] != identity:
            raise HTTPException(
                status_code=409, detail="Layout job ID already belongs to a different command"
            )
        return await read_job(db, user, body.job_id)
    if not await redis.set(_lock(workspace.id), str(body.job_id), nx=True, ex=_LEASE):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "WORKSPACE_BUSY",
                "message": "Another typesetting task is running in this workspace",
            },
        )
    job = LayoutJob(
        id=body.job_id,
        workspace_id=workspace.id,
        source_version_id=source.id,
        source_hash=source.content_hash,
        entry_paths=paths,
        adaptation=body.adaptation,
        updated_at=_now(),
    )
    previous_id = await redis.get(_latest(source.id, paths))
    previous_record = await _read(redis, previous_id) if previous_id else None
    if previous_record and previous_record["owner"] == str(user.id):
        previous = LayoutJob.model_validate(previous_record["job"])
        candidate = previous.result
        if (
            previous.state in {"ready", "needs_review"}
            and previous.adaptation == body.adaptation
            and previous.source_hash == source.content_hash
            and previous.plan is not None
            and candidate is not None
            and candidate.status == "ready"
            and candidate.build_id
            == paper_rendering._expected_build_id(source, paths, previous.plan.model_dump())
        ):
            job.state, job.plan, job.result = previous.state, previous.plan, candidate
            job.issues, job.confirmed = previous.issues, previous.confirmed
    record = json.dumps(
        {"owner": str(user.id), "identity": identity, "job": job.model_dump(mode="json")}
    )
    if not await redis.set(_key(job.id), record, nx=True, ex=_TTL):
        await _release(redis, job)
        prior = await _read(redis, job.id)
        if not prior or prior["identity"] != identity or prior["owner"] != str(user.id):
            raise HTTPException(status_code=409, detail="Layout command identity changed")
        return await read_job(db, user, job.id)
    await redis.set(_latest(source.id, paths), str(job.id), ex=_TTL)
    if job.state in _TERMINAL:
        await _release(redis, job)
        return job
    task = asyncio.create_task(_run(job, user.id, identity, language, access_token))
    _TASKS[str(job.id)] = task
    task.add_done_callback(lambda _task: _TASKS.pop(str(job.id), None))
    return job


async def _release(redis, job):
    await redis.eval(
        "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0",
        1,
        _lock(job.workspace_id),
        str(job.id),
    )


async def _plan(job, profile_id, context):
    from app.api.llm4ad.paper_runtime import _runtime_upstream_url

    async with httpx.AsyncClient(timeout=httpx.Timeout(150, connect=10), trust_env=False) as client:
        response = await client.post(
            _runtime_upstream_url(job.workspace_id, f"internal/layout/{job.id}/plan"),
            headers={"x-llm4ad-runtime-token": paper_workspace_runtime_token(job.workspace_id)},
            json={
                "expected_profile_id": profile_id,
                "context": context,
                "plan_schema": LayoutPlan.model_json_schema(),
            },
        )
    if not response.is_success:
        # Never echo a raw provider response, request, endpoint or credential.
        raise HTTPException(
            status_code=response.status_code,
            detail={
                "code": (
                    "MODEL_TIMEOUT"
                    if response.status_code == 504
                    else "WORKSPACE_BUSY" if response.status_code == 409 else "MODEL_UNAVAILABLE"
                ),
                "message": (
                    "The layout model did not respond in time"
                    if response.status_code == 504
                    else "Layout model is unavailable or workspace is busy. Retry after the current activity finishes."
                ),
            },
        )
    return parse_plan(response.json()["text"])


async def _cancel_native(job):
    if job.adaptation != "model":
        return
    from app.api.llm4ad.paper_runtime import _runtime_upstream_url

    try:
        async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
            await client.delete(
                _runtime_upstream_url(job.workspace_id, f"internal/layout/{job.id}"),
                headers={"x-llm4ad-runtime-token": paper_workspace_runtime_token(job.workspace_id)},
            )
    except httpx.HTTPError:
        pass


async def _ensure_layout_channel(workspace, profile_id, db, user, access_token, language):
    """Reuse a verified existing channel before requesting normal guarded setup."""
    from app.api.llm4ad.paper_runtime import _runtime_upstream_url, create_runtime_session

    async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
        try:
            response = await client.get(
                _runtime_upstream_url(workspace.id, f"sessions/{workspace.id.hex}-workflow"),
                headers={"x-llm4ad-runtime-token": paper_workspace_runtime_token(workspace.id)},
            )
            snapshot = response.json() if response.is_success else {}
            configuration = snapshot.get("runtime_configuration") or {}
            if configuration.get("profile_id") == profile_id and not configuration.get(
                "reservation_id"
            ):
                return
        except (httpx.HTTPError, ValueError):
            pass
    request = Request({"type": "http", "headers": [(b"accept-language", language.encode())]})
    await create_runtime_session(
        workspace.id,
        PaperRuntimeSessionCreate(workflow_stage="final_review", auto_workflow=True),
        db,
        user,
        access_token,
        request,
    )


def _compile(job, user_id, plan, on_phase=None):
    with Session(engine) as db:
        user = db.get(models.User, user_id)
        return paper_rendering.render_source_version(
            db,
            user,
            job.source_version_id,
            entry_paths=job.entry_paths,
            expected_source_hash=job.source_hash,
            layout_plan=plan.model_dump(),
            register_export=False,
            on_phase=on_phase,
        )


async def _run(job: LayoutJob, user_id, identity: str, language: str, access_token: str):
    """Plan and validate immutable outputs while renewing one bounded worker lease."""
    redis = await get_async_redis()
    owner = str(user_id)
    current_task = asyncio.current_task()

    async def heartbeat():
        while True:
            await asyncio.sleep(1)
            if await redis.get(f"{_key(job.id)}:cancel"):
                current_task.cancel()
                return
            renewed = await redis.eval(
                "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('expire',KEYS[1],ARGV[2]) end return 0",
                1,
                _lock(job.workspace_id),
                str(job.id),
                _LEASE,
            )
            if not renewed:
                current_task.cancel()
                return

    lease = asyncio.create_task(heartbeat())
    try:
        from app.services.paper_document import document_layout_context, normalize_layout_plan

        with Session(engine) as db:
            user = db.get(models.User, user_id)
            workspace, source = paper_service._owned_source_version(
                db, user_id, job.source_version_id
            )
            profile_id = None
            if job.adaptation == "model":
                from app.api.llm4ad.paper_runtime import _runtime_configuration_id

                provider = _binding(db, workspace, user)
                profile_id = _runtime_configuration_id(workspace, provider, language)
            preferred_language = (workspace.conversation_preferences or {}).get(
                "reply_language", "auto"
            )
            rationale_language = (
                browser_language(language) or "en"
                if preferred_language == "auto"
                else preferred_language
            )
            entries = paper_service._source_entries(source)
            if (
                workspace.active_source_version_id != source.id
                or source.content_hash != job.source_hash
            ):
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "SOURCE_CHANGED",
                        "message": "Source changed before layout started",
                    },
                )
            job.state = "planning" if job.adaptation == "model" else "compiling"
            await _write(redis, job, owner, identity)
            if job.adaptation == "model":
                await _ensure_layout_channel(
                    workspace, profile_id, db, user, access_token, language
                )
        resolved = paper_templates.resolve_template(
            dict(entries), legacy=PurePosixPath(job.entry_paths[0]).suffix == ".typ"
        )
        if resolved.legacy:
            raise HTTPException(
                status_code=422,
                detail="Native Typst keeps its own layout. Use its existing compile and preview action.",
            )
        context = (
            {
                "rationale_language": rationale_language,
                "template": paper_templates.layout_context(resolved, dict(entries)),
                "document": await asyncio.to_thread(
                    document_layout_context, entries, job.entry_paths
                ),
            }
            if job.adaptation == "model"
            else {}
        )
        loop = asyncio.get_running_loop()
        for attempt in range(1, 4 if job.adaptation == "model" else 2):
            job.attempt = attempt
            job.state = (
                ("planning" if attempt == 1 else "repairing")
                if job.adaptation == "model"
                else "compiling"
            )
            await _write(redis, job, owner, identity)
            try:
                if job.adaptation == "model":
                    plan = await _plan(job, profile_id, context)
                else:
                    rationale = (
                        "使用已保存的模板和受校验的兼容规则生成并检查全文。未调用模型，研究正文保持不变。"
                        if str(rationale_language).lower().startswith("zh")
                        else "Compile and check the saved template using validated compatibility rules. No model was called and manuscript content is unchanged."
                    )
                    plan = LayoutPlan.model_validate(
                        {**normalize_layout_plan(None), "rationale": rationale}
                    )
            except (ValueError, KeyError) as exc:
                if attempt == 3:
                    raise ValueError(
                        "The model returned an invalid layout plan after bounded retries"
                    ) from exc
                context["repair"] = {
                    "code": "INVALID_PLAN",
                    "message": "Return only the supplied JSON schema; no code or extra fields.",
                }
                continue
            job.plan = plan
            job.state = "compiling"
            await _write(redis, job, owner, identity)

            async def checking():
                if job.state == "compiling":
                    job.state = "checking"
                    await _write(redis, job, owner, identity)

            def on_phase(phase):
                if phase == "checking" and not current_task.done():
                    asyncio.run_coroutine_threadsafe(checking(), loop).result(timeout=10)

            job.result = await asyncio.to_thread(_compile, job, user_id, plan, on_phase)
            validation = getattr(job.result, "validation", None)
            check = (
                validation.model_dump() if hasattr(validation, "model_dump") else validation or {}
            )
            job.issues = [
                LayoutIssue(
                    code=item.get("code", "LAYOUT_CHECK"),
                    message=item["message"],
                    severity=item.get("severity", "warning"),
                    page=item.get("page"),
                )
                for item in check.get("checks", [])
            ]
            if job.result.status == "ready" and check.get("status") == "passed":
                job.state = "ready"
                break
            if job.result.status == "ready" and check.get("status") == "needs_review":
                job.state = "needs_review"
                break
            if not job.issues:
                job.issues = [
                    LayoutIssue(code="COMPILE_DIAGNOSTIC", message=d.message, severity=d.severity)
                    for d in job.result.diagnostics
                ]
            context["previous_plan"] = plan.model_dump()
            context["repair"] = {"issues": [item.model_dump() for item in job.issues][:30]}
            job.state = "needs_review" if job.result.pdf_url else "failed"
        if await redis.get(_lock(job.workspace_id)) != str(job.id):
            raise asyncio.CancelledError
        await _write(redis, job, owner, identity)
    except asyncio.CancelledError:
        await _cancel_native(job)
        job.state = "cancelled"
        await _write(redis, job, owner, identity)
    except Exception as exc:
        job.state = "failed"
        detail = exc.detail if isinstance(exc, HTTPException) else None
        code = (
            detail.get("code", "LAYOUT_UNAVAILABLE")
            if isinstance(detail, dict)
            else (
                "WORKSPACE_BUSY"
                if isinstance(exc, HTTPException) and exc.status_code == 409
                else "LAYOUT_UNAVAILABLE"
            )
        )
        job.error = {
            "code": code,
            "message": (
                str(detail.get("message", "Typesetting could not finish"))
                if isinstance(detail, dict)
                else (
                    str(detail)
                    if isinstance(exc, HTTPException)
                    else "Typesetting could not finish. The manuscript and previous PDF are preserved; retry this task."
                )
            ),
        }
        await _write(redis, job, owner, identity)
    finally:
        lease.cancel()
        await asyncio.gather(lease, return_exceptions=True)
        await _release(redis, job)


async def cancel_job(db, user, job_id):
    """Cancel only an owned running job, without changing accepted manuscripts."""
    job = await read_job(db, user, job_id)
    if job.state not in _TERMINAL:
        redis = await get_async_redis()
        await redis.set(f"{_key(job.id)}:cancel", "1", ex=_TTL)
        await _cancel_native(job)
    return job


async def confirm_job(db, user, job_id, body: LayoutConfirmation):
    """Record an explicit confirmation only after source and complete checks match."""
    job = await read_job(db, user, job_id)
    workspace, source = paper_service._owned_source_version(db, user.id, job.source_version_id)
    workspace = db.exec(
        select(models.PaperWorkspace)
        .where(models.PaperWorkspace.id == workspace.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).one()
    result = job.result
    validation = getattr(result, "validation", None) if result else None
    check = validation.model_dump() if hasattr(validation, "model_dump") else validation or {}
    if (
        workspace.active_source_version_id != source.id
        or source.content_hash != body.expected_source_hash
        or source.content_hash != job.source_hash
        or job.state not in {"ready", "needs_review"}
        or result is None
        or result.build_id != body.build_id
        or result.build_id
        != paper_rendering._expected_build_id(
            source, job.entry_paths, job.plan.model_dump() if job.plan else result.layout_plan
        )
        or result.status != "ready"
        or check.get("status") not in {"passed", "needs_review"}
        or any(item.get("severity") == "error" for item in check.get("checks", []))
        or check.get("checked_pages", 0) != check.get("page_count", 0)
        or check.get("page_count", 0) < 1
        or (check.get("status") == "needs_review" and not body.acknowledge_warnings)
    ):
        raise HTTPException(
            status_code=409,
            detail="Source or checked layout changed; review the current PDF before confirming",
        )
    storage = paper_service._storage()
    prefix = f"{paper_rendering._render_prefix(user.id, workspace.id, source)}/{body.build_id}"
    stored = paper_rendering._stored_render(storage, prefix)
    if stored is None or stored.model_dump() != result.model_dump():
        raise HTTPException(
            status_code=409, detail="Checked PDF artifact changed; generate and review a new build"
        )
    paper_rendering._register_export(db, workspace, source, prefix)
    result.confirmation_required = True
    result.confirmed = True
    storage.upload(
        f"{prefix}/manifest.json",
        result.model_dump_json().encode(),
        content_type="application/json",
    )
    paper_rendering._remember_render(
        storage,
        paper_rendering._render_prefix(user.id, workspace.id, source),
        job.entry_paths,
        result,
    )
    job.confirmed = True
    redis = await get_async_redis()
    record = await _read(redis, job.id)
    await _write(redis, job, str(user.id), record["identity"])
    return job


async def job_events(_db, user, job_id, after: int = 0):
    """Replay the latest version and subsequent snapshots; disconnect never cancels."""
    last = after
    heartbeat = 0
    while True:
        job = await read_job(None, user, job_id)
        if job.version > last:
            yield f"id: {job.version}\nevent: layout\ndata: {job.model_dump_json()}\n\n"
            last = job.version
        if job.state in _TERMINAL:
            yield "event: done\ndata: {}\n\n"
            return
        heartbeat += 1
        if heartbeat % 10 == 0:
            yield ": keepalive\n\n"
        await asyncio.sleep(1)
