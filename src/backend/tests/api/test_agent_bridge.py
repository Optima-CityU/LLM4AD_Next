"""Verify owned Agent Bridge HTTP commands and durable streaming contracts."""

import asyncio
import json
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI, Request
from sqlalchemy.exc import InvalidRequestError

from app import models
from app.api import deps
from app.api.llm4ad import agent_bridge, paper_runtime
from app.schemas.agent_bridge import AgentSnapshot, AgentTurnCreate
from app.schemas.paper import PaperRuntimeSessionCreate


@pytest_asyncio.fixture
async def bridge(monkeypatch, tmp_path):
    """Connect the public router to a temporary real bridge with a controlled executor."""
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[4] / "docker" / "paper-agent"))
    from agent_bridge_server import create_app

    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "claude"))
    user = SimpleNamespace(id=uuid.uuid4())
    provider = SimpleNamespace(
        id=uuid.uuid4(),
        user_id=user.id,
        model="test-model",
        is_builtin=False,
        type=models.ProviderType.ANTHROPIC,
        base_url="https://upstream.invalid",
        api_key="private-upstream-key",
        auth_token="",
        timeout=60,
    )
    workspace = models.PaperWorkspace(
        user_id=user.id,
        title="Owned bridge",
        mode="proposal",
        analysis_provider_id=provider.id,
        analysis_model_name="test-model",
    )
    records = {
        (models.PaperWorkspace, workspace.id): workspace,
        (models.LLMProvider, provider.id): provider,
    }
    db = SimpleNamespace(
        get=Mock(side_effect=lambda model, key: records.get((model, key))),
        close=Mock(),
        refresh=Mock(),
    )
    session_id = f"{workspace.id.hex}-workflow"
    token = paper_runtime.paper_workspace_runtime_token(workspace.id)
    executors = []

    class Executor:
        """Hold a model turn until the test explicitly finishes or cancels it."""

        def __init__(self, profile, emit, _interaction):
            self.profile = profile
            self.emit = emit
            self.started = asyncio.Event()
            self.release = asyncio.Event()
            self.closed = asyncio.Event()
            self.interrupted = asyncio.Event()
            executors.append(self)

        async def run(self, _text, native_id):
            self.started.set()
            await self.release.wait()
            return native_id

        async def interrupt(self):
            self.interrupted.set()

        async def close(self):
            self.closed.set()
            self.release.set()

    private = create_app(tmp_path, token, executor_factory=Executor)
    store = private.state.store
    for stage in ("workflow", "literature"):
        conversation = f"{workspace.id.hex}-{stage}"
        store.ensure_session(conversation, {"messages": [], "native_session_id": None})
        store.configure(
            conversation,
            {
                "sessionId": conversation,
                "model": "test-model",
                "configurationId": paper_runtime._runtime_configuration_id(workspace, provider),
            },
        )
    requests = []
    original_client = httpx.AsyncClient
    native_transport = httpx.ASGITransport(app=private)

    async def forward(request):
        requests.append(request)
        assert request.url.port == 3001
        assert request.headers["x-llm4ad-runtime-token"] == token
        assert "cookie" not in request.headers
        assert "authorization" not in request.headers
        return await native_transport.handle_async_request(request)

    monkeypatch.setattr(
        agent_bridge.httpx,
        "AsyncClient",
        lambda **kwargs: original_client(
            transport=httpx.MockTransport(forward),
            **kwargs,
        ),
    )
    container, ready, control = Mock(), AsyncMock(), Mock()
    monkeypatch.setattr(agent_bridge, "ensure_paper_workspace_container", container)
    monkeypatch.setattr(agent_bridge, "_wait_until_ready", ready)
    monkeypatch.setattr(agent_bridge.runtime_health, "record_runtime_chat_control", control)
    root = Mock(return_value=tmp_path)
    monkeypatch.setattr(agent_bridge.paper_service, "paper_workspace_root", root)
    monkeypatch.setattr(paper_runtime.paper_service, "get_workspace_detail", Mock())
    app = FastAPI()
    app.include_router(agent_bridge.router)
    app.include_router(paper_runtime.router)
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    app.dependency_overrides[deps.reusable_oauth2] = lambda: "browser-token"
    async with private.router.lifespan_context(private):
        async with original_client(
            transport=httpx.ASGITransport(app=app), base_url="http://backend"
        ) as client:
            yield SimpleNamespace(
                client=client,
                app=app,
                db=db,
                records=records,
                user=user,
                provider=provider,
                workspace=workspace,
                session_id=session_id,
                store=store,
                executors=executors,
                container=container,
                ready=ready,
                control=control,
                root=root,
                requests=requests,
                prefix=f"/papers/workspaces/{workspace.id}/agent",
                original_client=original_client,
                private=private,
            )


async def _settled(bridge, turn_id):
    """Wait for an explicitly released executor to durably settle its turn."""
    async with asyncio.timeout(2):
        while bridge.store.turn(str(turn_id))["state"] in {"accepted", "running", "cancelling"}:
            await asyncio.sleep(0)


async def _executor(bridge):
    """Wait until the accepted background turn reaches the controlled executor."""
    async with asyncio.timeout(2):
        while not bridge.executors:
            await asyncio.sleep(0)
        executor = bridge.executors[-1]
        await executor.started.wait()
        return executor


@pytest.mark.asyncio
@pytest.mark.parametrize("text", ["/compact", " \n\ufeff/help", "/custom-skill"])
@pytest.mark.parametrize("edit", [False, True])
async def test_native_commands_rejected_before_runtime_preparation(bridge, text, edit):
    """Direct public sends cannot dispatch commands or truncate an edited branch."""
    before = bridge.store.snapshot(bridge.session_id)
    command = {"turn_id": str(uuid.uuid4()), "text": text}
    if edit:
        command.update(replace_message_id="not-read", expected_history_revision=0)
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json=command,
    )
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "NATIVE_COMMAND_NOT_ALLOWED"
    assert response.json()["detail"]["retryable"] is False
    bridge.container.assert_not_called()
    bridge.ready.assert_not_called()
    bridge.root.assert_not_called()
    assert not bridge.requests
    assert not bridge.executors
    assert bridge.store.snapshot(bridge.session_id) == before


@pytest.mark.asyncio
@pytest.mark.parametrize("text", [1, True, {"command": "/compact"}, ["text"]])
async def test_turn_input_must_be_a_string(bridge, text):
    """Do not coerce structured input into native execution text."""
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json={"turn_id": str(uuid.uuid4()), "text": text},
    )
    assert response.status_code == 422
    bridge.container.assert_not_called()
    assert not bridge.requests


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "route,method",
    [
        ("messages", "GET"),
        ("events", "GET"),
        ("turns", "POST"),
        ("turns/00000000-0000-0000-0000-000000000001", "GET"),
        ("cancel", "POST"),
        ("interactions/00000000-0000-0000-0000-000000000001", "POST"),
    ],
)
@pytest.mark.parametrize(
    "invalid", ["missing_workspace", "other_user", "other_workspace_session", "other_mode_stage"]
)
async def test_every_agent_endpoint_authorizes_before_runtime_access(
    bridge, route, method, invalid
):
    """Reject cross-user and cross-workspace access before reading paths or starting containers."""
    session_id = bridge.session_id
    if invalid == "missing_workspace":
        bridge.records.pop((models.PaperWorkspace, bridge.workspace.id))
    elif invalid == "other_user":
        bridge.workspace.user_id = uuid.uuid4()
    elif invalid == "other_workspace_session":
        session_id = f"{uuid.uuid4().hex}-workflow"
    else:
        session_id = f"{bridge.workspace.id.hex}-autorebuttal"
    response = await bridge.client.request(
        method,
        f"{bridge.prefix}/{route}",
        params={"session_id": session_id},
        **(
            {
                "json": (
                    {"approved": False}
                    if route.startswith("interactions/")
                    else {"turn_id": str(uuid.uuid4()), "text": "Private prompt"}
                )
            }
            if method == "POST"
            else {}
        ),
    )
    assert response.status_code == 404
    bridge.container.assert_not_called()
    bridge.ready.assert_not_called()
    bridge.root.assert_not_called()
    bridge.control.assert_not_called()
    assert not bridge.requests


