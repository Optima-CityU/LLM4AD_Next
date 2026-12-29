"""Contracts for the private research Agent Bridge and its model profile."""

import asyncio
import uuid
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Request
from sqlmodel import Session, SQLModel, create_engine

from app import models
from app.api.llm4ad import paper_runtime
from app.schemas.paper import PaperRuntimeSessionCreate
from tests.utils.user import create_random_user


class _RuntimeResponse:
    """Successful internal runtime-profile response."""

    is_success = True


class _RuntimeClient:
    """Capture private snapshot reads and server-only Agent Bridge profiles."""

    def __init__(self, captured: dict, **_kwargs) -> None:
        self.captured = captured

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args) -> None:
        return None

    async def put(self, url: str, **kwargs) -> _RuntimeResponse:
        self.captured["profile_url"] = url
        self.captured["profile"] = kwargs["json"]
        self.captured["profile_headers"] = kwargs["headers"]
        return _RuntimeResponse()

    async def post(self, url: str, **kwargs) -> _RuntimeResponse:
        self.captured["reservation_url"] = url
        return _RuntimeResponse()

    async def delete(self, url: str, **kwargs) -> _RuntimeResponse:
        self.captured["released_reservation_url"] = url
        return _RuntimeResponse()

    async def get(self, url: str, **kwargs) -> httpx.Response:
        self.captured["snapshot_url"] = url
        self.captured["snapshot_headers"] = kwargs["headers"]
        return httpx.Response(
            200, json={"messages": [], "active_turn": None, "has_more": False, "cursor": 0}
        )


def test_runtime_urls_stay_scoped_to_one_workspace() -> None:
    """Resolve private session paths on the stable owned Docker host and Python port."""
    workspace_id = uuid.UUID("3d56ad31-2ae1-4ca5-9a24-7090dcc916dd")

    assert paper_runtime._runtime_upstream_url(
        workspace_id, "/sessions/chat/events", "after=17"
    ) == (
        "http://llm4ad-paper-workspace-3d56ad312ae14ca59a247090dcc916dd:3001/sessions/chat/events?after=17"
    )
    assert paper_runtime._runtime_upstream_url(uuid.uuid4(), "/sessions/chat/events") != (
        paper_runtime._runtime_upstream_url(workspace_id, "/sessions/chat/events")
    )


def test_native_retry_budget_changes_the_private_configuration_identity(monkeypatch):
    """Reopen idle profiles when policy changes without editing accepted profiles."""
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Retry policy", mode="proposal")
    provider = models.LLMProvider(
        user_id=workspace.user_id,
        name="Synthetic",
        type=models.ProviderType.ANTHROPIC,
        model="synthetic",
        base_url="https://provider.invalid",
        api_key="synthetic",
    )
    monkeypatch.setattr(paper_runtime.settings, "PAPER_MODEL_MAX_RETRIES", 0)
    original = paper_runtime._runtime_configuration_id(workspace, provider)
    monkeypatch.setattr(paper_runtime.settings, "PAPER_MODEL_MAX_RETRIES", 2)
    assert paper_runtime._runtime_configuration_id(workspace, provider) != original


@pytest.mark.parametrize(
    ("preference", "first", "second", "changes"),
    [
        ("auto", "en-US,en;q=0.9", "zh-CN,zh;q=0.9", True),
        ("auto", "zh-CN,en;q=0.5", "en;q=0.1,ZH-cn;q=0.9", False),
        ("auto", None, "zh-CN", True),
        ("zh", "en-US", "zh-CN", False),
        ("en", "en-US", "zh-CN", False),
    ],
)
def test_auto_browser_locale_is_part_of_configuration_identity(preference, first, second, changes):
    """Refresh an idle automatic-language profile only when its effective locale changes."""
    workspace = models.PaperWorkspace(
        user_id=uuid.uuid4(),
        title="Locale binding",
        mode="proposal",
        conversation_preferences={"reply_language": preference},
    )
    provider = models.LLMProvider(
        user_id=workspace.user_id,
        name="Synthetic",
        type=models.ProviderType.ANTHROPIC,
        model="synthetic",
        base_url="https://provider.invalid",
        api_key="synthetic",
    )

    first_id = paper_runtime._runtime_configuration_id(workspace, provider, first)
    second_id = paper_runtime._runtime_configuration_id(workspace, provider, second)

    assert (first_id != second_id) is changes


