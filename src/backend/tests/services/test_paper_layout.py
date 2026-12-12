"""Isolated final-stage plan, idempotency, and confirmation regressions."""

import asyncio
import json
import uuid
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.schemas.paper_layout import LayoutPlan
from app.services.paper_layout import _run as run_layout_job


def test_model_cannot_return_executable_or_manuscript_fields():
    """Reject arbitrary template code and proposed content replacement."""
    for field in ("adapter", "body", "entry_paths", "tools", "source"):
        with pytest.raises(ValidationError):
            LayoutPlan.model_validate(
                {"rationale": "Preserve authored numbering", field: "untrusted"}
            )


def test_layout_plan_retains_finite_readable_limits():
    """A response cannot disable pagination or request microscopic body text."""
    for value in ({"body_font_size": 0.1}, {"leading_em": float("nan")}, {"break_tables": False}):
        with pytest.raises(ValidationError):
            LayoutPlan.model_validate({"rationale": "Readability", **value})


def test_job_command_identity_is_exact():
    """Different source order or hash must not reuse one idempotency key."""
    from app.services.paper_layout import command_identity

    source = uuid.uuid4()
    assert command_identity(source, "abc", ["a.md", "b.md"]) != command_identity(
        source, "abc", ["b.md", "a.md"]
    )
    assert command_identity(source, "abc", ["a.md"]) != command_identity(source, "def", ["a.md"])
    assert command_identity(source, "abc", ["a.md"], "template") != command_identity(
        source, "abc", ["a.md"], "model"
    )


def test_model_answer_must_be_one_schema_valid_json_object():
    """Tool-free model prose or unknown fields cannot become a layout plan."""
    from app.services.paper_layout import parse_plan

    assert (
        parse_plan(
            '```json\n{"rationale":"Preserve original numbered headings"}\n```'
        ).heading_numbering
        == "preserve"
    )
    for value in ('{"rationale":"ok","adapter":"#show: []"}', "Looks fine", "{} trailing"):
        with pytest.raises((ValidationError, ValueError)):
            parse_plan(value)


class MemoryRedis:
    """Exercise job ownership and lease decisions without a shared Redis service."""

    def __init__(self):
        self.values = {}

    async def get(self, key):
        return self.values.get(key)

    async def set(self, key, value, *, nx=False, ex=None):
        if nx and key in self.values:
            return None
        self.values[key] = value
        return True

    async def eval(self, script, _count, key, expected, *_args):
        if self.values.get(key) != expected:
            return 0
        if "'del'" in script:
            del self.values[key]
        return 1


@pytest.mark.asyncio
async def test_explicit_saved_template_job_never_uses_model_or_research_runtime(jobs, monkeypatch):
    """An explicit template check remains useful while the model service is unavailable."""
    from app.schemas.paper_layout import LayoutJobCreate
    from app.schemas.paper_rendering import PaperRenderResponse

    service, _redis, user, workspace, source, _calls, _gate = jobs
    workspace.conversation_preferences = {}

    class ReadSession:
        def __init__(self, _engine):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def get(self, _model, _id):
            return user

    def no_binding(*_args):
        pytest.fail("A saved-template job requested model credentials")

    async def no_model(*_args):
        pytest.fail("A saved-template job attempted a model or runtime request")

    def compile_snapshot(_job, _user_id, plan, on_phase):
        on_phase("checking")
        return PaperRenderResponse(
            status="ready",
            source_version_id=source.id,
            source_hash=source.content_hash,
            entry_path="proposal.md",
            entry_paths=["proposal.md"],
            build_id="b" * 64,
            expected_build_id="b" * 64,
            is_current_build=True,
            confirmation_required=True,
            confirmed=False,
            pdf_url="/owned-preview.pdf",
            layout_plan=plan.model_dump(),
            validation={"status": "passed", "page_count": 3, "checked_pages": 3},
        )

    monkeypatch.setattr(service, "_run", run_layout_job)
    monkeypatch.setattr(service, "Session", ReadSession)
    monkeypatch.setattr(service, "_binding", no_binding)
    monkeypatch.setattr(service, "_ensure_layout_channel", no_model)
    monkeypatch.setattr(service, "_plan", no_model)
    monkeypatch.setattr(service, "_compile", compile_snapshot)
    body = LayoutJobCreate(
        job_id=uuid.uuid4(),
        expected_source_hash=source.content_hash,
        entry_paths=["proposal.md"],
        adaptation="template",
    )
    job = await service.create_job(None, user, source.id, body, language="zh-CN")
    await asyncio.wait_for(service._TASKS[str(job.id)], 3)
    settled = await service.read_job(None, user, job.id)
    assert settled.state == "ready" and settled.adaptation == "template"
    assert settled.attempt == 1 and "未调用模型" in settled.plan.rationale
    assert settled.result.validation.checked_pages == 3
    assert settled.confirmed is False and settled.result.confirmed is False