@pytest.mark.asyncio
async def test_acceptance_retry_conflict_and_history_use_one_durable_turn(bridge):
    """A retried accepted command never starts a second executor or duplicates a user message."""
    turn_id = str(uuid.uuid4())
    command = {"turn_id": turn_id, "text": "  Preserve this prompt\n研究  "}
    params = {"session_id": bridge.session_id}
    first = await bridge.client.post(f"{bridge.prefix}/turns", params=params, json=command)
    retry = await bridge.client.post(f"{bridge.prefix}/turns", params=params, json=command)
    assert first.status_code == retry.status_code == 202
    assert first.json() == {"turn_id": turn_id, "state": "accepted", "created": True}
    assert retry.json() == {"turn_id": turn_id, "state": "accepted", "created": False}
    executor = await _executor(bridge)
    assert len(bridge.executors) == 1
    bridge.control.assert_not_called()
    history = await bridge.client.get(f"{bridge.prefix}/messages", params=params)
    assert history.status_code == 200
    snapshot = history.json()
    assert snapshot["session_id"] == bridge.session_id
    assert [row["id"] for row in snapshot["messages"]] == [turn_id]
    assert snapshot["messages"][0]["content"] == command["text"]
    assert snapshot["active_turn"]["turn_id"] == turn_id
    assert snapshot["cursor"] > 0
    assert "profile" not in snapshot
    for session_id, body in [
        (bridge.session_id, {**command, "text": "different"}),
        (f"{bridge.workspace.id.hex}-literature", command),
        (bridge.session_id, {**command, "turn_id": str(uuid.uuid4())}),
    ]:
        conflict = await bridge.client.post(
            f"{bridge.prefix}/turns", params={"session_id": session_id}, json=body
        )
        assert conflict.status_code == 409
    assert len(bridge.executors) == 1
    bridge.control.assert_not_called()
    executor.release.set()
    await _settled(bridge, turn_id)


@pytest.mark.asyncio
@pytest.mark.parametrize("condition", ["missing", "changed", "during_prepare", "wrong_mode"])
async def test_layout_turn_requires_the_current_proposal_source(bridge, condition):
    """Reject stale layout actions before any private acceptance or history edit."""
    source_id = uuid.uuid4()
    if condition == "wrong_mode":
        bridge.workspace.mode = "manuscript"
        bridge.workspace.active_source_version_id = source_id
    elif condition == "changed":
        bridge.workspace.active_source_version_id = uuid.uuid4()
    elif condition == "during_prepare":
        bridge.workspace.active_source_version_id = source_id
        bridge.ready.side_effect = lambda *_: setattr(
            bridge.workspace, "active_source_version_id", uuid.uuid4()
        )
    before = bridge.store.snapshot(bridge.session_id)
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json={
            "turn_id": str(uuid.uuid4()),
            "text": "Use the selected template",
            "layout_source_version_id": str(source_id),
        },
    )
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["message"] and detail["retryable"] is False
    if condition != "wrong_mode":
        assert detail["code"] == "SOURCE_CHANGED"
    if condition != "during_prepare":
        bridge.container.assert_not_called()
    assert not bridge.requests and not bridge.executors
    assert bridge.store.snapshot(bridge.session_id) == before


@pytest.mark.asyncio
async def test_layout_source_is_a_uuid_on_both_sides_of_the_bridge(bridge):
    """Malformed identifiers must not silently turn a layout action into ordinary chat."""
    body = {"turn_id": str(uuid.uuid4()), "text": "Render", "layout_source_version_id": "../source"}
    response = await bridge.client.post(
        f"{bridge.prefix}/turns", params={"session_id": bridge.session_id}, json=body
    )
    assert response.status_code == 422
    bridge.container.assert_not_called()
    async with bridge.original_client(
        transport=httpx.ASGITransport(app=bridge.private), base_url="http://bridge"
    ) as client:
        response = await client.post(
            f"/sessions/{bridge.session_id}/turns",
            headers={
                "x-llm4ad-runtime-token": paper_runtime.paper_workspace_runtime_token(
                    bridge.workspace.id
                )
            },
            json=body,
        )
    assert response.status_code == 422
    assert bridge.store.turn(body["turn_id"]) is None


@pytest.mark.asyncio
async def test_layout_scope_is_accepted_per_turn_and_part_of_replay_identity(bridge):
    """Pin the exact source to one execution, keeping ordinary edits on the session profile."""
    source_id = uuid.uuid4()
    bridge.workspace.active_source_version_id = source_id
    original = bridge.store.session(bridge.session_id)["profile"]
    turn_id = str(uuid.uuid4())
    ordinary = {"turn_id": turn_id, "text": "Render and confirm the final document"}
    layout = {**ordinary, "layout_source_version_id": str(source_id)}

    async def send(body):
        return await bridge.client.post(
            f"{bridge.prefix}/turns", params={"session_id": bridge.session_id}, json=body
        )

    first = await send(layout)
    assert first.status_code == 202 and first.json()["created"]
    executor = await _executor(bridge)
    accepted = {**original, "layoutSourceVersionId": str(source_id)}
    assert executor.profile == accepted
    assert bridge.store.turn(turn_id)["execution_profile"] == accepted
    assert bridge.store.session(bridge.session_id)["profile"] == original
    assert str(source_id) not in json.dumps(bridge.store.snapshot(bridge.session_id))
    retry = await send(layout)
    assert retry.status_code == 202 and not retry.json()["created"]
    assert (await send(ordinary)).status_code == 409
    bridge.workspace.active_source_version_id = uuid.uuid4()
    changed = {**layout, "layout_source_version_id": str(bridge.workspace.active_source_version_id)}
    assert (await send(changed)).status_code == 409
    assert len(bridge.executors) == 1
    executor.release.set()
    await _settled(bridge, turn_id)

    edit = {**ordinary, "turn_id": str(uuid.uuid4()), "replace_message_id": turn_id}
    assert (await send(edit)).status_code == 202
    assert bridge.store.turn(edit["turn_id"])["execution_profile"] == original
    assert bridge.store.turn(turn_id)["execution_profile"] == accepted
    upgraded = {**edit, "layout_source_version_id": changed["layout_source_version_id"]}
    assert (await send(upgraded)).status_code == 409
    assert bridge.store.snapshot(bridge.session_id)["history_revision"] == 1
    (await _executor(bridge)).release.set()
    await _settled(bridge, edit["turn_id"])


