"""Verify runtime credential renewal without restarting an adapter or extending TTLs."""

import asyncio
import uuid
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy.dialects import postgresql
from sqlmodel import Session, SQLModel, create_engine

from app import models
from app.api import deps
from app.core import security
from app.services import credential_broker


class MemoryRedis:
    """Model broker mappings and revocation indexes without a Redis server."""

    def __init__(self):
        self.values = {}
        self.sets = {}
        self.ttls = {}

    def pipeline(self):
        return self

    def set(self, key, value, ex):
        self.values[key] = value
        self.ttls[key] = ex
        return self

    def get(self, key):
        return self.values.get(key)

    def sadd(self, key, value):
        self.sets.setdefault(key, set()).add(value)
        return self

    def expire(self, key, ttl):
        self.ttls[key] = ttl
        return self

    def smembers(self, key):
        return self.sets.get(key, set())

    def delete(self, key):
        self.values.pop(key, None)
        self.sets.pop(key, None)
        return self

    def execute(self):
        return []


@pytest.fixture
def broker(monkeypatch):
    """Keep the broker's real encrypted payload path with an isolated backing store."""
    redis = MemoryRedis()
    monkeypatch.setattr(credential_broker, "get_sync_redis", lambda: redis)
    mint = Mock(side_effect=["access-one", "access-two", "access-three"])
    monkeypatch.setattr(security, "create_access_token", mint)
    return redis, mint


def issue(*, user_id, task_id, builtin=True):
    """Issue credentials just as an authorized runtime route would."""
    return credential_broker.issue_token(
        provider_type="openai",
        base_url="https://gateway/original-browser-token/v1" if builtin else "https://custom/v1",
        upstream_url_template="https://gateway/{accessToken}/v1" if builtin else "",
        api_key="secret",
        user_id=user_id,
        task_id=task_id,
        workspace_id=uuid.UUID(int=5),
        session_id="persisted-session",
        model="test-model",
        ttl=120,
    )


def test_builtin_urls_are_resolved_with_fresh_credentials_on_every_call(broker):
    """An adapter can keep its opaque token as the browser login token ages."""
    redis, mint = broker
    user_id, task_id = uuid.uuid4(), uuid.uuid4()
    token = issue(user_id=user_id, task_id=task_id)
    first = credential_broker.resolve_token(token)
    second = credential_broker.resolve_token(token)
    assert first["base_url"] == "https://gateway/access-one/v1"
    assert second["base_url"] == "https://gateway/access-two/v1"
    assert first["api_key"] == "secret"
    assert first["session_id"] == "persisted-session"
    assert mint.call_count == 2
    assert all(value == 120 for value in redis.ttls.values())


def test_expired_mapping_is_not_revived_by_upstream_url_resolution(broker):
    """Fresh upstream JWTs cannot keep an expired broker capability alive."""
    redis, mint = broker
    token = issue(user_id=uuid.uuid4(), task_id=uuid.uuid4())
    redis.values.clear()
    assert credential_broker.resolve_token(token) is None
    mint.assert_not_called()


def test_custom_urls_are_never_treated_as_trusted_builtin_templates(broker):
    """Only a persisted builtin provider is allowed to receive a platform JWT."""
    _, mint = broker
    token = issue(user_id=uuid.uuid4(), task_id=uuid.uuid4(), builtin=False)
    payload = credential_broker.resolve_token(token)
    assert payload["base_url"] == "https://custom/v1"
    assert "upstream_url_template" not in payload
    mint.assert_not_called()


def test_revocation_removes_the_renewable_mapping_without_resurrecting_it(broker):
    """On-demand URL resolution cannot revive a revoked broker capability."""
    _, mint = broker
    user_id, task_id = uuid.uuid4(), uuid.uuid4()
    token = issue(user_id=user_id, task_id=task_id)
    assert credential_broker.revoke_user_tokens(user_id) == 1
    assert credential_broker.resolve_token(token) is None
    mint.assert_not_called()