@pytest.fixture
def jobs(monkeypatch):
    """Provide one immutable source and hold background I/O outside the test."""
    from app.services import paper_layout as service

    redis = MemoryRedis()
    user = SimpleNamespace(id=uuid.uuid4())
    source = SimpleNamespace(id=uuid.uuid4(), content_hash="fixed-source-hash")
    workspace = SimpleNamespace(
        id=uuid.uuid4(), active_source_version_id=source.id, proposal_entry_path="proposal.md"
    )
    calls = []
    gate = asyncio.Event()

    async def get_redis():
        return redis

    async def run(job, *_args):
        calls.append(job.id)
        await gate.wait()

    monkeypatch.setattr(service, "get_async_redis", get_redis)
    monkeypatch.setattr(
        service.paper_service, "_owned_source_version", lambda *_args: (workspace, source)
    )
    monkeypatch.setattr(
        service.paper_service,
        "_source_entries",
        lambda *_args: [("proposal.md", b"# Original\nContent")],
    )
    monkeypatch.setattr(service, "_binding", lambda *_args: None)
    monkeypatch.setattr(service, "_run", run)
    return service, redis, user, workspace, source, calls, gate


@pytest.mark.asyncio
async def test_job_accepts_once_and_reads_never_replay_model(jobs):
    """One UUID/body remains one background task across duplicate POSTs and GETs."""
    from app.schemas.paper_layout import LayoutJobCreate

    service, _redis, user, _workspace, source, calls, gate = jobs
    command = LayoutJobCreate(
        job_id=uuid.uuid4(), expected_source_hash=source.content_hash, entry_paths=["proposal.md"]
    )
    first = await service.create_job(None, user, source.id, command)
    duplicate = await service.create_job(None, user, source.id, command)
    for _ in range(3):
        assert (await service.read_job(None, user, first.id)).id == first.id
    await asyncio.sleep(0)
    assert first.id == duplicate.id and calls == [first.id]
    gate.set()
    await asyncio.gather(*service._TASKS.values())


@pytest.mark.asyncio
async def test_wrong_owner_or_changed_command_cannot_reuse_job(jobs):
    """A guessed job UUID neither leaks its source nor changes the accepted command."""
    from fastapi import HTTPException

    from app.schemas.paper_layout import LayoutJobCreate

    service, _redis, user, _workspace, source, _calls, gate = jobs
    body = LayoutJobCreate(
        job_id=uuid.uuid4(), expected_source_hash=source.content_hash, entry_paths=["proposal.md"]
    )
    await service.create_job(None, user, source.id, body)
    with pytest.raises(HTTPException) as error:
        await service.read_job(None, SimpleNamespace(id=uuid.uuid4()), body.job_id)
    assert error.value.status_code == 404
    source.content_hash = "different-hash"
    with pytest.raises(HTTPException) as error:
        await service.create_job(
            None,
            user,
            source.id,
            body.model_copy(update={"expected_source_hash": source.content_hash}),
        )
    assert error.value.status_code == 409
    gate.set()
    await asyncio.gather(*service._TASKS.values())


@pytest.mark.asyncio
async def test_expired_worker_is_interrupted_and_latest_read_does_not_restart(jobs):
    """After lease loss, reconnect gives a terminal recovery action instead of fake progress."""
    from app.schemas.paper_layout import LayoutJobCreate

    service, redis, user, workspace, source, calls, gate = jobs
    body = LayoutJobCreate(
        job_id=uuid.uuid4(), expected_source_hash=source.content_hash, entry_paths=["proposal.md"]
    )
    job = await service.create_job(None, user, source.id, body)
    await asyncio.sleep(0)
    del redis.values[service._lock(workspace.id)]
    recovered = await service.latest_job(None, user, source.id, ["proposal.md"])
    assert recovered.state == "interrupted"
    assert recovered.error["code"] == "WORKER_INTERRUPTED"
    assert calls == [job.id]
    gate.set()
    await asyncio.gather(*service._TASKS.values())