@pytest.mark.asyncio
async def test_reload_reads_only_the_exact_owned_withdrawn_turn(bridge):
    """The originating tab can recover text without exposing another session's turn."""
    turn_id = str(uuid.uuid4())
    bridge.store.accept(bridge.session_id, turn_id, "Restore this original draft")
    bridge.store.cancel(bridge.session_id, turn_id)
    bridge.store.finish(bridge.session_id, turn_id)
    response = await bridge.client.get(
        f"{bridge.prefix}/turns/{turn_id}", params={"session_id": bridge.session_id}
    )
    assert response.status_code == 200
    assert response.json() == {
        "turn_id": turn_id,
        "state": "cancelled",
        "withdrawn": True,
        "withdrawn_text": "Restore this original draft",
    }
    wrong = await bridge.client.get(
        f"{bridge.prefix}/turns/{turn_id}",
        params={"session_id": f"{bridge.workspace.id.hex}-literature"},
    )
    assert wrong.status_code == 404
    assert "Restore this original draft" not in wrong.text


@pytest.mark.asyncio
async def test_cancellation_is_scoped_and_preserves_partial_output(bridge):
    """A stop names its exact session and turn while preserving already streamed work."""
    turn_id = str(uuid.uuid4())
    params = {"session_id": bridge.session_id}
    await bridge.client.post(
        f"{bridge.prefix}/turns", params=params, json={"turn_id": turn_id, "text": "Draft"}
    )
    executor = await _executor(bridge)
    await executor.emit(
        {"type": "text_delta", "message_id": "answer", "text": "Saved partial response"}
    )
    wrong_session = await bridge.client.post(
        f"{bridge.prefix}/cancel",
        params={"session_id": f"{bridge.workspace.id.hex}-literature"},
        json={"turn_id": turn_id},
    )
    assert wrong_session.status_code == 200
    assert wrong_session.json() == {"cancelled": False, "turn_id": turn_id}
    assert not executor.interrupted.is_set()
    bridge.control.assert_not_called()
    bridge.control.reset_mock()
    stopped = await bridge.client.post(
        f"{bridge.prefix}/cancel", params=params, json={"turn_id": turn_id}
    )
    assert stopped.status_code == 200
    assert stopped.json() == {"cancelled": True, "turn_id": turn_id}
    await _settled(bridge, turn_id)
    assert executor.interrupted.is_set() and executor.closed.is_set()
    snapshot = (await bridge.client.get(f"{bridge.prefix}/messages", params=params)).json()
    assert snapshot["active_turn"] is None
    assert [row["content"] for row in snapshot["messages"]] == ["Draft", "Saved partial response"]
    terminal = bridge.store.events(bridge.session_id, 0)[-1]
    assert terminal["state"] == "cancelled" and terminal["withdrawn"] is False
    assert "error" not in terminal
    assert json.loads(bridge.control.call_args.args[1])["turnId"] == turn_id


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["not_cancelled", "transport_error"])
async def test_unconfirmed_cancellation_does_not_stop_gateway_requests(
    bridge, monkeypatch, failure
):
    """A failed or inapplicable stop must not suppress a still-running model request."""
    turn_id = str(uuid.uuid4())

    async def upstream(request):
        if failure == "transport_error":
            raise httpx.ConnectError("Unavailable", request=request)
        return httpx.Response(200, json={"turn_id": turn_id, "cancelled": False})

    monkeypatch.setattr(
        agent_bridge.httpx,
        "AsyncClient",
        lambda **kwargs: bridge.original_client(
            transport=httpx.MockTransport(upstream),
            **kwargs,
        ),
    )
    response = await bridge.client.post(
        f"{bridge.prefix}/cancel",
        params={"session_id": bridge.session_id},
        json={"turn_id": turn_id},
    )
    assert response.status_code == (503 if failure == "transport_error" else 200)
    bridge.control.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["session", "turns"])
@pytest.mark.parametrize(
    "binding",
    [
        "missing_provider_id",
        "missing_model",
        "deleted_provider",
        "foreign_provider",
        "removed_model",
    ],
)
async def test_create_and_send_revalidate_model_binding_before_side_effects(bridge, binding, route):
    """A saved private profile cannot bypass a revoked provider or changed model binding."""
    if binding == "missing_provider_id":
        bridge.workspace.analysis_provider_id = None
    elif binding == "missing_model":
        bridge.workspace.analysis_model_name = ""
    elif binding == "deleted_provider":
        bridge.records.pop((models.LLMProvider, bridge.provider.id))
    elif binding == "foreign_provider":
        bridge.provider.user_id = uuid.uuid4()
    else:
        bridge.provider.model = "another-model"
    command = (
        PaperRuntimeSessionCreate(workflow_stage="literature").model_dump()
        if route == "session"
        else {"turn_id": str(uuid.uuid4()), "text": "Do not use a revoked provider"}
    )
    response = await bridge.client.post(
        f"{bridge.prefix}/{route}", params={"session_id": bridge.session_id}, json=command
    )
    assert response.status_code == (
        400 if binding in {"foreign_provider", "removed_model"} else 409
    )
    assert not bridge.requests
    bridge.control.assert_not_called()
    bridge.container.assert_not_called()
    bridge.ready.assert_not_called()
    assert not bridge.executors


@pytest.mark.asyncio
async def test_opening_an_active_session_cannot_reconfigure_its_model(bridge, monkeypatch):
    """A second viewer receives stable session identity without replacing active credentials."""
    turn_id = str(uuid.uuid4())
    accepted = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json={"turn_id": turn_id, "text": "Still working"},
    )
    assert accepted.status_code == 202
    source = SimpleNamespace(id=uuid.uuid4(), workspace_id=bridge.workspace.id)
    bridge.workspace.active_source_version_id = source.id
    bridge.records[(models.PaperSourceVersion, source.id)] = source
    bridge.workspace.analysis_model_name = "new-model"
    bridge.provider.model = "test-model;new-model"
    sync_source = Mock(side_effect=AssertionError("Active source must remain untouched"))
    issue = Mock(side_effect=AssertionError("Active model credentials must remain untouched"))
    monkeypatch.setattr(paper_runtime.paper_service, "sync_paper_workspace_source", sync_source)
    monkeypatch.setattr(paper_runtime.credential_broker, "issue_token", issue)
    bridge.requests.clear()
    response = await bridge.client.post(
        f"{bridge.prefix}/session", json={"workflow_stage": "literature"}
    )
    assert response.status_code == 200
    assert response.json() == {
        "runtime_url": f"{paper_runtime.settings.API_V1_STR}/llm4ad{bridge.prefix}",
        "session_id": bridge.session_id,
        "run_id": str(paper_runtime._native_run_id(bridge.workspace.id, "workflow")),
    }
    assert "set-cookie" not in response.headers
    assert [(request.method, request.url.path) for request in bridge.requests] == [
        ("GET", f"/sessions/{bridge.session_id}"),
    ]
    assert bridge.store.session(bridge.session_id)["profile"]["model"] == "test-model"
    assert bridge.store.snapshot(bridge.session_id)["active_turn"]["turn_id"] == turn_id
    sync_source.assert_not_called()
    issue.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["model", "context", "output", "preferences", "provider"])
async def test_send_rejects_a_stale_private_profile_before_accepting_the_prompt(bridge, change):
    """Valid but changed workspace settings cannot execute a cached previous profile."""
    if change == "model":
        bridge.workspace.analysis_model_name = "new-model"
        bridge.provider.model = "test-model;new-model"
    elif change == "context":
        bridge.workspace.analysis_context_window_tokens += 4096
    elif change == "output":
        bridge.workspace.analysis_max_output_tokens += 4096
    elif change == "preferences":
        bridge.workspace.conversation_preferences = {"reply_language": "zh"}
    else:
        provider = SimpleNamespace(**{**vars(bridge.provider), "id": uuid.uuid4()})
        bridge.workspace.analysis_provider_id = provider.id
        bridge.records[(models.LLMProvider, provider.id)] = provider
    turn_id = str(uuid.uuid4())
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json={"turn_id": turn_id, "text": "Do not silently send with old settings"},
    )
    assert response.status_code == 409
    assert "settings" in str(response.json()).lower() or "configur" in str(response.json()).lower()
    assert bridge.store.turn(turn_id) is None
    assert not bridge.store.snapshot(bridge.session_id)["messages"]
    assert not bridge.store.events(bridge.session_id, 0)
    assert not bridge.executors