@pytest.fixture
def endpoint(monkeypatch, broker, tmp_path):  # noqa: ARG001 - broker installs token dependencies.
    """Exercise the real renewal handler against owner-scoped fake persistence."""
    from app.api.llm4ad import paper_runtime as runtime

    owner = SimpleNamespace(id=uuid.uuid4(), is_active=True)
    workspace = SimpleNamespace(
        id=uuid.uuid4(),
        user_id=owner.id,
        analysis_provider_id=uuid.uuid4(),
        analysis_model_name="bound-model",
    )
    provider = SimpleNamespace(
        type="openai",
        base_url="https://gateway/{accessToken}/v1",
        is_builtin=True,
        api_key="upstream-secret",
        auth_token="",
        timeout=30,
    )
    run = SimpleNamespace(
        id=runtime._native_run_id(workspace.id, "workflow"),
        session_id="persisted-session",
        request_payload={"native_runtime": "agent_bridge"},
        status="running",
    )
    objects = {runtime.PaperWorkspace: workspace, runtime.LLMProvider: provider}
    db = Mock()
    db.get.side_effect = lambda model, _id: objects.get(model)
    db.exec.return_value = SimpleNamespace(all=lambda: [run], one=lambda: workspace.id)
    forbidden = Mock(
        side_effect=AssertionError("Renewal must not mutate source, profile, container or activity")
    )
    for name in ("add", "commit", "refresh", "flush", "delete"):
        setattr(db, name, forbidden)
    for name in (
        "ensure_paper_workspace_container",
        "ensure_paper_protocol_adapter",
        "touch_paper_workspace_active",
        "_wait_until_ready",
    ):
        monkeypatch.setattr(runtime, name, forbidden)
    for name in (
        "sync_paper_workspace_source",
        "sync_paper_workspace_reviews",
        "sync_paper_workspace_rebuttal_context",
    ):
        monkeypatch.setattr(runtime.paper_service, name, forbidden)
    monkeypatch.setattr(runtime.httpx, "AsyncClient", forbidden)
    validate = Mock()
    monkeypatch.setattr(runtime.knowledge_service, "validate_parser_binding", validate)
    needs_restart = Mock(return_value=False)
    monkeypatch.setattr(runtime, "paper_workspace_runtime_needs_restart", needs_restart)
    issued = Mock(wraps=credential_broker.issue_token)
    monkeypatch.setattr(credential_broker, "issue_token", issued)
    source = tmp_path / "proposal.typ"
    source.write_text("Uncommitted user edits", encoding="utf-8")
    return SimpleNamespace(
        runtime=runtime,
        owner=owner,
        workspace=workspace,
        provider=provider,
        run=run,
        db=db,
        objects=objects,
        forbidden=forbidden,
        validate=validate,
        issued=issued,
        source=source,
        needs_restart=needs_restart,
    )


@pytest.mark.parametrize("missing", [False, True])
def test_renew_endpoint_rejects_nonowners_before_issuing_credentials(endpoint, missing):
    """Neither unknown workspaces nor another owner's workspace grants model credentials."""
    from fastapi import HTTPException

    if missing:
        endpoint.objects[endpoint.runtime.PaperWorkspace] = None
    else:
        endpoint.workspace.user_id = uuid.uuid4()
    with pytest.raises(HTTPException) as rejected:
        asyncio.run(
            endpoint.runtime.renew_runtime_session(
                endpoint.workspace.id,
                endpoint.db,
                endpoint.owner,
            )
        )
    assert rejected.value.status_code == 404
    endpoint.issued.assert_not_called()
    endpoint.validate.assert_not_called()
    endpoint.needs_restart.assert_not_called()
    endpoint.forbidden.assert_not_called()


def test_renew_endpoint_signals_stopped_runtime_without_issuing_credentials(endpoint):
    """The browser must reopen a stopped workspace before reconnecting."""
    endpoint.needs_restart.return_value = True
    assert asyncio.run(
        endpoint.runtime.renew_runtime_session(
            endpoint.workspace.id,
            endpoint.db,
            endpoint.owner,
        )
    ) == {"renewed": False}
    endpoint.needs_restart.assert_called_once_with(endpoint.workspace.id)
    endpoint.issued.assert_not_called()
    endpoint.forbidden.assert_not_called()