@pytest.mark.asyncio
async def test_events_replay_terminal_snapshot_without_model(jobs):
    """SSE reconnect returns exact versioned facts and closes after terminal state."""
    from app.schemas.paper_layout import LayoutJob

    service, redis, user, workspace, source, calls, _gate = jobs
    job = LayoutJob(
        id=uuid.uuid4(),
        workspace_id=workspace.id,
        source_version_id=source.id,
        source_hash=source.content_hash,
        entry_paths=["proposal.md"],
        state="failed",
        updated_at="now",
    )
    redis.values[service._key(job.id)] = json.dumps(
        {"owner": str(user.id), "identity": "same", "job": job.model_dump(mode="json")}
    )
    frames = [frame async for frame in service.job_events(None, user, job.id)]
    assert len(frames) == 2 and "event: layout" in frames[0] and "event: done" in frames[1]
    assert calls == []


@pytest.mark.asyncio
async def test_sse_captures_owner_before_database_objects_expire(jobs):
    """A real streaming response must not lazy-load a rolled-back user ORM object."""
    from app.api.llm4ad.paper_layout import layout_events
    from app.schemas.paper_layout import LayoutJob

    service, redis, user, workspace, source, _calls, _gate = jobs
    job = LayoutJob(
        id=uuid.uuid4(),
        workspace_id=workspace.id,
        source_version_id=source.id,
        source_hash=source.content_hash,
        entry_paths=["proposal.md"],
        state="failed",
        updated_at="now",
    )
    redis.values[service._key(job.id)] = json.dumps(
        {"owner": str(user.id), "identity": "same", "job": job.model_dump(mode="json")}
    )
    expired = False

    class RequestUser:
        @property
        def id(self):
            assert (
                not expired
            ), "Streaming accessed a user object after its request transaction ended"
            return user.id

    def rollback():
        nonlocal expired
        expired = True

    response = await layout_events(job.id, SimpleNamespace(rollback=rollback), RequestUser(), 0, 0)
    assert expired is True
    frames = [frame async for frame in response.body_iterator]
    assert len(frames) == 2 and "event: layout" in frames[0]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changed_source,quality,ack,allowed",
    [
        (False, "passed", False, True),
        (True, "passed", False, False),
        (False, "failed", True, False),
        (False, "needs_review", False, False),
        (False, "needs_review", True, True),
    ],
)
async def test_confirmation_checks_active_source_and_all_pages(
    jobs, monkeypatch, changed_source, quality, ack, allowed
):
    """Only the author's exact successful checked build becomes a confirmed export."""
    from fastapi import HTTPException

    from app.schemas.paper_layout import LayoutConfirmation, LayoutJob
    from app.schemas.paper_rendering import PaperRenderResponse

    service, redis, user, workspace, source, _calls, _gate = jobs
    digest = "a" * 64
    checks = (
        []
        if quality == "passed"
        else [
            {
                "code": "measured",
                "severity": "error" if quality == "failed" else "warning",
                "message": "Measured issue",
            }
        ]
    )
    result = PaperRenderResponse(
        source_version_id=source.id,
        source_hash=source.content_hash,
        status="failed" if quality == "failed" else "ready",
        entry_path="proposal.md",
        entry_paths=["proposal.md"],
        build_id=digest,
        validation={"status": quality, "page_count": 5, "checked_pages": 5, "checks": checks},
    )
    job = LayoutJob(
        id=uuid.uuid4(),
        workspace_id=workspace.id,
        source_version_id=source.id,
        source_hash=source.content_hash,
        entry_paths=["proposal.md"],
        updated_at="now",
        state="ready" if quality == "passed" else "needs_review",
        result=result,
    )
    redis.values[service._key(job.id)] = json.dumps(
        {"owner": str(user.id), "identity": "same", "job": job.model_dump(mode="json")}
    )
    if changed_source:
        workspace.active_source_version_id = uuid.uuid4()
    db = SimpleNamespace(exec=lambda _query: SimpleNamespace(one=lambda: workspace))
    saved = []
    monkeypatch.setattr(
        service.paper_service,
        "_storage",
        lambda: SimpleNamespace(upload=lambda *_args, **_kwargs: None),
    )
    monkeypatch.setattr(service.paper_rendering, "_stored_render", lambda *_args: result)
    monkeypatch.setattr(service.paper_rendering, "_expected_build_id", lambda *_args: digest)
    monkeypatch.setattr(
        service.paper_rendering, "_register_export", lambda *_args: saved.append("confirmed")
    )
    confirmation = LayoutConfirmation(
        expected_source_hash=source.content_hash, build_id=digest, acknowledge_warnings=ack
    )
    if allowed:
        confirmed = await service.confirm_job(db, user, job.id, confirmation)
        assert confirmed.confirmed is True
        assert confirmed.result.confirmation_required is True and confirmed.result.confirmed is True
        assert saved == ["confirmed"]
    else:
        with pytest.raises(HTTPException) as error:
            await service.confirm_job(db, user, job.id, confirmation)
        assert error.value.status_code == 409 and saved == []