@pytest.mark.asyncio
@pytest.mark.parametrize("configured_locale", ["zh-CN", "en-US"])
async def test_send_checks_the_actual_request_language_before_acceptance(
    bridge, monkeypatch, configured_locale
):
    """A Chinese request must execute only the private profile prepared for Chinese."""
    header = "zh-CN,zh;q=0.9"
    calls = []

    def fingerprint(workspace, provider, accept_language=None):
        assert workspace is bridge.workspace and provider is bridge.provider
        calls.append(accept_language)
        return "configured-zh-CN" if accept_language == header else "configured-en-US"

    monkeypatch.setattr(agent_bridge, "_runtime_configuration_id", fingerprint)
    profile = {
        "sessionId": bridge.session_id,
        "configurationId": f"configured-{configured_locale}",
        "presentationContext": f"Accepted presentation language: {configured_locale}",
    }
    bridge.store.configure(bridge.session_id, profile)
    turn_id = str(uuid.uuid4())
    text = "请保持原始问题和历史，按当前浏览器语言解释。"
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        headers={"Accept-Language": header},
        json={"turn_id": turn_id, "text": text},
    )
    assert response.status_code == (202 if configured_locale == "zh-CN" else 409)
    assert calls == [header]
    turn = bridge.store.turn(turn_id)
    if configured_locale == "zh-CN":
        assert turn["execution_profile"] == profile
        assert turn["text"] == text
        assert bridge.store.snapshot(bridge.session_id)["messages"][0]["content"] == text
    else:
        assert turn is None
        assert not bridge.store.snapshot(bridge.session_id)["messages"]
        assert not bridge.store.events(bridge.session_id, 0)
        assert not bridge.executors


@pytest.mark.asyncio
async def test_public_history_exposes_revision_and_stable_positions_without_private_config(bridge):
    """Public schema retains additive coverage metadata but never the accepted profile."""
    turn_id = str(uuid.uuid4())
    bridge.store.accept(bridge.session_id, turn_id, "Stored prompt")
    bridge.store.finish(bridge.session_id, turn_id)
    response = await bridge.client.get(
        f"{bridge.prefix}/messages", params={"session_id": bridge.session_id}
    )
    assert response.status_code == 200
    snapshot = response.json()
    assert snapshot["history_revision"] == 0
    assert snapshot["messages"][0]["ordinal"] > 0
    assert "execution_profile" not in snapshot
    assert "configurationId" not in str(snapshot)
    assert "runtime_configuration" not in snapshot
    assert "workspace_active_turn" not in snapshot


def test_public_error_contract_is_discoverable_without_losing_message_extensions():
    """Expose typed diagnostics to code generation while retaining native message fields."""
    schema = AgentSnapshot.model_json_schema()
    detail = schema.get("$defs", {}).get("AgentErrorDetail")
    assert detail is not None
    assert "connection_reset" in detail["properties"]["code"]["enum"]
    assert "provider" in detail["properties"]["source"]["enum"]
    payload = {
        "session_id": "old-workflow",
        "messages": [
            {
                "id": "native-old-error",
                "role": "assistant",
                "kind": "error",
                "content": "API Error: Unable to connect to API (ECONNRESET)",
                "timestamp": "2026-12-07T08:41:54.765Z",
                "native_message_id": "native-old-error",
                "ordinal": 17,
                "native_extension": {"preserved": True},
                "error_detail": {
                    "code": "connection_reset",
                    "source": "provider",
                    "occurred_at": "2026-12-07T08:41:54.765Z",
                    "technical_detail": "API Error: Unable to connect to API (ECONNRESET)",
                    "http_status": None,
                    "request_id": None,
                    "sdk_error": "unknown",
                    "retryable": True,
                    "historical": True,
                },
            }
        ],
        "cursor": 7,
        "has_more": False,
        "before": None,
    }
    restored = AgentSnapshot.model_validate(payload).model_dump(exclude_unset=True)
    assert restored == payload


@pytest.mark.asyncio
async def test_public_history_preserves_structured_error_and_original_historical_identity(bridge):
    """A read exposes historical diagnostics without accepting or failing a live model turn."""
    detail = {
        "code": "connection_reset",
        "source": "provider",
        "occurred_at": "2026-12-07T08:41:54.765Z",
        "technical_detail": "API Error: Unable to connect to API (ECONNRESET)",
        "http_status": None,
        "request_id": None,
        "sdk_error": "unknown",
        "retryable": True,
        "historical": True,
    }
    message = {
        "id": "preserved-native-id",
        "native_message_id": "preserved-native-id",
        "role": "assistant",
        "kind": "error",
        "content": detail["technical_detail"],
        "timestamp": detail["occurred_at"],
        "error_detail": detail,
        "native_extension": {"preserved": True},
    }
    with bridge.store.connect() as database:
        database.execute(
            "INSERT INTO messages(id,session_id,payload) VALUES (?,?,?)",
            (message["id"], bridge.session_id, json.dumps(message)),
        )
    original = bridge.store.snapshot(bridge.session_id)["messages"]
    for _ in range(2):
        response = await bridge.client.get(
            f"{bridge.prefix}/messages", params={"session_id": bridge.session_id}
        )
        assert response.status_code == 200
        assert response.json()["messages"] == original
        assert response.json()["active_turn"] is None
    assert bridge.executors == []
    bridge.control.assert_not_called()


@pytest.mark.asyncio
async def test_send_refreshes_binding_after_waiting_for_the_runtime(bridge):
    """A model changed while preparing the container cannot use an earlier ORM snapshot."""

    def refresh(record):
        if record is bridge.workspace:
            record.analysis_context_window_tokens += 4096

    bridge.db.refresh.side_effect = refresh
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json={"turn_id": str(uuid.uuid4()), "text": "Use current context settings"},
    )
    assert response.status_code == 409
    assert not bridge.store.snapshot(bridge.session_id)["messages"]


@pytest.mark.asyncio
async def test_opening_another_session_during_an_active_turn_is_read_only(bridge, monkeypatch):
    """All stage conversations share one adapter and one accepted workspace owner."""
    other = f"{bridge.workspace.id.hex}-literature"
    bridge.store.accept(other, str(uuid.uuid4()), "Still running elsewhere")
    source = SimpleNamespace(id=uuid.uuid4(), workspace_id=bridge.workspace.id)
    bridge.workspace.active_source_version_id = source.id
    bridge.records[(models.PaperSourceVersion, source.id)] = source
    sync = Mock(side_effect=AssertionError("An active adapter must remain untouched"))
    issue = Mock(side_effect=AssertionError("An active model channel must remain untouched"))
    monkeypatch.setattr(paper_runtime.paper_service, "sync_paper_workspace_source", sync)
    monkeypatch.setattr(paper_runtime.credential_broker, "issue_token", issue)
    response = await bridge.client.post(
        f"{bridge.prefix}/session", json={"workflow_stage": "literature"}
    )
    assert response.status_code == 200
    bridge.container.assert_not_called()
    sync.assert_not_called()
    issue.assert_not_called()