def test_renew_endpoint_rebinds_expired_channel_without_changing_running_work(endpoint, broker):
    """Authenticated renewal restores only the existing opaque model channel."""
    redis, _ = broker
    workspace_before, run_before = deepcopy(vars(endpoint.workspace)), deepcopy(vars(endpoint.run))
    opaque_tokens = []
    for access_token in ("access-one", "access-two"):
        assert asyncio.run(
            endpoint.runtime.renew_runtime_session(
                endpoint.workspace.id,
                endpoint.db,
                endpoint.owner,
            )
        ) == {"renewed": True}
        binding = endpoint.issued.call_args.kwargs
        opaque_tokens.append(binding["token"])
        assert binding["upstream_url_template"] == endpoint.provider.base_url
        assert binding["ttl"] == endpoint.runtime._RUNTIME_SESSION_TTL_SECONDS + 600
        assert binding["task_id"] == endpoint.run.id
        assert binding["model"] == "bound-model"
        assert (
            credential_broker.resolve_token(binding["token"])["base_url"]
            == f"https://gateway/{access_token}/v1"
        )
        assert binding["workspace_id"] == endpoint.workspace.id
        assert binding["session_id"] == endpoint.run.session_id
        redis.values.clear()
    assert opaque_tokens[0] == opaque_tokens[1]
    assert vars(endpoint.workspace) == workspace_before and vars(endpoint.run) == run_before
    assert endpoint.source.read_text(encoding="utf-8") == "Uncommitted user edits"
    endpoint.forbidden.assert_not_called()


def test_renew_endpoint_checks_current_provider_access_before_renewal(endpoint):
    """A revoked model binding cannot mint a new broker capability."""
    from fastapi import HTTPException

    endpoint.validate.side_effect = HTTPException(status_code=403, detail="Binding revoked")
    with pytest.raises(HTTPException) as rejected:
        asyncio.run(
            endpoint.runtime.renew_runtime_session(
                endpoint.workspace.id,
                endpoint.db,
                endpoint.owner,
            )
        )
    assert rejected.value.status_code == 403
    endpoint.issued.assert_not_called()
    endpoint.forbidden.assert_not_called()


@pytest.mark.parametrize("configured_owner", [None, "client", "proxy", "unsupported"])
@pytest.mark.usefixtures("broker")
def test_renewal_preserves_the_configured_retry_owner(endpoint, configured_owner):
    """Legacy and accepted profiles retain their own retry budget during renewal."""
    if configured_owner is not None:
        endpoint.run.request_payload["model_retry_owner"] = configured_owner
    before = deepcopy(vars(endpoint.run))
    asyncio.run(
        endpoint.runtime.renew_runtime_session(endpoint.workspace.id, endpoint.db, endpoint.owner)
    )
    binding = endpoint.issued.call_args.kwargs
    expected = "client" if configured_owner == "client" else "proxy"
    assert binding["retry_owner"] == expected
    restored = credential_broker.resolve_token(binding["token"])
    assert restored.get("retry_owner", "proxy") == expected
    assert vars(endpoint.run) == before
    endpoint.forbidden.assert_not_called()


def test_renewal_retains_the_configured_model_when_workspace_selection_changes(endpoint):
    """Renewing an old adapter must not switch its active opaque model channel."""
    endpoint.run.provider_id = endpoint.workspace.analysis_provider_id
    endpoint.run.model_name = "configured-model"
    endpoint.workspace.analysis_model_name = "newly-selected-model"
    asyncio.run(
        endpoint.runtime.renew_runtime_session(endpoint.workspace.id, endpoint.db, endpoint.owner)
    )
    assert endpoint.issued.call_args.kwargs["model"] == "configured-model"
    assert endpoint.workspace.analysis_model_name == "newly-selected-model"
    endpoint.forbidden.assert_not_called()


def test_renew_endpoint_does_not_mint_platform_jwts_for_custom_providers(endpoint, broker):
    """Custom channels retain their own URL and secret on authorized renewal."""
    _, mint = broker
    endpoint.provider.is_builtin = False
    endpoint.provider.base_url = "https://custom/v1"
    asyncio.run(
        endpoint.runtime.renew_runtime_session(
            endpoint.workspace.id,
            endpoint.db,
            endpoint.owner,
        )
    )
    binding = endpoint.issued.call_args.kwargs
    assert binding["upstream_url_template"] == ""
    payload = credential_broker.resolve_token(binding["token"])
    assert payload["base_url"] == "https://custom/v1"
    assert payload["api_key"] == "upstream-secret"
    mint.assert_not_called()
    endpoint.forbidden.assert_not_called()