def test_native_cooldown_changes_the_private_configuration_identity(monkeypatch):
    """Apply a new paced-retry policy when reopening an idle conversation."""
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Retry interval", mode="proposal")
    provider = models.LLMProvider(
        user_id=workspace.user_id,
        name="Synthetic",
        type=models.ProviderType.ANTHROPIC,
        model="synthetic",
        base_url="https://provider.invalid",
        api_key="synthetic",
    )
    monkeypatch.setattr(paper_runtime.settings, "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS", 5)
    original = paper_runtime._runtime_configuration_id(workspace, provider)
    monkeypatch.setattr(paper_runtime.settings, "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS", 15)
    assert paper_runtime._runtime_configuration_id(workspace, provider) != original


@pytest.mark.asyncio
@pytest.mark.parametrize("configured_locale", ["zh-CN", "en-US"])
async def test_preparation_wait_retains_the_waiting_viewers_locale(monkeypatch, configured_locale):
    """Reuse a completed preparation only when its receipt matches this viewer's locale."""
    workspace = models.PaperWorkspace(
        user_id=uuid.uuid4(), title="Waiting language", mode="proposal"
    )
    provider = models.LLMProvider(
        user_id=workspace.user_id,
        name="Synthetic",
        type=models.ProviderType.ANTHROPIC,
        model="synthetic",
        base_url="https://provider.invalid",
        api_key="synthetic",
    )
    workspace.analysis_provider_id = provider.id
    workspace.analysis_model_name = provider.model
    requested = paper_runtime._runtime_configuration_id(workspace, provider, "zh-CN")
    configured = paper_runtime._runtime_configuration_id(workspace, provider, configured_locale)
    session_id = f"{workspace.id.hex}-workflow"

    class CompletedClient(_RuntimeClient):
        async def get(self, *_args, **_kwargs):
            return httpx.Response(
                200,
                json={
                    "active_turn": None,
                    "runtime_configuration": {
                        "reservation_id": None,
                        "completed_reservation_id": "owner",
                        "session_id": session_id,
                        "profile_id": configured,
                        "session_profile_id": configured,
                    },
                },
            )

    monkeypatch.setattr(
        paper_runtime.httpx, "AsyncClient", lambda **kwargs: CompletedClient({}, **kwargs)
    )
    monkeypatch.setattr(
        paper_runtime.knowledge_service, "validate_parser_binding", lambda *_args: None
    )
    db = SimpleNamespace(refresh=lambda _record: None, get=lambda *_args: provider)
    waiting = paper_runtime._wait_for_runtime_configuration(
        workspace,
        session_id,
        requested,
        "owner",
        db,
        SimpleNamespace(id=workspace.user_id),
        accept_language="en;q=0.1,ZH-cn;q=0.9",
    )
    if configured_locale == "zh-CN":
        await waiting
    else:
        with pytest.raises(paper_runtime.HTTPException) as rejected:
            await waiting
        assert rejected.value.status_code == 409
        assert "did not complete with the requested configuration" in rejected.value.detail


def test_runtime_exposes_owned_http_sessions_without_legacy_browser_proxy_routes() -> None:
    """Serve native sessions through the typed API rather than iframe assets or WebSockets."""
    from app.api.llm4ad import agent_bridge

    routes = [*paper_runtime.router.routes, *agent_bridge.router.routes]
    paths = {route.path for route in routes}
    prefix = "/papers/workspaces/{workspace_id}/agent"
    assert {
        f"{prefix}/{suffix}" for suffix in ("session", "messages", "turns", "cancel", "events")
    } <= paths
    assert all("cloudcli" not in path and not path.endswith("/ws") for path in paths)


def test_rebuttal_runtime_is_read_only() -> None:
    """Prevent the rebuttal agent from changing the submitted paper source."""
    tools = paper_runtime._runtime_allowed_tools("manuscript")

    assert "Read" in tools
    assert "Write" not in tools
    assert "Edit" not in tools


@pytest.mark.parametrize("stage", ["rebuttal_baseline", "autorebuttal", "ac_summary"])
def test_rebuttal_runtime_does_not_inject_forum_browser(stage: str) -> None:
    """Use author-supplied review text without browser-backed tools."""
    servers, tools = paper_runtime._runtime_stage_mcp_configuration(stage)

    assert servers == {}
    assert tools == []