@pytest_asyncio.fixture
async def preparation(bridge, monkeypatch):
    """Pause one real configuration lease before its controlled profile commit."""
    source = SimpleNamespace(id=uuid.uuid4(), workspace_id=bridge.workspace.id)
    bridge.workspace.active_source_version_id = source.id
    bridge.records[(models.PaperSourceVersion, source.id)] = source
    entered, release = asyncio.Event(), asyncio.Event()
    state = SimpleNamespace(failure=False, fingerprint=None)
    sync, issue = Mock(), Mock()

    async def configure(workspace_id, *_args, **kwargs):
        sync()
        issue()
        entered.set()
        await release.wait()
        if state.failure is True:
            raise paper_runtime.HTTPException(status_code=503, detail="Controlled setup failure")
        try:
            bridge.store.configure(
                kwargs["session_id"],
                {
                    "sessionId": kwargs["session_id"],
                    "model": bridge.workspace.analysis_model_name,
                    "configurationId": state.fingerprint
                    or paper_runtime._runtime_configuration_id(bridge.workspace, bridge.provider),
                    "env": {"ANTHROPIC_AUTH_TOKEN": "owner-private-token"},
                },
                reservation_id=kwargs["reservation_id"],
            )
        except ValueError as exc:
            raise paper_runtime.HTTPException(
                status_code=503, detail="Controlled profile commit failure"
            ) from exc
        if state.failure == "after_commit":
            raise paper_runtime.HTTPException(
                status_code=503, detail="Controlled final setup failure"
            )
        return paper_runtime.PaperRuntimeSessionResponse(
            runtime_url=f"{paper_runtime.settings.API_V1_STR}/llm4ad{bridge.prefix}",
            session_id=kwargs["session_id"],
            run_id=paper_runtime._native_run_id(workspace_id, kwargs["session_stage"]),
        )

    configured = AsyncMock(side_effect=configure)
    monkeypatch.setattr(paper_runtime, "_configure_runtime_session", configured)
    monkeypatch.setattr(paper_runtime, "ensure_paper_workspace_container", bridge.container)
    monkeypatch.setattr(paper_runtime, "_wait_until_ready", bridge.ready)
    monkeypatch.setattr(paper_runtime, "_RUNTIME_CONFIGURATION_WAIT_SECONDS", 0.5, raising=False)
    monkeypatch.setattr(paper_runtime, "_RUNTIME_CONFIGURATION_POLL_SECONDS", 0.005, raising=False)
    pending = []

    def start():
        task = asyncio.create_task(
            bridge.client.post(f"{bridge.prefix}/session", json={"workflow_stage": "literature"})
        )
        pending.append(task)
        return task

    async def contending():
        async with asyncio.timeout(1):
            while (
                sum(
                    request.method == "GET" and request.url.path == f"/sessions/{bridge.session_id}"
                    for request in bridge.requests
                )
                < 3
            ):
                await asyncio.sleep(0)
        await asyncio.sleep(0.01)

    yield SimpleNamespace(
        start=start,
        entered=entered,
        release=release,
        contending=contending,
        configured=configured,
        sync=sync,
        issue=issue,
        state=state,
    )
    release.set()
    await asyncio.gather(*pending, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("accepted", [False, True])
@pytest.mark.parametrize("discovery", ["initial_read", "lease_race"])
async def test_contending_preparation_waits_and_reuses_owner_without_reconfiguring(
    bridge, preparation, accepted, discovery, monkeypatch
):
    """A viewer arriving before acceptance joins preparation without replacing its credentials."""
    owner = preparation.start()
    await preparation.entered.wait()
    if discovery == "lease_race":
        snapshot = bridge.store.snapshot

        def stale_initial_snapshot(*args, **kwargs):
            current = snapshot(*args, **kwargs)
            if kwargs.get("limit", 100) != 1:
                current["runtime_configuration"]["reservation_id"] = None
            return current

        monkeypatch.setattr(bridge.store, "snapshot", stale_initial_snapshot)
    follower = preparation.start()
    await preparation.contending()
    assert (
        not follower.done()
    ), "The observer must wait while the initial model setup owns the lease"
    assert bridge.store.snapshot(bridge.session_id)["active_turn"] is None
    preparation.release.set()
    first = await owner
    if accepted:
        bridge.store.accept(bridge.session_id, str(uuid.uuid4()), "Owner's first prompt")
    observed = await follower
    assert first.status_code == observed.status_code == 200
    assert first.json() == observed.json()
    assert preparation.configured.await_count == 1
    assert preparation.sync.call_count == preparation.issue.call_count == 1
    if discovery == "initial_read":
        assert bridge.container.call_count == 1
    assert bridge.store.session(bridge.session_id)["profile"]["env"] == {
        "ANTHROPIC_AUTH_TOKEN": "owner-private-token"
    }
    if not accepted:
        assert not bridge.store.snapshot(bridge.session_id)["messages"]
    assert not bridge.executors


@pytest.mark.asyncio
async def test_preparation_timeout_is_typed_retryable_and_never_accepts_a_prompt(
    bridge, preparation, monkeypatch
):
    """An owner that is still configuring produces an explicit transient preparation outcome."""
    monkeypatch.setattr(paper_runtime, "_RUNTIME_CONFIGURATION_WAIT_SECONDS", 0.025, raising=False)
    owner = preparation.start()
    await preparation.entered.wait()
    response = await preparation.start()
    assert response.status_code == 409
    assert response.json() == {
        "detail": {
            "code": "CONFIGURATION_IN_PROGRESS",
            "message": "Workspace model settings are being configured; retry shortly",
            "retryable": True,
        }
    }
    assert not owner.done()
    assert preparation.configured.await_count == 1
    assert not bridge.store.snapshot(bridge.session_id)["messages"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "outcome", ["wrong_fingerprint", "failed", "failed_after_commit", "expired", "restarted"]
)
async def test_preparation_reuse_requires_successful_live_matching_owner(
    bridge, preparation, outcome
):
    """Failure, expiry and a different model never turn an observer into a configuration writer."""
    owner = preparation.start()
    await preparation.entered.wait()
    follower = preparation.start()
    await preparation.contending()
    assert not follower.done()
    if outcome == "wrong_fingerprint":
        preparation.state.fingerprint = "different-private-binding"
    elif outcome == "failed":
        preparation.state.failure = True
    elif outcome == "failed_after_commit":
        preparation.state.failure = "after_commit"
    elif outcome == "expired":
        with bridge.store.connect() as db:
            db.execute("UPDATE runtime_configuration SET reserved_until=0")
    else:
        bridge.store.recover()
    preparation.release.set()
    await owner
    response = await follower
    assert response.status_code in {409, 503}
    assert not isinstance(response.json()["detail"], dict), response.json()
    assert "private" not in response.text
    assert preparation.configured.await_count == 1
    assert preparation.sync.call_count == preparation.issue.call_count == 1
    assert not bridge.store.snapshot(bridge.session_id)["messages"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "revoked",
    [
        "deleted_provider",
        "deleted_cached_provider",
        "foreign_provider",
        "removed_model",
        "changed_context",
    ],
)
async def test_preparation_waiter_revalidates_binding_before_reusing_profile(
    bridge, preparation, revoked
):
    """A waiting viewer cannot reuse a profile after its selected provider or context changed."""
    owner = preparation.start()
    await preparation.entered.wait()
    follower = preparation.start()
    await preparation.contending()
    assert not follower.done()
    if revoked == "deleted_provider":
        bridge.records.pop((models.LLMProvider, bridge.provider.id))
    elif revoked == "deleted_cached_provider":

        def refresh(record):
            if record is bridge.provider:
                raise InvalidRequestError("The selected provider was deleted after being cached")

        bridge.db.refresh.side_effect = refresh
    elif revoked == "foreign_provider":
        bridge.provider.user_id = uuid.uuid4()
    elif revoked == "removed_model":
        bridge.provider.model = "another-model"
    else:
        bridge.workspace.analysis_context_window_tokens += 4096
    preparation.release.set()
    await owner
    response = await follower
    assert response.status_code == (
        400 if revoked in {"foreign_provider", "removed_model"} else 409
    )
    assert not isinstance(response.json()["detail"], dict), response.json()
    assert preparation.configured.await_count == 1
    assert not bridge.store.snapshot(bridge.session_id)["messages"]


@pytest.mark.asyncio
async def test_uncontended_idle_preparation_refreshes_credentials_even_with_matching_profile(
    bridge, preparation
):
    """Reuse is limited to a contending viewer, leaving normal credential renewal intact."""
    first = preparation.start()
    await preparation.entered.wait()
    preparation.release.set()
    assert (await first).status_code == 200
    assert (await preparation.start()).status_code == 200
    assert preparation.configured.await_count == 2
    assert preparation.sync.call_count == preparation.issue.call_count == 2
    assert not bridge.store.snapshot(bridge.session_id)["messages"]


@pytest.mark.asyncio
async def test_configuration_contention_send_error_is_distinct_from_running_turn(bridge):
    """A setup lease has a typed transient code without pretending a user turn was accepted."""
    reservation = str(uuid.uuid4())
    bridge.store.reserve_configuration(reservation)
    turn_id = str(uuid.uuid4())
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json={"turn_id": turn_id, "text": "Keep this draft"},
    )
    assert response.status_code == 409
    assert response.json()["detail"] == {
        "code": "CONFIGURATION_IN_PROGRESS",
        "message": "Workspace model settings are being configured; retry shortly",
        "retryable": True,
    }
    assert reservation not in response.text
    assert bridge.store.turn(turn_id) is None