def test_renew_http_response_exposes_no_cookie_or_model_capability(endpoint):
    """The owned HTTP renewal route returns status while keeping credentials server-side."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api import deps

    app = FastAPI()
    app.include_router(endpoint.runtime.router)
    app.dependency_overrides[deps.get_db] = lambda: endpoint.db
    app.dependency_overrides[deps.get_current_user] = lambda: endpoint.owner
    with TestClient(app) as client:
        response = client.post(f"/papers/workspaces/{endpoint.workspace.id}/runtime-session/renew")
    assert response.status_code == 200
    assert response.json() == {"renewed": True}
    assert "set-cookie" not in response.headers
    assert not response.cookies
    endpoint.issued.assert_called_once()
    endpoint.validate.assert_called_once_with(endpoint.provider, endpoint.owner.id, "bound-model")
    endpoint.forbidden.assert_not_called()


@pytest.mark.parametrize("configured_owner", [None, "client"])
def test_renewal_locks_and_refreshes_stale_runs_until_request_session_closes(
    endpoint, monkeypatch, configured_owner
):
    """Refresh a cached legacy identity under row locks held through broker issuance."""
    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        engine,
        tables=[
            model.__table__
            for model in (
                models.User,
                models.LLMProvider,
                models.PaperWorkspace,
                models.PaperSourceVersion,
                models.PaperReview,
                models.PaperAgentRun,
            )
        ],
    )
    provider = models.LLMProvider(
        id=endpoint.workspace.analysis_provider_id,
        user_id=endpoint.owner.id,
        name="Synthetic provider",
        model="bound-model",
        type=models.ProviderType.OPENAI,
        base_url="https://custom.invalid/v1",
        api_key="synthetic-key",
    )
    workspace = models.PaperWorkspace(
        id=endpoint.workspace.id,
        user_id=endpoint.owner.id,
        title="Configured retry owner",
        mode="proposal",
        analysis_provider_id=provider.id,
        analysis_model_name="bound-model",
    )
    run = models.PaperAgentRun(
        id=endpoint.run.id,
        workspace_id=workspace.id,
        run_kind="research_workflow",
        session_id=endpoint.run.session_id,
        provider_id=provider.id,
        model_name="bound-model",
        request_payload={"native_runtime": "agent_bridge"},
    )
    with Session(engine) as writer:
        writer.add(provider)
        writer.add(workspace)
        writer.add(run)
        writer.commit()
    monkeypatch.setattr(deps, "engine", engine)
    dependency = deps.get_db()
    reader = next(dependency)
    try:
        cached = reader.get(models.PaperAgentRun, endpoint.run.id)
        assert "model_retry_owner" not in cached.request_payload
        with Session(engine) as writer:
            changed = writer.get(models.PaperAgentRun, endpoint.run.id)
            if configured_owner is not None:
                changed.request_payload = {
                    **changed.request_payload,
                    "model_retry_owner": configured_owner,
                }
                writer.add(changed)
                writer.commit()
        execute = Mock(wraps=reader.exec)
        monkeypatch.setattr(reader, "exec", execute)
        issued = endpoint.issued

        def issue_under_lock(**kwargs):
            assert reader.in_transaction()
            return issued(**kwargs)

        monkeypatch.setattr(credential_broker, "issue_token", issue_under_lock)
        assert asyncio.run(
            endpoint.runtime.renew_runtime_session(endpoint.workspace.id, reader, endpoint.owner)
        ) == {"renewed": True}
        assert issued.call_args.kwargs["retry_owner"] == (configured_owner or "proxy")
        statements = [call.args[0] for call in execute.call_args_list]
        run_query = next(
            statement for statement in statements if "FROM paper_agent_run" in str(statement)
        )
        workspace_query = next(
            statement for statement in statements if "FROM paper_workspace" in str(statement)
        )
        assert "FOR UPDATE" in str(run_query.compile(dialect=postgresql.dialect()))
        assert "FOR UPDATE" in str(workspace_query.compile(dialect=postgresql.dialect()))
        assert run_query.get_execution_options().get("populate_existing") is True
        assert reader.in_transaction()
    finally:
        dependency.close()
    assert not reader.in_transaction()
    engine.dispose()