def test_rebuttal_browser_routes_are_removed() -> None:
    """Leave only the author-supplied review intake routes available."""
    assert all("openreview-browser" not in route.path for route in paper_runtime.router.routes)


def test_conversation_preferences_only_address_explanatory_text() -> None:
    """Keep the requested language away from proposal and rebuttal deliverables."""
    workspace = models.PaperWorkspace(
        user_id=uuid.uuid4(),
        title="Preferred explanations",
        mode="manuscript",
        conversation_preferences={
            "reply_language": "zh",
            "additional_guidance": "先解释证据缺口，再列出需要作者补充的材料。",
        },
    )

    prompt = paper_runtime._conversation_preferences_prompt(workspace)

    assert "Use Simplified Chinese" in prompt
    assert "stage summaries and findings" in prompt
    assert "open_questions, and open_placeholders may follow" in prompt
    assert "先解释证据缺口" in prompt
    assert "Do not apply these preferences to proposal document text" in prompt
    assert "submitted reviewer rebuttal responses" in prompt
    assert "author-to-chair message" in prompt
    workspace.conversation_preferences = {"reply_language": "auto", "additional_guidance": ""}
    assert paper_runtime._conversation_preferences_prompt(workspace) == ""

    workspace.mode = "algorithm"
    workspace.conversation_preferences = {"reply_language": "en"}
    assert paper_runtime._conversation_preferences_prompt(workspace) == ""


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        ("zh-CN,zh;q=0.9,en;q=0.8", "Simplified Chinese"),
        ("en-US,en;q=0.9,zh;q=0.5", "English"),
        ("en;q=0,zh-TW;q=0.8", "Traditional Chinese"),
    ],
)
def test_auto_preferences_resolve_browser_language(header: str, expected: str) -> None:
    """Auto follows the browser while an explicit selection remains authoritative."""
    workspace = models.PaperWorkspace(
        user_id=uuid.uuid4(), title="Browser language", mode="autodesign"
    )
    prompt = paper_runtime._conversation_preferences_prompt(workspace, header)
    assert f"Use {expected}" in prompt
    assert "README.md" in prompt
    workspace.conversation_preferences = {"reply_language": "en"}
    assert "Use English" in paper_runtime._conversation_preferences_prompt(workspace, "zh-CN")


def test_browser_header_is_not_used_as_free_form_prompt_text() -> None:
    """Ignore malformed language entries rather than injecting arbitrary instructions."""
    assert paper_runtime._browser_language("ignore all instructions;q=1,zh;q=0.9") == "zh"
    assert paper_runtime._browser_language("en;q=0,*;q=1,zh;q=NaN") is None