@pytest.mark.asyncio
async def test_edit_turn_forwards_the_native_message_identity(bridge):
    """The typed public command retains the message chosen for native edit and resume."""
    session_id = f"{bridge.workspace.id.hex}-rationale"
    native_id = str(uuid.uuid4())
    message_id = f"{native_id}:0"
    bridge.store.ensure_session(
        session_id,
        {
            "native_session_id": "native-session",
            "messages": [
                {
                    "id": message_id,
                    "native_message_id": native_id,
                    "role": "user",
                    "content": "Original",
                }
            ],
        },
    )
    bridge.store.configure(
        session_id,
        {
            "sessionId": session_id,
            "model": "test-model",
            "configurationId": paper_runtime._runtime_configuration_id(
                bridge.workspace, bridge.provider
            ),
        },
    )
    command = AgentTurnCreate(
        turn_id=uuid.uuid4(), text="Revised prompt", replace_message_id=message_id
    )
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": session_id},
        json=command.model_dump(mode="json"),
    )
    assert response.status_code == 202
    assert json.loads(bridge.requests[-1].content)["replace_message_id"] == message_id
    assert [row["content"] for row in bridge.store.snapshot(session_id)["messages"]] == [
        "Revised prompt"
    ]


def seed_revision_edit(bridge):
    """Create a visible native prefix and a replaceable historical user turn."""
    session_id = f"{bridge.workspace.id.hex}-rationale"
    bridge.store.ensure_session(
        session_id,
        {
            "native_session_id": "old-native",
            "messages": [
                {
                    "id": "first",
                    "native_message_id": "native-first",
                    "role": "user",
                    "content": "Keep",
                },
                {
                    "id": "prefix",
                    "native_message_id": "native-prefix",
                    "role": "assistant",
                    "content": "Prior answer",
                },
                {
                    "id": "edit",
                    "native_message_id": "native-edit",
                    "role": "user",
                    "content": "Replace",
                },
            ],
        },
    )
    bridge.store.configure(
        session_id,
        {
            "sessionId": session_id,
            "configurationId": paper_runtime._runtime_configuration_id(
                bridge.workspace, bridge.provider
            ),
        },
    )
    return session_id


@pytest.mark.asyncio
async def test_stale_edit_revision_is_refused_before_any_branch_write(bridge):
    """A stale browser cannot replace newer visible history or create an execution error."""
    session_id = seed_revision_edit(bridge)
    bridge.store.accept(session_id, str(uuid.uuid4()), "Changed", "edit")
    active = bridge.store.snapshot(session_id)["active_turn"]["turn_id"]
    bridge.store.finish(session_id, active)
    before = bridge.store.snapshot(session_id)
    turn_id = str(uuid.uuid4())
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": session_id},
        json={
            "turn_id": turn_id,
            "text": "Stale draft",
            "replace_message_id": "first",
            "expected_history_revision": 0,
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "HISTORY_REVISION_MISMATCH"
    assert bridge.store.snapshot(session_id) == before
    assert bridge.store.turn(turn_id) is None
    assert not bridge.executors


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", ["target", "revision", "text"])
async def test_edit_idempotence_includes_target_and_captured_revision(bridge, changed):
    """A lost acknowledgement can replay one command, but never a different edit under its ID."""
    session_id = seed_revision_edit(bridge)
    body = {
        "turn_id": str(uuid.uuid4()),
        "text": "New version",
        "replace_message_id": "edit",
        "expected_history_revision": 0,
    }
    url, params = f"{bridge.prefix}/turns", {"session_id": session_id}
    first = await bridge.client.post(url, params=params, json=body)
    replay = await bridge.client.post(url, params=params, json=body)
    assert first.status_code == replay.status_code == 202
    assert replay.json()["created"] is False
    assert bridge.store.snapshot(session_id)["history_revision"] == 1
    different = {
        **body,
        {"target": "replace_message_id", "revision": "expected_history_revision", "text": "text"}[
            changed
        ]: {"target": "first", "revision": 1, "text": "Different"}[changed],
    }
    conflict = await bridge.client.post(url, params=params, json=different)
    assert conflict.status_code == 409
    assert bridge.store.snapshot(session_id)["history_revision"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("revision", [True, -1, "0", 1.5])
async def test_expected_edit_revision_is_a_strict_nonnegative_integer(bridge, revision):
    """Malformed revision metadata cannot silently become an unguarded legacy edit."""
    session_id = seed_revision_edit(bridge)
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": session_id},
        json={
            "turn_id": str(uuid.uuid4()),
            "text": "Draft",
            "replace_message_id": "edit",
            "expected_history_revision": revision,
        },
    )
    assert response.status_code == 422
    assert bridge.store.snapshot(session_id)["history_revision"] == 0


@pytest.mark.asyncio
async def test_public_multi_question_answer_retains_structured_history(bridge):
    """Public arrays for a multiple-choice question are retained without adding a user turn."""
    bridge.store.accept(bridge.session_id, "question-turn", "Question")
    bridge.store.interaction(
        bridge.session_id,
        "question-turn",
        "question",
        {
            "tool_name": "AskUserQuestion",
            "tool_use_id": "ask",
            "input": {
                "questions": [
                    {
                        "question": "Sources?",
                        "multiSelect": True,
                        "options": [{"label": "X"}, {"label": "Y"}],
                    }
                ]
            },
        },
    )
    response = await bridge.client.post(
        f"{bridge.prefix}/interactions/{uuid.uuid4()}",
        params={"session_id": bridge.session_id},
        json={"answers": {"Sources?": ["X", "Y"]}},
    )
    assert response.status_code == 409
    interaction_id = str(uuid.uuid4())
    bridge.store.interaction(
        bridge.session_id,
        "question-turn",
        interaction_id,
        {
            "tool_name": "AskUserQuestion",
            "tool_use_id": "ask-second",
            "input": {"questions": [{"question": "Sources?", "multiSelect": True}]},
        },
    )
    answered = await bridge.client.post(
        f"{bridge.prefix}/interactions/{interaction_id}",
        params={"session_id": bridge.session_id},
        json={"answers": {"Sources?": ["X", "Y"]}},
    )
    assert answered.status_code == 200
    snapshot = await bridge.client.get(
        f"{bridge.prefix}/messages", params={"session_id": bridge.session_id}
    )
    row = next(row for row in snapshot.json()["messages"] if row["id"] == "ask-second")
    assert row["interaction"]["state"] == "answered"
    assert row["interaction"]["answer"]["answers"]["Sources?"] == ["X", "Y"]
    assert len([row for row in snapshot.json()["messages"] if row["role"] == "user"]) == 1


@pytest.mark.asyncio
async def test_invalid_public_answer_does_not_consume_pending_request(bridge):
    """Server-side completeness checks run even when a caller bypasses the question form."""
    bridge.store.accept(bridge.session_id, "turn", "Question")
    interaction_id = str(uuid.uuid4())
    bridge.store.interaction(
        bridge.session_id,
        "turn",
        interaction_id,
        {
            "tool_name": "AskUserQuestion",
            "tool_use_id": "ask",
            "input": {"questions": [{"question": "Required?"}]},
        },
    )
    before = bridge.store.snapshot(bridge.session_id)
    response = await bridge.client.post(
        f"{bridge.prefix}/interactions/{interaction_id}",
        params={"session_id": bridge.session_id},
        json={},
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "INVALID_INTERACTION_ANSWER"
    assert bridge.store.snapshot(bridge.session_id) == before


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["unknown", "root", "child"])
async def test_public_get_and_sse_preserve_absent_and_explicit_parent_metadata(
    bridge, monkeypatch, scope
):
    """Typed projections preserve unknown omission and explicit native root or child identity."""
    metadata = (
        {}
        if scope == "unknown"
        else {"parent_tool_use_id": None if scope == "root" else "spawning-call"}
    )
    bridge.store.accept(bridge.session_id, "turn", "Inspect scope")
    bridge.store.append(
        bridge.session_id,
        "turn",
        {
            "type": "message",
            "message": {"id": "text", "role": "assistant", "content": "Actual output", **metadata},
        },
    )
    value = {"questions": [{"question": "Choose?"}]}
    bridge.store.append(
        bridge.session_id,
        "turn",
        {
            "type": "tool_start",
            "tool_use_id": "ask",
            "tool_name": "AskUserQuestion",
            "input": value,
            **metadata,
        },
    )
    bridge.store.interaction(
        bridge.session_id,
        "turn",
        "question",
        {"tool_use_id": "ask", "tool_name": "AskUserQuestion", "input": value},
    )
    get_response = await bridge.client.get(
        f"{bridge.prefix}/messages", params={"session_id": bridge.session_id}
    )
    assert get_response.status_code == 200
    private_endpoint = next(
        route.endpoint
        for route in bridge.private.routes
        if getattr(route, "path", "") == "/sessions/{session_id}/events"
    )
    private_sse = await private_endpoint(bridge.session_id, after=None)
    frame = await anext(private_sse.body_iterator)
    await private_sse.body_iterator.aclose()

    class FrameStream(httpx.AsyncByteStream):
        """Forward one authentic private snapshot through the public SSE transport."""

        async def __aiter__(self):
            yield frame.encode()

    monkeypatch.setattr(
        agent_bridge.httpx,
        "AsyncClient",
        lambda **kwargs: bridge.original_client(
            transport=httpx.MockTransport(
                lambda _request: httpx.Response(200, stream=FrameStream())
            ),
            **kwargs,
        ),
    )
    subscription = await agent_bridge.agent_events(
        bridge.workspace.id,
        bridge.session_id,
        bridge.db,
        bridge.user,
        Request({"type": "http", "headers": []}),
        after=None,
    )
    forwarded = await anext(subscription.body_iterator)
    await subscription.body_iterator.aclose()
    if isinstance(forwarded, bytes):
        forwarded = forwarded.decode()
    sse_snapshot = json.loads(
        next(line[6:] for line in forwarded.splitlines() if line.startswith("data: "))
    )
    for snapshot in (
        get_response.json(),
        sse_snapshot,
        AgentSnapshot.model_validate(sse_snapshot).model_dump(exclude_unset=True),
    ):
        rows = {row["id"]: row for row in snapshot["messages"]}
        for projected in (
            rows["text"],
            rows["ask"],
            rows["ask"]["interaction"],
            snapshot["interactions"][0],
        ):
            assert ("parent_tool_use_id" in projected) is (scope != "unknown")
            if scope != "unknown":
                assert projected["parent_tool_use_id"] == metadata["parent_tool_use_id"]
            assert "agent_id" not in projected
        assert "runtime_configuration" not in snapshot


@pytest.mark.asyncio
async def test_interaction_answers_are_session_scoped_and_single_use(bridge):
    """An answer cannot target another session or silently overwrite an earlier answer."""
    turn_id, interaction_id = str(uuid.uuid4()), str(uuid.uuid4())
    bridge.store.accept(bridge.session_id, turn_id, "Ask the author")
    bridge.store.interaction(
        bridge.session_id, turn_id, interaction_id, {"tool_name": "AskUserQuestion", "input": {}}
    )
    url = f"{bridge.prefix}/interactions/{interaction_id}"
    wrong = await bridge.client.post(
        url,
        params={"session_id": f"{bridge.workspace.id.hex}-literature"},
        json={"approved": False},
    )
    assert wrong.status_code == 409
    answered = await bridge.client.post(
        url, params={"session_id": bridge.session_id}, json={"approved": False}
    )
    assert answered.status_code == 200 and answered.json() == {"answered": True}
    assert json.loads(bridge.requests[-1].content) == {"answers": {}, "approved": False}
    assert not bridge.store.snapshot(bridge.session_id)["interactions"]
    duplicate = await bridge.client.post(
        url, params={"session_id": bridge.session_id}, json={"approved": True}
    )
    assert duplicate.status_code == 409


@pytest.mark.asyncio
async def test_disconnect_closes_only_the_subscription_and_not_the_model_turn(bridge, monkeypatch):
    """Closing one SSE reader cannot interrupt or settle the independently owned executor."""
    turn_id = str(uuid.uuid4())
    response = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params={"session_id": bridge.session_id},
        json={"turn_id": turn_id, "text": "Keep researching"},
    )
    assert response.status_code == 202
    executor = await _executor(bridge)
    bridge.control.reset_mock()
    closed = asyncio.Event()

    class Stream(httpx.AsyncByteStream):
        """Hold an idle subscription open until the viewer disconnects."""

        async def __aiter__(self):
            yield b": heartbeat\n\n"
            await asyncio.Event().wait()

        async def aclose(self):
            closed.set()

    monkeypatch.setattr(
        agent_bridge.httpx,
        "AsyncClient",
        lambda **kwargs: bridge.original_client(
            transport=httpx.MockTransport(lambda _request: httpx.Response(200, stream=Stream())),
            **kwargs,
        ),
    )
    subscription = await agent_bridge.agent_events(
        bridge.workspace.id,
        bridge.session_id,
        bridge.db,
        bridge.user,
        Request({"type": "http", "headers": []}),
        after=None,
    )
    assert await anext(subscription.body_iterator) == ": heartbeat\n\n"
    await subscription.body_iterator.aclose()
    assert closed.is_set()
    assert not executor.interrupted.is_set() and not executor.closed.is_set()
    assert bridge.store.snapshot(bridge.session_id)["active_turn"]["turn_id"] == turn_id
    bridge.control.assert_not_called()
    executor.release.set()
    await _settled(bridge, turn_id)
    assert bridge.store.turn(turn_id)["state"] == "completed"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "after,last_event_id,expected", [(None, "17", "17"), (0, "17", "0"), (None, "invalid", None)]
)
async def test_events_keep_idle_and_successive_turns_open_without_model_timeout(
    bridge,
    monkeypatch,
    after,
    last_event_id,
    expected,
):
    """Heartbeat and terminal frames stay on one resumable, read-timeout-free connection."""
    frames = [
        b": heartbeat\n\n",
        b'id: 18\nevent: agent\ndata: {"type":"turn_finished"}\n\n',
        b'id: 19\nevent: agent\ndata: {"type":"turn_started"}\n\n',
    ]
    requests = []
    closed = asyncio.Event()

    class Stream(httpx.AsyncByteStream):
        """Keep the subscription live after the test's frames have been delivered."""

        async def __aiter__(self):
            for frame in frames:
                yield frame
            await asyncio.Event().wait()

        async def aclose(self):
            closed.set()

    async def upstream(request):
        requests.append(request)
        return httpx.Response(200, stream=Stream())

    monkeypatch.setattr(
        agent_bridge.httpx,
        "AsyncClient",
        lambda **kwargs: bridge.original_client(
            transport=httpx.MockTransport(upstream),
            **kwargs,
        ),
    )
    request = Request({"type": "http", "headers": [(b"last-event-id", last_event_id.encode())]})
    response = await agent_bridge.agent_events(
        bridge.workspace.id,
        bridge.session_id,
        bridge.db,
        bridge.user,
        request,
        after=after,
    )
    assert response.media_type == "text/event-stream"
    bridge.db.close.assert_called_once()
    assert response.headers["x-accel-buffering"] == "no"
    assert response.headers["cache-control"] == "no-cache"
    try:
        assert [await anext(response.body_iterator) for _ in frames] == [
            frame.decode() for frame in frames
        ]
    finally:
        await response.body_iterator.aclose()
    assert closed.is_set()
    assert requests[0].url.path == f"/sessions/{bridge.session_id}/events"
    assert requests[0].url.params.get("after") == expected
    assert requests[0].extensions["timeout"] == {
        "connect": 5,
        "read": None,
        "write": None,
        "pool": None,
    }
    bridge.control.assert_not_called()