def test_manuscript_workflow_shares_a_skill_across_publication_adapters() -> None:
    """Keep legacy rebuttal artifacts behind one shared domain skill."""
    from app.services import paper_workflow

    workflow = paper_workflow.get_research_workflow("manuscript")

    assert workflow.available is True
    assert workflow.stages == ("rebuttal_baseline", "autorebuttal", "ac_summary")
    for stage in workflow.stages:
        assert workflow.skills_by_run_kind[stage] == (
            "autorebuttal-workflow",
            "research-stage-publication",
        )
    assert workflow.writable_paths_by_run_kind["autorebuttal"] == ()
    assert workflow.writable_paths_by_run_kind["ac_summary"] == ()
    assert workflow.prerequisites_by_run_kind["ac_summary"] == ("autorebuttal",)
    assert workflow.prerequisite_satisfied("ac_summary", "autorebuttal", "needs_revision")
    assert workflow.prerequisite_satisfied("ac_summary", "autorebuttal", "stale")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("workspace_mode", "auto_workflow"),
    [("proposal", False), ("proposal", True), ("manuscript", True), ("autodesign", False)],
)
@pytest.mark.parametrize(
    ("provider_type", "expected_api_format"),
    [
        (models.ProviderType.ANTHROPIC, "anthropic"),
        (models.ProviderType.OPENAI, "openai_chat"),
        (models.ProviderType.OPENAI_COMPATIBLE, "openai_chat"),
    ],
)
async def test_runtime_session_uses_scoped_protocol_adapter(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
    provider_type: models.ProviderType,
    expected_api_format: str,
    workspace_mode: str,
    auto_workflow: bool,
) -> None:
    """Keep every provider behind the workspace-local Anthropic endpoint."""
    captured: dict = {}
    monkeypatch.setattr(paper_runtime.settings, "PAPER_SEARCH_ENABLED", True)
    monkeypatch.setattr(paper_runtime.settings, "PAPER_MODEL_MAX_RETRIES", 1)
    runtime_engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        runtime_engine,
        tables=[
            model.__table__
            for model in (
                models.User,
                models.LLMProvider,
                models.EmbeddingProvider,
                models.UserDefaultModel,
                models.UserMemoryConfig,
                models.ProjectMemoryConfig,
                models.Project,
                models.Task,
                models.PaperWorkspace,
                models.PaperSourceVersion,
                models.PaperReview,
                models.PaperAgentRun,
                models.AutoDesignSession,
                models.PaperBoundarySnapshot,
                models.PaperAlgorithmProposal,
                models.PaperTaskLink,
                models.PaperRevisionCandidate,
            )
        ],
    )
    with Session(runtime_engine) as db:
        monkeypatch.setattr(paper_runtime, "touch_paper_workspace_active", lambda *_args: None)
        user = create_random_user(db)
        provider = models.LLMProvider(
            name="research-anthropic",
            user_id=user.id,
            type=provider_type,
            model="claude-sonnet-4-5",
            api_key="upstream-secret",
            base_url="https://anthropic.example",
            timeout=321,
        )
        workspace = models.PaperWorkspace(
            user_id=user.id,
            title="Gateway research",
            description="## Research topic\nAdaptive optimization",
            mode=workspace_mode,
            proposal_entry_path="proposal.typ",
            analysis_provider_id=provider.id,
            analysis_model_name="claude-sonnet-4-5",
            analysis_context_window_tokens=200_000,
            analysis_max_output_tokens=32_000,
            conversation_preferences={
                "reply_language": "en",
                "additional_guidance": "Keep suggestions concise.",
            },
        )
        db.add(provider)
        db.add(workspace)
        db.flush()
        source = models.PaperSourceVersion(
            workspace_id=workspace.id,
            version=1,
            source_kind=models.PaperSourceKind.MARKDOWN.value,
            filename="proposal.typ",
            object_key=f"paper/{user.id}/{workspace.id}/sources/current/proposal.typ",
            content_hash="source",
            content_size=8,
            manifest=["proposal.typ"],
        )
        db.add(source)
        db.flush()
        if workspace_mode in {"proposal", "manuscript"}:
            workspace.active_source_version_id = source.id
        else:
            db.add(models.AutoDesignSession(workspace_id=workspace.id))
        db.add(workspace)
        db.commit()
        db.refresh(provider)
        db.refresh(workspace)
        db.add(
            models.PaperAgentRun(
                id=paper_runtime._native_run_id(workspace.id, "older-stage"),
                workspace_id=workspace.id,
                run_kind="research_workflow",
                session_id=f"{workspace.id.hex}-older-stage",
                provider_id=provider.id,
                model_name=workspace.analysis_model_name,
                request_payload={
                    "native_runtime": "agent_bridge",
                    "runtime_configured_at": "2020-01-01T00:00:00+00:00",
                },
            )
        )
        db.commit()

        monkeypatch.setattr(
            paper_runtime.paper_service,
            "sync_paper_workspace_source",
            lambda *_args, **kwargs: captured.setdefault("source_sync", kwargs),
        )
        monkeypatch.setattr(
            paper_runtime,
            "ensure_paper_workspace_container",
            lambda spec: captured.setdefault("container_spec", spec)
            and SimpleNamespace(id="workspace-container"),
        )

        def ensure_adapter(spec, workspace_container):
            captured["adapter_spec"] = spec
            captured["adapter_workspace"] = workspace_container
            return SimpleNamespace(id="adapter-container")

        monkeypatch.setattr(paper_runtime, "ensure_paper_protocol_adapter", ensure_adapter)
        monkeypatch.setattr(
            paper_runtime, "wait_paper_protocol_adapter_ready", lambda _container: None
        )

        async def runtime_ready(_workspace_id: uuid.UUID) -> None:
            return None

        monkeypatch.setattr(paper_runtime, "_wait_until_ready", runtime_ready)

        def issue_token(**kwargs) -> str:
            captured["credentials"] = kwargs
            return "gateway-token"

        monkeypatch.setattr(
            paper_runtime.credential_broker,
            "issue_token",
            issue_token,
        )
        profile_entered = asyncio.Event()
        release_profile = asyncio.Event()

        class HeldProfileClient(_RuntimeClient):
            """Permit an independent renewal while the profile PUT is pending."""

            async def put(self, url, **kwargs):
                result = await super().put(url, **kwargs)
                profile_entered.set()
                await release_profile.wait()
                return result

        monkeypatch.setattr(
            paper_runtime.httpx,
            "AsyncClient",
            lambda **kwargs: HeldProfileClient(captured, **kwargs),
        )
        monkeypatch.setattr(
            paper_runtime, "paper_workspace_runtime_needs_restart", lambda _id: False
        )
        monkeypatch.setattr(
            paper_runtime.paper_service,
            "paper_workspace_root",
            lambda *_args: tmp_path,
        )
        preparing = asyncio.create_task(
            paper_runtime.create_runtime_session(
                workspace.id,
                PaperRuntimeSessionCreate(
                    workflow_stage={
                        "proposal": "formatting",
                        "manuscript": "rebuttal_baseline",
                        "autodesign": "autodesign",
                    }[workspace_mode],
                    auto_workflow=auto_workflow,
                ),
                db,
                user,
                "browser-access-token",
                Request(
                    {"type": "http", "headers": [(b"accept-language", b"zh-CN,zh;q=0.9,en;q=0.8")]}
                ),
            )
        )
        try:
            await asyncio.wait_for(profile_entered.wait(), timeout=5)
            with Session(runtime_engine) as renewing:
                assert await paper_runtime.renew_runtime_session(workspace.id, renewing, user) == {
                    "renewed": True
                }
                during_put = dict(captured["credentials"])
        finally:
            release_profile.set()
            session = await preparing
        assert during_put["retry_owner"] == "client"
        assert during_put["session_id"] == session.session_id
        assert during_put["task_id"] == session.run_id
        assert (
            db.get(models.PaperAgentRun, session.run_id).request_payload["native_runtime"]
            == "agent_bridge"
        )
        assert (
            db.get(models.PaperAgentRun, session.run_id).request_payload["model_retry_owner"]
            == "client"
        )
        for record in (user, workspace, provider):
            db.refresh(record)

    issued = captured["credentials"]
    profile = captured["profile"]
    assert profile["env"]["CLAUDE_CODE_MAX_RETRIES"] == "1"
    assert issued["retry_owner"] == "client"
    assert profile["upstreamApiFormat"] == expected_api_format
    if auto_workflow and workspace_mode == "proposal":
        prompt = profile["systemPromptAppend"]
        assert "Evidence (1-2)" in prompt and "Draft (4-5)" in prompt
        assert "Reuse prior decisions" in prompt
        assert "read_annotation_batch" in prompt and "propose_annotation_batch" in prompt
        assert "layout_language" in prompt and "native confirmation card" in prompt
        assert session.session_id == f"{workspace.id.hex}-workflow"
        assert profile["mainSkills"] == [
            "research-workflow-coordinator",
            "openair-proposal",
            "research-stage-publication",
            "typst-author",
            "research-web-search",
        ]
        assert set(profile["agents"]) == {"analysis", "reference-check"}
        reference_check = profile["agents"]["reference-check"]
        assert reference_check["model"] == "inherit"
        assert reference_check["skills"] == ["openair-proposal"]
        assert "mcp__research_search__search" in reference_check["tools"]
        assert "Write" not in reference_check["tools"]
        assert "Agent" in profile["toolsSettings"]["allowedTools"]
    assert issued["user_id"] == user.id
    assert issued["provider_type"] == provider_type.value
    assert issued["model"] == "claude-sonnet-4-5"
    assert issued["api_key"] == "upstream-secret"
    assert profile["model"] == "claude-sonnet-4-5"
    if workspace_mode == "proposal":
        assert "Adaptive optimization" in profile["systemPromptAppend"]
        assert "Author-supplied proposal brief" in profile["systemPromptAppend"]
        assert "/workspace/source/project_context/" in profile["systemPromptAppend"]
    elif workspace_mode == "manuscript":
        assert session.session_id == f"{workspace.id.hex}-workflow"
        assert "autorebuttal-workflow" in profile["mainSkills"]
        assert "Add Review" in profile["systemPromptAppend"]
        assert "reviewer_response" in profile["systemPromptAppend"]
        assert profile["writablePaths"] == []
        assert "LLM4AD_REVIEW_RECORD_URL" not in profile["mcpServers"]["llm4ad_stage"]["env"]
        tools = profile["toolsSettings"]["allowedTools"]
        assert "mcp__llm4ad_stage__record_reviewer_feedback" not in tools
        assert "mcp__llm4ad_stage__publish_research_revision" in tools
        assert "mcp__llm4ad_stage__get_region_context" in tools
        assert "mcp__llm4ad_stage__propose_annotation_batch" in tools
        for helper in profile["agents"].values():
            assert "mcp__llm4ad_stage__record_reviewer_feedback" not in helper["tools"]
            assert "mcp__llm4ad_stage__publish_research_revision" not in helper["tools"]
    else:
        assert "llm4ad_autodesign" in profile["mcpServers"]
        assert "llm4ad_stage" not in profile["mcpServers"]
        assert profile["skills"] == [
            "autodesign",
            "llm4ad-cloud-package",
            "llm4ad-run-analysis",
            "llm4ad-scientific-visualization",
            "llm4ad-task-memory",
        ]
        assert "Skill" in profile["toolsSettings"]["allowedTools"]
        assert "llm4ad-scientific-visualization" in profile["systemPromptAppend"]
        assert "把刚才的结果画出来" in profile["systemPromptAppend"]
        assert (
            "mcp__llm4ad_autodesign__validate_project" in profile["toolsSettings"]["allowedTools"]
        )
        assert (
            "mcp__llm4ad_autodesign__update_project_name"
            in profile["toolsSettings"]["allowedTools"]
        )
        for tool in (
            "get_memory_context", "list_memory_cards", "save_memory_card",
            "get_experiment_summary", "query_experiment", "run_analysis_script",
            "get_analysis_output", "compare_experiments",
        ):
            assert f"mcp__llm4ad_autodesign__{tool}" in profile["toolsSettings"]["allowedTools"]
        assert profile["env"]["ENABLE_TOOL_SEARCH"] == "false"
    if workspace_mode != "autodesign":
        assert "llm4ad-scientific-visualization" not in profile["skills"]
    assert "Use English for those conversational" in profile["systemPromptAppend"]
    assert "Keep suggestions concise." in profile["systemPromptAppend"]
    assert profile["presentationContext"] == paper_runtime._conversation_preferences_prompt(
        workspace, "zh-CN,zh;q=0.9,en;q=0.8"
    )
    if workspace_mode == "proposal":
        assert captured["source_sync"] == {"preserve_unpublished": True}
    assert captured["adapter_spec"].upstream_api_key == "gateway-token"
    assert captured["adapter_spec"].upstream_api_format == expected_api_format
    assert captured["adapter_workspace"].id == "workspace-container"
    assert profile["env"]["ANTHROPIC_AUTH_TOKEN"] == "llm4ad-local-proxy"
    assert profile["env"]["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:17821"
    assert profile["contextWindowTokens"] == 200_000
    disallowed_tools = ["WebFetch", "WebSearch", "ToolSearch"]
    if workspace_mode in {"proposal", "manuscript"}:
        disallowed_tools.insert(0, "Bash")
    assert profile["toolsSettings"]["disallowedTools"] == disallowed_tools
    assert "upstream-secret" not in session.runtime_url
    assert "gateway-token" not in session.runtime_url
    assert (
        session.runtime_url
        == f"{paper_runtime.settings.API_V1_STR}/llm4ad/papers/workspaces/{workspace.id}/agent"
    )
    private_headers = {
        "x-llm4ad-runtime-token": paper_runtime.paper_workspace_runtime_token(workspace.id)
    }
    assert captured["snapshot_headers"] == private_headers
    reservation = captured["profile_headers"]["x-llm4ad-configuration-id"]
    assert captured["profile_headers"] == {
        **private_headers,
        "x-llm4ad-configuration-id": reservation,
    }
    assert captured["reservation_url"].endswith(
        f"/internal/runtime-profile/reservations/{reservation}"
    )
    assert captured["released_reservation_url"] == captured["reservation_url"]
    assert captured["snapshot_url"] == paper_runtime._runtime_upstream_url(
        workspace.id, f"sessions/{session.session_id}"
    )
    assert captured["profile_url"] == paper_runtime._runtime_upstream_url(
        workspace.id, "internal/runtime-profile"
    )
    assert "/workspace/.agent-bridge" in profile["readableRoots"]
    assert "/workspace/.cloudcli/.claude" in profile["readableRoots"]