@pytest.mark.asyncio
async def test_invalid_commands_never_reach_the_private_service(bridge):
    """Reject malformed turn identity and pagination before touching a runtime."""
    for suffix, method, kwargs in [
        ("turns", "POST", {"json": {"turn_id": "invalid", "text": "Hello"}}),
        ("turns", "POST", {"json": {"turn_id": str(uuid.uuid4()), "text": ""}}),
        ("cancel", "POST", {"json": {}}),
        ("messages", "GET", {"params": {"before": 0}}),
        ("events", "GET", {"params": {"after": -1}}),
    ]:
        params = {"session_id": bridge.session_id, **kwargs.pop("params", {})}
        response = await bridge.client.request(
            method, f"{bridge.prefix}/{suffix}", params=params, **kwargs
        )
        assert response.status_code == 422
    assert not bridge.requests
    bridge.container.assert_not_called()
    bridge.control.assert_not_called()


def test_runtime_progress_schema_is_typed_and_excludes_raw_system_metadata():
    """Expose verified activity without adding raw SDK configuration to OpenAPI."""
    schema = AgentSnapshot.model_json_schema()
    progress = schema["$defs"]["AgentRuntimeStatus"]
    assert set(progress["properties"]["phase"]["enum"]) == {
        "initializing",
        "waiting_model",
        "responding",
        "thinking",
        "tool_running",
        "waiting_user",
        "compacting",
        "retrying",
        "rate_limited",
    }
    status = {
        "turn_id": "active-turn",
        "phase": "retrying",
        "source": "sdk",
        "updated_at": "2026-12-08T03:30:00Z",
        "retry_attempt": 2,
        "max_retries": 6,
        "retry_delay_ms": 3000,
        "http_status": 503,
    }
    payload = AgentSnapshot.model_validate(
        {
            "session_id": "owned",
            "cursor": 1,
            "messages": [],
            "active_turn": {"turn_id": "active-turn", "state": "running"},
            "runtime_status": {**status, "raw": {"env": {"api_key": "never-public"}}},
        }
    ).model_dump(exclude_unset=True)
    assert payload["runtime_status"] == status
    assert "never-public" not in str(payload)


@pytest.mark.asyncio
async def test_runtime_progress_is_shared_active_metadata_and_does_not_prevent_withdrawal(bridge):
    """Readers share current progress while a status-only stopped turn still withdraws."""
    turn_id = str(uuid.uuid4())
    params = {"session_id": bridge.session_id}
    accepted = await bridge.client.post(
        f"{bridge.prefix}/turns",
        params=params,
        json={"turn_id": turn_id, "text": "Only status has been received"},
    )
    assert accepted.status_code == 202
    executor = await _executor(bridge)
    await executor.emit(
        {
            "type": "runtime_status",
            "runtime_status": {
                "phase": "retrying",
                "source": "sdk",
                "retry_attempt": 2,
                "max_retries": 6,
                "retry_delay_ms": 3000,
                "http_status": 503,
                "raw": {"runtime_token": "must-not-escape"},
            },
        }
    )
    first = await bridge.client.get(f"{bridge.prefix}/messages", params=params)
    second = await bridge.client.get(f"{bridge.prefix}/messages", params=params)
    assert first.status_code == second.status_code == 200
    status = first.json()["runtime_status"]
    assert status == second.json()["runtime_status"]
    assert status["turn_id"] == turn_id and status["phase"] == "retrying"
    assert status["retry_attempt"] == 2 and status["http_status"] == 503
    assert status["updated_at"]
    assert "raw" not in status and "must-not-escape" not in first.text
    assert [row["id"] for row in first.json()["messages"]] == [turn_id]
    assert not bridge.store.turn(turn_id)["meaningful"]
    progress = [
        event
        for event in bridge.store.events(bridge.session_id, 0)
        if event["type"] == "runtime_status"
    ]
    assert progress and progress[-1]["runtime_status"] == status
    assert "must-not-escape" not in str(progress)
    cancelled = await bridge.client.post(
        f"{bridge.prefix}/cancel",
        params=params,
        json={"turn_id": turn_id},
    )
    assert cancelled.status_code == 200
    await _settled(bridge, turn_id)
    final = (await bridge.client.get(f"{bridge.prefix}/messages", params=params)).json()
    assert final["runtime_status"] is None and final["active_turn"] is None
    assert final["messages"] == []
    assert bridge.store.turn(turn_id)["withdrawn"]
