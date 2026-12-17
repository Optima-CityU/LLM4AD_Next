"""Isolated tests of the paper bridge's official Python SDK boundary."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
from dataclasses import fields
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

MODULE_PATH = Path(__file__).resolve().parents[3] / "docker/paper-agent/agent_bridge_sdk.py"


@pytest.mark.parametrize("approved", [True, False])
async def test_final_document_confirmation_always_requires_native_user_permission(bridge, approved):
    """An allowlisted finalization tool cannot silently approve its own PDF."""
    tool = "mcp__llm4ad_stage__confirm_final_document"
    render_tool = "mcp__llm4ad_stage__render_final_document"
    bridge.executor.allowed.extend([tool, render_tool])
    bridge.executor.profile["mcpServers"] = {
        "llm4ad_stage": {"command": "python", "args": ["stage_bridge.py"]}
    }
    options = bridge.executor._options(None)
    assert tool not in options.allowed_tools and render_tool in options.allowed_tools
    value = {
        "source_version_id": "saved-source",
        "expected_source_hash": "hash",
        "build_id": "checked-build",
    }
    decisions = []

    async def answer(name, payload, tool_id):
        decisions.append((name, payload, tool_id))
        return {"approved": approved}

    bridge.executor.interaction = answer
    result = await pre(bridge, tool, value, tool_id="final-confirmation")
    assert result["hookSpecificOutput"]["permissionDecision"] == ("allow" if approved else "deny")
    again = await bridge.executor._permission(
        tool, value, SimpleNamespace(tool_use_id="final-confirmation", agent_id=None)
    )
    expected = (
        bridge.module.sdk.PermissionResultAllow
        if approved
        else bridge.module.sdk.PermissionResultDeny
    )
    assert isinstance(again, expected)
    assert decisions == [(tool, value, "final-confirmation")]


@pytest.fixture
def bridge(monkeypatch, tmp_path):
    """Load the adapter with SDK subprocess ownership replaced by a fake client."""
    monkeypatch.syspath_prepend(str(MODULE_PATH.parent))
    spec = importlib.util.spec_from_file_location("paper_agent_sdk_test", MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, module)
    spec.loader.exec_module(module)
    # The root environment can have an older SDK than the backend pin. The
    # exact-pin verification uses the real options and agent dataclasses.
    if "skills" not in {item.name for item in fields(module.sdk.ClaudeAgentOptions)}:
        monkeypatch.setattr(module.sdk, "ClaudeAgentOptions", SimpleNamespace)
    if "skills" not in {item.name for item in fields(module.sdk.AgentDefinition)}:
        monkeypatch.setattr(module.sdk, "AgentDefinition", SimpleNamespace)
    state = SimpleNamespace(
        instances=[], initial=[], on_query=None, on_interrupt=None, connect_gate=None
    )

    class FakeClient:
        """Model official receive_response stopping at each result."""

        def __init__(self, options):
            self.options = options
            self.queue = asyncio.Queue()
            self.connected = asyncio.Event()
            self.receiving = asyncio.Event()
            self.interrupts = 0
            self.stopped = []
            self.reads = 0
            self.closed = False
            self.prompts = []
            self.delivered = []
            state.instances.append(self)

        async def connect(self):
            self.owner = asyncio.current_task()
            self.connected.set()
            if state.connect_gate is not None:
                await state.connect_gate.wait()

        async def query(self, prompt):
            self.prompts.append(prompt)
            for item in state.initial:
                self.queue.put_nowait(item)
            if state.on_query:
                await state.on_query(self)

        async def receive_response(self):
            self.reads += 1
            self.receiving.set()
            while True:
                item = await self.queue.get()
                if isinstance(item, Exception):
                    raise item
                self.delivered.append(item)
                yield item
                if isinstance(item, module.sdk.ResultMessage):
                    return

        async def stop_task(self, task_id):
            self.stopped.append(task_id)
            self.queue.put_nowait(
                module.sdk.SystemMessage(
                    subtype="task_notification", data={"task_id": task_id, "status": "stopped"}
                )
            )

        async def interrupt(self):
            self.interrupts += 1
            if state.on_interrupt:
                await state.on_interrupt(self)
            else:
                self.queue.put_nowait(result(module, error=True, text="API499 interrupted"))

        async def disconnect(self):
            assert asyncio.current_task() is self.owner
            self.closed = True

    monkeypatch.setattr(module.sdk, "ClaudeSDKClient", FakeClient)
    root = tmp_path / "source"
    root.mkdir()
    profile = {
        "workspaceRoot": str(root),
        "env": {"CLAUDE_CONFIG_DIR": str(tmp_path / "config")},
        "model": "workspace-model",
        "writablePaths": ["sections/", "proposal.typ"],
        "toolsSettings": {
            "allowedTools": [
                "Read",
                "Write",
                "Edit",
                "Glob",
                "Grep",
                "Skill",
                "AskUserQuestion",
                "Agent",
            ]
        },
    }
    events, interactions = [], []

    async def emit(event):
        events.append(event)

    async def interaction(tool, value, tool_id):
        interactions.append((tool, value, tool_id))
        return None

    executor = module.ClaudeExecutor(profile, emit, interaction)
    return SimpleNamespace(
        module=module,
        state=state,
        root=root,
        profile=profile,
        events=events,
        interactions=interactions,
        emit=emit,
        executor=executor,
    )


@pytest.mark.parametrize("source", ["startup", "resume", "compact"])
async def test_presentation_context_reaches_native_session_hooks(bridge, source):
    """Reassert the accepted language after resume and compaction without losing file guards."""
    context = "Current preference: use Simplified Chinese for explanations, not submitted source."
    bridge.executor.profile["presentationContext"] = context
    options = bridge.executor._options("native-existing")
    callback = options.hooks["SessionStart"][0].hooks[0]
    data = {
        "hook_event_name": "SessionStart",
        "session_id": "native-existing",
        "transcript_path": "unchanged-history.jsonl",
        "cwd": str(bridge.root),
        "source": source,
    }
    output = await callback(data, None, {"signal": None})
    specific = output["hookSpecificOutput"]
    assert specific["hookEventName"] == "SessionStart"
    assert context in specific["additionalContext"]
    assert bridge.module._READ_AGAIN in specific["additionalContext"]
    assert options.resume == "native-existing"
    assert data["source"] == source
    assert not bridge.events and not bridge.interactions


async def test_presentation_context_is_prompt_context_not_author_text(bridge):
    """Use the prompt hook while keeping the original query and native resume identity exact."""
    context = "Follow browser zh-CN for chat. Preserve document language, IDs and source."
    prompt = "原始问题：请解释 /compact，不要修改原文。\n"
    bridge.executor.profile.update(
        presentationContext=context,
        systemPromptAppend="Unchanged system append",
        resumeAt="last-kept-native-uuid",
    )
    options = bridge.executor._options("native-existing")
    callback = options.hooks["UserPromptSubmit"][0].hooks[0]
    data = {
        "hook_event_name": "UserPromptSubmit",
        "session_id": "native-existing",
        "transcript_path": "unchanged-history.jsonl",
        "cwd": str(bridge.root),
        "prompt": prompt,
    }
    output = await callback(data, None, {"signal": None})
    assert output == {
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": context,
        }
    }
    assert data["prompt"] == prompt
    assert options.system_prompt["append"] == "Unchanged system append"
    assert options.extra_args["resume-session-at"] == "last-kept-native-uuid"
    assert options.fork_session
    bridge.state.initial = [result(bridge.module, session="native-existing")]
    await bridge.executor.run(prompt, "native-existing")
    assert bridge.state.instances[0].prompts == [prompt]
    assert bridge.state.instances[0].options.resume == "native-existing"


@pytest.mark.parametrize("context", [None, "", " \n ", {"language": "zh"}, 42])
async def test_missing_presentation_context_preserves_legacy_native_hooks(bridge, context):
    """Do not invent a locale or stringify malformed private presentation metadata."""
    bridge.executor.profile["presentationContext"] = context
    bridge.executor.profile["systemPromptAppend"] = "Legacy system instructions"
    options = bridge.executor._options("native-existing")
    session = await options.hooks["SessionStart"][0].hooks[0]({}, None, {})
    prompt = await options.hooks["UserPromptSubmit"][0].hooks[0]({}, None, {})
    assert session == {
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": bridge.module._READ_AGAIN,
        }
    }
    assert prompt == {}


async def test_presentation_hooks_keep_the_accepted_profile_copy(bridge):
    """Later viewer settings must not change an already constructed executor's language."""
    context = "Accepted language: Simplified Chinese."
    profile = {**bridge.profile, "presentationContext": context}
    executor = bridge.module.ClaudeExecutor(profile, bridge.emit, bridge.executor.interaction)
    profile["presentationContext"] = "Later viewer language: English."
    options = executor._options("native-existing")
    for event in ("SessionStart", "UserPromptSubmit"):
        output = await options.hooks[event][0].hooks[0]({}, None, {})
        assert context in output["hookSpecificOutput"]["additionalContext"]
        assert "Later viewer" not in output["hookSpecificOutput"]["additionalContext"]


async def test_presentation_hooks_use_the_official_sdk_control_protocol(bridge, monkeypatch):
    """Register and return context through the real SDK's hook control wire format."""
    from claude_agent_sdk._internal.client import InternalClient
    from claude_agent_sdk._internal.query import Query

    context = "Accepted zh-CN presentation only; preserve submitted document language."
    bridge.executor.profile["presentationContext"] = context
    options = bridge.executor._options("native-existing")
    hooks = InternalClient()._convert_hooks_to_internal_format(options.hooks)
    frames = []

    async def write(data):
        frames.append(json.loads(data))

    query = Query(SimpleNamespace(write=write), is_streaming_mode=True, hooks=hooks)
    initialized = []

    async def initialize(request, **_kwargs):
        initialized.append(request)
        return {}

    monkeypatch.setattr(query, "_send_control_request", initialize)
    await query.initialize()
    for event in ("SessionStart", "UserPromptSubmit"):
        callback_id = initialized[0]["hooks"][event][0]["hookCallbackIds"][0]
        await query._handle_control_request(
            {
                "type": "control_request",
                "request_id": event,
                "request": {
                    "subtype": "hook_callback",
                    "callback_id": callback_id,
                    "input": {"hook_event_name": event, "source": "compact", "prompt": "原始问题"},
                    "tool_use_id": None,
                },
            }
        )
        response = frames[-1]["response"]
        assert response["subtype"] == "success"
        specific = response["response"]["hookSpecificOutput"]
        assert specific["hookEventName"] == event
        assert context in specific["additionalContext"]
    assert not bridge.state.instances and not bridge.events


def result(module, *, session="native-session", error=False, text=None):
    """Create a result accepted by both the root SDK and the backend SDK pin."""
    return module.sdk.ResultMessage(
        subtype="success",
        duration_ms=1,
        duration_api_ms=1,
        is_error=error,
        num_turns=1,
        session_id=session,
        result=text,
        usage={"input_tokens": 12, "output_tokens": 7},
        total_cost_usd=0.1,
    )


@pytest.mark.asyncio
async def test_user_command_rejected_before_sdk_client_creation(bridge):
    """A direct executor caller cannot bypass the platform's text-only boundary."""
    with pytest.raises(ValueError, match="native commands are not supported"):
        await bridge.executor.run(" \n\ufeff/compact")
    assert not bridge.state.instances
    assert not bridge.events
    assert bridge.executor._owner is None
    bridge.state.initial = [result(bridge.module)]
    await bridge.executor.run("请解释 /compact 的含义")
    assert bridge.state.instances[0].prompts == ["请解释 /compact 的含义"]


@pytest.mark.parametrize("window", [None, 123456])
def test_automatic_compaction_keeps_native_skills_available(bridge, window, tmp_path):
    """Keep default auto-compaction without the CLI flag that disables Skills."""
    source = tmp_path / "skills"
    (source / "openair-proposal").mkdir(parents=True)
    (source / "openair-proposal" / "SKILL.md").write_text("Read existing proposal evidence.")
    bridge.executor.env["LLM4AD_SKILLS_ROOT"] = str(source)
    bridge.executor.profile["skills"] = ["openair-proposal"]
    if window is not None:
        bridge.executor.profile["contextWindowTokens"] = window
    options = bridge.executor._options(None)
    settings = json.loads(options.settings)
    assert settings["autoCompactEnabled"] is True
    assert settings.get("autoCompactWindow") == window
    assert options.skills == ["openair-proposal"]
    assert "Skill" in options.allowed_tools
    assert "disable-slash-commands" not in options.extra_args


def assistant(module, text, *, api_id="api-message", native_id="native-message", parent=None):
    """Construct a complete message with the pinned SDK's native identity fields."""
    message = module.sdk.AssistantMessage(
        content=[module.sdk.TextBlock(text=text)],
        model="workspace-model",
        parent_tool_use_id=parent,
    )
    message.message_id, message.uuid, message.session_id = api_id, native_id, "native-session"
    return message


def stream(module, event, *, parent=None):
    """Wrap an API stream event with a distinct SDK event UUID."""
    return module.sdk.StreamEvent(
        uuid=str(uuid4()), session_id="native-session", parent_tool_use_id=parent, event=event
    )


async def wait_for_client(bridge):
    """Wait for a client without arbitrary wall-clock sleeps."""
    async with asyncio.timeout(2):
        while not bridge.state.instances:
            await asyncio.sleep(0)
        client = bridge.state.instances[-1]
        await client.connected.wait()
        return client


async def pre(bridge, tool, value, *, tool_id="call-1", **context):
    """Call the registered hook with the same input fields as the pinned SDK."""
    return await bridge.executor._pre_tool(
        {
            "hook_event_name": "PreToolUse",
            "tool_name": tool,
            "tool_input": value,
            "tool_use_id": tool_id,
            **context,
        },
        tool_id,
        {},
    )


def denied(output):
    """Return whether a hook made an explicit permission denial."""
    return output.get("hookSpecificOutput", {}).get("permissionDecision") == "deny"


@pytest.fixture
def layout_bridge(bridge):
    """Bind one layout action while leaving broad research grants in the base profile."""
    source = str(uuid4())
    scratch = bridge.root.parent / ".research" / "drafts"
    bridge.adapter = scratch / "typesetting" / source / "layout.typ"
    bridge.finalization = {"source_version_id": source, "expected_source_hash": "saved-hash"}
    allowed = bridge.profile["toolsSettings"]["allowedTools"]
    allowed.extend(
        [
            "Task",
            "Bash",
            "NotebookEdit",
            "MultiEdit",
            "mcp__external__update",
            "mcp__llm4ad_stage__get_workflow_context",
            "mcp__llm4ad_stage__get_region_context",
            "mcp__llm4ad_stage__get_proposal_finalization",
            "mcp__llm4ad_stage__render_final_document",
            "mcp__llm4ad_stage__confirm_final_document",
            "mcp__llm4ad_stage__publish_research_revision",
            "mcp__llm4ad_stage__publish_stage_result",
            "mcp__llm4ad_stage__report_workflow_step",
            "mcp__llm4ad_stage__propose_region_change",
            "mcp__llm4ad_stage__propose_annotation_batch",
            "mcp__llm4ad_stage__read_annotation_batch",
            "mcp__llm4ad_stage__import_arxiv_paper",
        ]
    )
    bridge.profile.update(
        scratchRoot=str(scratch),
        layoutSourceVersionId=source,
        mcpServers={"llm4ad_stage": {"command": "stage"}, "external": {"command": "external"}},
        agents={"worker": {"description": "Worker", "prompt": "Investigate", "tools": allowed}},
    )
    bridge.executor = bridge.module.ClaudeExecutor(
        bridge.profile, bridge.emit, bridge.executor.interaction
    )
    return bridge


async def _check_layout_tool(bridge, tool, value, *, allowed=False, agent_id=None):
    """Check both SDK gates, including pre-approved tools that skip can_use_tool."""
    options = bridge.executor._options(None)
    tool_id = str(uuid4())
    callback = options.hooks["PreToolUse"][0].hooks[0]
    result = await callback(
        {"tool_name": tool, "tool_input": value, "agent_id": agent_id}, tool_id, {}
    )
    decision = await options.can_use_tool(
        tool, value, SimpleNamespace(tool_use_id=tool_id, agent_id=agent_id)
    )
    expected = (
        bridge.module.sdk.PermissionResultAllow
        if allowed
        else bridge.module.sdk.PermissionResultDeny
    )
    assert denied(result) == (not allowed), (tool, value)
    assert isinstance(decision, expected), (tool, value)
    assert not bridge.interactions


@pytest.mark.parametrize("tool", ["Write", "Edit"])
async def test_layout_writes_are_confined_to_one_adapter(layout_bridge, tool):
    """Allow creation and later adjustment without any other source or scratch write."""
    bridge = layout_bridge
    adapter = bridge.adapter
    await _check_layout_tool(bridge, tool, {"file_path": str(adapter)}, allowed=True)
    adapter.parent.mkdir(parents=True)
    adapter.write_text("layout")
    await _check_layout_tool(bridge, tool, {"file_path": str(adapter)}, allowed=True)
    relative = adapter.relative_to(bridge.root, walk_up=True)
    await _check_layout_tool(bridge, tool, {"file_path": str(relative)}, allowed=True)
    for path in (
        "proposal.typ",
        "sections/chapter.md",
        str(bridge.root / "sections" / "references.bib"),
        str(adapter.with_name("other.typ")),
        str(adapter.parent.parent / str(uuid4()) / "layout.typ"),
        str(adapter.parent.parent.parent / "layout.typ"),
        str(adapter / "extra.typ"),
        str(adapter.parent / ".." / "layout.typ"),
        str(adapter.parent / "extra" / ".." / "layout.typ"),
    ):
        await _check_layout_tool(bridge, tool, {"file_path": path})
    assert adapter.read_text() == "layout"


@pytest.mark.parametrize("redirect", ["parent", "symlink", "dangling", "hardlink", "directory"])
async def test_layout_adapter_cannot_redirect_writes(layout_bridge, redirect):
    """Reject an adapter alias even when it names another ordinarily writable file."""
    adapter = layout_bridge.adapter
    protected = layout_bridge.root / "proposal.typ"
    protected.write_text("preserve manuscript")
    adapter.parent.parent.mkdir(parents=True)
    if redirect == "parent":
        adapter.parent.symlink_to(layout_bridge.root, target_is_directory=True)
    else:
        adapter.parent.mkdir()
        if redirect == "hardlink":
            adapter.hardlink_to(protected)
        elif redirect == "directory":
            adapter.mkdir()
        else:
            adapter.symlink_to(protected if redirect == "symlink" else protected.with_name("new"))
    await _check_layout_tool(layout_bridge, "Write", {"file_path": str(adapter)})


def test_layout_sdk_options_remove_unrelated_capabilities(layout_bridge):
    """Expose only layout built-ins and keep conditional file grants out of auto-approval."""
    options = layout_bridge.executor._options("existing-conversation")
    assert options.resume == "existing-conversation"
    assert set(options.tools) == {"Read", "Grep", "Glob", "AskUserQuestion", "Write", "Edit"}
    assert not {"Write", "Edit", "AskUserQuestion"}.intersection(options.allowed_tools)
    assert set(options.mcp_servers) == {"llm4ad_stage"}
    assert not options.agents and not options.skills and not options.setting_sources
    assert options.permission_mode == "default"
    assert str(layout_bridge.adapter) in options.system_prompt["append"]


async def test_layout_turn_cannot_expand_the_base_profile(layout_bridge):
    """A session without scratch access cannot gain it by selecting a layout action."""
    bridge = layout_bridge
    bridge.profile.pop("scratchRoot")
    bridge.executor = bridge.module.ClaudeExecutor(
        bridge.profile, bridge.emit, bridge.executor.interaction
    )
    await _check_layout_tool(bridge, "Write", {"file_path": str(bridge.adapter)})


@pytest.mark.parametrize(
    "tool",
    [
        "Bash",
        "Agent",
        "Task",
        "Skill",
        "MultiEdit",
        "NotebookEdit",
        "mcp__external__update",
        "mcp__llm4ad_stage__publish_research_revision",
        "mcp__llm4ad_stage__publish_stage_result",
        "mcp__llm4ad_stage__report_workflow_step",
        "mcp__llm4ad_stage__propose_region_change",
        "mcp__llm4ad_stage__propose_annotation_batch",
        "mcp__llm4ad_stage__read_annotation_batch",
        "mcp__llm4ad_stage__import_arxiv_paper",
    ],
)
async def test_layout_does_not_delegate_or_publish(layout_bridge, tool):
    """No profile allowlist or interactive approval can grant unrelated mutations."""
    path = str(layout_bridge.adapter)
    await _check_layout_tool(layout_bridge, tool, {"file_path": path, "notebook_path": path})
    assert tool not in layout_bridge.executor._options(None).allowed_tools


@pytest.mark.parametrize("agent_type", ["worker", "general-purpose", None])
async def test_layout_helpers_can_only_read(layout_bridge, agent_type):
    """A resumed, built-in or unannounced worker cannot borrow owner grants."""
    bridge = layout_bridge
    if agent_type:
        await bridge.executor._subagent({"agent_id": "child", "agent_type": agent_type}, None, {})
    for tool, value in (
        ("Write", {"file_path": str(bridge.adapter)}),
        ("Edit", {"file_path": "proposal.typ"}),
        ("mcp__llm4ad_stage__render_final_document", bridge.finalization),
        ("mcp__llm4ad_stage__confirm_final_document", {**bridge.finalization, "build_id": "pdf"}),
        ("mcp__llm4ad_stage__publish_research_revision", {}),
    ):
        await _check_layout_tool(bridge, tool, value, agent_id="child")
    await _check_layout_tool(
        bridge, "Read", {"file_path": "proposal.typ"}, allowed=True, agent_id="child"
    )
    await _check_layout_tool(
        bridge, "mcp__llm4ad_stage__get_proposal_finalization", {}, allowed=True, agent_id="child"
    )


async def test_layout_child_without_agent_id_cannot_borrow_owner_writes(layout_bridge):
    """A native parent call alone identifies a child even before its worker ID is known."""
    result = await pre(
        layout_bridge,
        "Write",
        {"file_path": str(layout_bridge.adapter)},
        parent_tool_use_id="parent",
    )
    assert denied(result)
    assert not layout_bridge.interactions


async def test_layout_preserves_scoped_reads_and_rendering(layout_bridge):
    """Permit existing context tools and enforce the accepted version through render."""
    bridge = layout_bridge
    render = "mcp__llm4ad_stage__render_final_document"
    for tool, value in (
        ("Read", {"file_path": "proposal.typ"}),
        ("Read", {"file_path": str(bridge.adapter)}),
        ("Glob", {"pattern": "**/*.md"}),
        ("Grep", {"pattern": "chapter"}),
        ("mcp__llm4ad_stage__get_workflow_context", {}),
        ("mcp__llm4ad_stage__get_region_context", {}),
        ("mcp__llm4ad_stage__get_proposal_finalization", {}),
        (render, bridge.finalization),
        (render, {**bridge.finalization, "adapter_path": str(bridge.adapter)}),
    ):
        await _check_layout_tool(bridge, tool, value, allowed=True)
    await _check_layout_tool(bridge, "Read", {"file_path": "/etc/passwd"})
    await _check_layout_tool(
        bridge, render, {**bridge.finalization, "adapter_path": "proposal.typ"}
    )
    for tool in (render, "mcp__llm4ad_stage__confirm_final_document"):
        await _check_layout_tool(bridge, tool, {})
        await _check_layout_tool(
            bridge, tool, {**bridge.finalization, "source_version_id": str(uuid4())}
        )


@pytest.mark.parametrize("approved", [True, False])
async def test_layout_confirmation_still_requires_one_native_decision(layout_bridge, approved):
    """Use the regular author card once and preserve both approve and deny outcomes."""
    bridge = layout_bridge
    tool = "mcp__llm4ad_stage__confirm_final_document"
    value = {**bridge.finalization, "build_id": "checked-build"}

    async def answer(name, payload, tool_id):
        bridge.interactions.append((name, payload, tool_id))
        return {"approved": approved}

    bridge.executor.interaction = answer
    options = bridge.executor._options(None)
    assert tool not in options.allowed_tools
    output = await pre(bridge, tool, value, tool_id="confirm")
    assert output["hookSpecificOutput"]["permissionDecision"] == ("allow" if approved else "deny")
    result = await options.can_use_tool(tool, value, SimpleNamespace(tool_use_id="confirm"))
    assert isinstance(result, bridge.module.sdk.PermissionResultAllow) is approved
    assert bridge.interactions == [(tool, value, "confirm")]


async def test_layout_approval_cannot_be_used_with_a_different_source(layout_bridge):
    """Revalidate updated input in both callbacks before an approved tool executes."""
    bridge = layout_bridge
    tool = "mcp__llm4ad_stage__confirm_final_document"
    value = {**bridge.finalization, "build_id": "checked-build"}

    async def answer(_name, payload, _tool_id):
        return {"approved": True, "updatedInput": {**payload, "source_version_id": str(uuid4())}}

    bridge.executor.interaction = answer
    await _check_layout_tool(bridge, tool, value)


async def test_stream_and_full_message_upsert_preserves_native_uuid(bridge):
    """Deltas use a stable live ID; the final row also retains the native UUID."""
    m = bridge.module
    bridge.state.initial = [
        stream(m, {"type": "message_start", "message": {"id": "api-message"}}),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "Check"},
            },
        ),
        stream(
            m, {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello "}}
        ),
        stream(
            m, {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "author"}}
        ),
    ]
    task = asyncio.create_task(bridge.executor.run("unchanged prompt", None))
    client = await wait_for_client(bridge)
    async with asyncio.timeout(2):
        while len([e for e in bridge.events if e["type"].endswith("_delta")]) < 3:
            await asyncio.sleep(0)
    complete = assistant(m, "Hello author")
    complete.content.insert(0, m.sdk.ThinkingBlock(thinking="Check", signature="not-exposed"))
    client.queue.put_nowait(complete)
    client.queue.put_nowait(result(m))
    assert await task == "native-session"
    text = [e for e in bridge.events if e["type"] == "text_delta"]
    messages = [e["message"] for e in bridge.events if e["type"] == "message"]
    assert [e["text"] for e in text] == ["Hello ", "author"]
    assert {e["message_id"] for e in text} == {messages[-1]["id"]} == {"api-message"}
    assert messages[-1]["content"] == "Hello author"
    assert messages[-1]["native_message_id"] == "native-message"
    assert messages[0]["id"] == "api-message:thinking"
    assert "signature" not in json.dumps(bridge.events)
    assert client.prompts == ["unchanged prompt"] and client.closed


async def test_full_only_message_uses_sdk_uuid_and_emits_usage(bridge):
    """A non-streamed assistant row uses the actual transcript UUID."""
    bridge.state.initial = [assistant(bridge.module, "Complete"), result(bridge.module)]
    assert await bridge.executor.run("prompt", None) == "native-session"
    message = next(e["message"] for e in bridge.events if e["type"] == "message")
    assert message["id"] == message["native_message_id"] == "native-message"
    usage = next(e for e in bridge.events if e["type"] == "usage")
    assert usage["usage"]["output_tokens"] == 7
    assert usage["total_cost_usd"] == 0.1
    assert next(event for event in bridge.events if event["type"] != "runtime_status") == {
        "type": "native_session",
        "session_id": "native-session",
    }


async def test_split_assistant_blocks_keep_one_live_row_until_final(bridge):
    """A thinking full block cannot detach the subsequent text from its stream."""
    m = bridge.module
    thinking = assistant(m, "", native_id="thinking-native")
    thinking.content = [m.sdk.ThinkingBlock(thinking="Consider", signature="secret-signature")]
    bridge.state.initial = [
        stream(m, {"type": "message_start", "message": {"id": "api-message"}}),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "Consider"},
            },
        ),
        thinking,
        stream(
            m, {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "First. "}}
        ),
        assistant(m, "First. ", native_id="text-1"),
        stream(
            m, {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Second."}}
        ),
        assistant(m, "Second.", native_id="text-2"),
        result(m),
    ]
    await bridge.executor.run("prompt", None)
    text_deltas = [e for e in bridge.events if e["type"] == "text_delta"]
    full = [
        e["message"]
        for e in bridge.events
        if e["type"] == "message" and e["message"]["kind"] == "text"
    ]
    assert {e["message_id"] for e in text_deltas} == {m["id"] for m in full} == {"api-message"}
    assert full[-1]["content"] == "First. Second."
    assert full[-1]["native_message_id"] == "text-2"
    assert len(full) == 2


def parsed_thinking_event(bridge, event, *, parent=None):
    """Parse an actual pinned SDK stream envelope without bypassing its event contract."""
    from claude_agent_sdk._internal.message_parser import parse_message

    return parse_message(
        {
            "type": "stream_event",
            "uuid": str(uuid4()),
            "session_id": "native-session",
            "parent_tool_use_id": parent,
            "event": event,
        }
    )


async def thinking_block(bridge, api_id, text, *, index=0, parent=None, start_message=True):
    """Deliver real indexed thinking frames to one root or child SDK scope."""
    events = []
    if start_message:
        events.append({"type": "message_start", "message": {"id": api_id}})
    events.extend(
        [
            {
                "type": "content_block_start",
                "index": index,
                "content_block": {"type": "thinking", "thinking": ""},
            },
            {
                "type": "content_block_delta",
                "index": index,
                "delta": {"type": "thinking_delta", "thinking": text},
            },
        ]
    )
    for event in events:
        await bridge.executor._translate(parsed_thinking_event(bridge, event, parent=parent))


@pytest.mark.parametrize("parent", [None, "native-parent-call"])
async def test_thinking_row_completes_at_its_indexed_stop_before_full_message(bridge, parent):
    """A stopped thinking block is complete while the SDK turn and later text remain active."""
    await thinking_block(bridge, "api-thought", "Actual native thought", parent=parent)
    delta = next(event for event in bridge.events if event["type"] == "thinking_delta")
    assert delta.get("status") == "running"
    assert delta["message_id"] == "api-thought:thinking"
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 0}, parent=parent)
    )
    completed = [event["message"] for event in bridge.events if event["type"] == "message"]
    assert completed and completed[-1]["status"] == "completed"
    assert completed[-1]["content"] == "Actual native thought"
    assert completed[-1]["parent_tool_use_id"] == parent
    assert completed[-1]["id"] == delta["message_id"]
    assert not any(event["type"] == "turn_finished" for event in bridge.events)


async def test_thinking_stop_never_closes_another_child_or_content_block(bridge):
    """The same native block index in different API or parent scopes is independent."""
    await thinking_block(bridge, "root-api", "Root thought", index=1)
    await thinking_block(bridge, "child-api", "Child thought", index=1, parent="child-call")
    for event in (
        {"type": "content_block_stop", "index": 0},
        {"type": "content_block_stop", "index": 99},
    ):
        await bridge.executor._translate(parsed_thinking_event(bridge, event))
    assert not any(event["type"] == "message" for event in bridge.events)
    await bridge.executor._translate(
        parsed_thinking_event(
            bridge, {"type": "content_block_stop", "index": 1}, parent="child-call"
        )
    )
    ended = [event["message"] for event in bridge.events if event["type"] == "message"]
    assert len(ended) == 1 and ended[0]["id"] == "child-api:thinking"
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 1})
    )
    assert [event["message"]["id"] for event in bridge.events if event["type"] == "message"] == [
        "child-api:thinking",
        "root-api:thinking",
    ]


async def test_additional_indexed_thinking_and_late_full_blocks_do_not_aggregate(bridge):
    """Distinct real indices keep independent rows when full native messages arrive later."""
    m = bridge.module
    await thinking_block(bridge, "api-thought", "First thought", index=0)
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 0})
    )
    await thinking_block(bridge, "api-thought", "Second thought", index=2, start_message=False)
    deltas = [event for event in bridge.events if event["type"] == "thinking_delta"]
    assert [event["message_id"] for event in deltas] == [
        "api-thought:thinking",
        "api-thought:thinking:2",
    ]
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 2})
    )
    for text, identity in [("Second thought", "native-second"), ("First thought", "native-first")]:
        message = assistant(m, "", api_id="api-thought", native_id=identity)
        message.content = [m.sdk.ThinkingBlock(thinking=text, signature="private-signature")]
        await bridge.executor._translate(message)
        await bridge.executor._translate(message)
    rows = {
        event["message"]["id"]: event["message"]
        for event in bridge.events
        if event["type"] == "message"
    }
    assert set(rows) == {"api-thought:thinking", "api-thought:thinking:2"}
    assert rows["api-thought:thinking"]["content"] == "First thought"
    assert rows["api-thought:thinking"]["native_message_id"] == "native-first"
    assert rows["api-thought:thinking:2"]["content"] == "Second thought"
    assert rows["api-thought:thinking:2"]["native_message_id"] == "native-second"
    assert all(row["status"] == "completed" for row in rows.values())
    assert "private-signature" not in json.dumps(bridge.events)


async def test_full_thinking_message_without_stop_is_a_completion_fallback(bridge):
    """Full native blocks finish their existing streamed row without requiring a stop frame."""
    m = bridge.module
    await thinking_block(bridge, "api-thought", "Native thought", index=3)
    message = assistant(m, "", api_id="api-thought", native_id="native-thought")
    message.content = [m.sdk.ThinkingBlock(thinking="Native thought", signature="not-public")]
    await bridge.executor._translate(message)
    full = [event["message"] for event in bridge.events if event["type"] == "message"]
    assert full[-1]["id"] == "api-thought:thinking"
    assert full[-1].get("status") == "completed"


async def test_last_completed_root_thought_settles_only_its_thinking_phase(bridge):
    """One stopped row cannot clear another unfinished root row or a child-owned status."""
    bridge.executor._owner = asyncio.current_task()
    await thinking_block(bridge, "root-api", "First root", index=0)
    await thinking_block(bridge, "root-api", "Second root", index=2, start_message=False)
    await thinking_block(bridge, "child-api", "Child thought", parent="child-call")
    await bridge.executor._translate(
        parsed_thinking_event(
            bridge, {"type": "content_block_stop", "index": 0}, parent="child-call"
        )
    )
    assert bridge.executor._last_runtime_status["phase"] == "thinking"
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 0})
    )
    assert bridge.executor._last_runtime_status["phase"] == "thinking"
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 2})
    )
    assert bridge.executor._last_runtime_status["phase"] == "waiting_model"


async def test_empty_known_root_thinking_stop_settles_without_a_reasoning_row(bridge):
    """Unknown stop indices do nothing, while a known empty thinking block can finish."""
    bridge.executor._owner = asyncio.current_task()
    for event in [
        {"type": "message_start", "message": {"id": "empty-api"}},
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "thinking", "thinking": ""},
        },
        {"type": "content_block_stop", "index": 99},
    ]:
        await bridge.executor._translate(parsed_thinking_event(bridge, event))
    assert bridge.executor._last_runtime_status["phase"] == "thinking"
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 0})
    )
    assert bridge.executor._last_runtime_status["phase"] == "waiting_model"
    assert not any(event["type"] == "message" for event in bridge.events)


async def test_full_thinking_settles_root_without_overriding_newer_or_child_phases(bridge):
    """A late full thinking block is completion evidence, not new current thinking."""
    m = bridge.module
    bridge.executor._owner = asyncio.current_task()
    await thinking_block(bridge, "root-api", "Root thought")
    root = assistant(m, "", api_id="root-api", native_id="root-native")
    root.content = [m.sdk.ThinkingBlock(thinking="Root thought", signature="private")]
    await bridge.executor._translate(root)
    assert bridge.executor._last_runtime_status["phase"] == "waiting_model"
    for phase in (
        "responding",
        "tool_running",
        "waiting_user",
        "retrying",
        "compacting",
        "rate_limited",
    ):
        await bridge.executor._runtime_status(phase)
        await bridge.executor._translate(root)
        assert bridge.executor._last_runtime_status["phase"] == phase
    await bridge.executor._runtime_status("thinking")
    await thinking_block(bridge, "child-api", "Child thought", parent="child-call")
    child = assistant(m, "", api_id="child-api", native_id="child-native", parent="child-call")
    child.content = [m.sdk.ThinkingBlock(thinking="Child thought", signature="private")]
    await bridge.executor._translate(child)
    assert bridge.executor._last_runtime_status["phase"] == "thinking"


async def test_completed_newer_thought_settles_despite_an_older_unfinished_tool(bridge):
    """The last current phase determines settlement, not an older tool's lifetime."""
    m = bridge.module
    bridge.executor._owner = asyncio.current_task()
    await bridge.executor._tool_start("older-read", "Read", {"file_path": "proposal.typ"}, None)
    assert bridge.executor._last_runtime_status["phase"] == "tool_running"
    await thinking_block(bridge, "newer-root", "Newer native thought")
    assert bridge.executor._last_runtime_status["phase"] == "thinking"
    await bridge.executor._translate(
        parsed_thinking_event(bridge, {"type": "content_block_stop", "index": 0})
    )
    assert "older-read" not in bridge.executor._ended_tools
    assert bridge.executor._last_runtime_status["phase"] == "waiting_model"
    await bridge.executor._runtime_status("tool_running", tool_name="Read")
    full = assistant(m, "", api_id="newer-root", native_id="newer-native")
    full.content = [m.sdk.ThinkingBlock(thinking="Newer native thought", signature="private")]
    await bridge.executor._translate(full)
    assert bridge.executor._last_runtime_status["phase"] == "tool_running"


async def test_legacy_unindexed_thinking_keeps_one_compatible_aggregate(bridge):
    """Missing stream indices never invent extra rows or drop subsequent native deltas."""
    m = bridge.module
    await bridge.executor._translate(
        stream(m, {"type": "message_start", "message": {"id": "legacy-api"}})
    )
    for text, identity in [("First", "native-first"), (" second", "native-second")]:
        await bridge.executor._translate(
            stream(
                m,
                {
                    "type": "content_block_delta",
                    "delta": {"type": "thinking_delta", "thinking": text},
                },
            )
        )
        complete = assistant(m, "", api_id="legacy-api", native_id=identity)
        complete.content = [m.sdk.ThinkingBlock(thinking=text, signature="not-public")]
        await bridge.executor._translate(complete)
    deltas = [event for event in bridge.events if event["type"] == "thinking_delta"]
    assert len(deltas) == 2
    assert {event["message_id"] for event in deltas} == {"legacy-api:thinking"}
    rows = [event["message"] for event in bridge.events if event["type"] == "message"]
    assert rows[-1]["content"] == "First second" and rows[-1]["status"] == "completed"


async def test_signature_or_redacted_blocks_never_publish_reasoning(bridge):
    """Only native thinking text, not opaque signatures or redacted data, enters rows."""
    for event in [
        {"type": "message_start", "message": {"id": "redacted-api"}},
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "redacted_thinking", "data": "private-redacted-data"},
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "signature_delta", "signature": "private-signature"},
        },
        {"type": "content_block_stop", "index": 0},
    ]:
        await bridge.executor._translate(parsed_thinking_event(bridge, event))
    assert not any(event["type"] in {"message", "thinking_delta"} for event in bridge.events)
    assert "private-redacted-data" not in json.dumps(bridge.events)
    assert "private-signature" not in json.dumps(bridge.events)


@pytest.mark.parametrize("streamed_indices", [False, True])
async def test_parsed_full_thinking_list_uses_only_observed_native_indices(
    bridge, streamed_indices
):
    """Filtered SDK list positions never become invented stream block identities."""
    from claude_agent_sdk._internal.message_parser import parse_message

    if streamed_indices:
        for event in [
            {"type": "message_start", "message": {"id": "api-list"}},
            {
                "type": "content_block_start",
                "index": 1,
                "content_block": {"type": "thinking", "thinking": ""},
            },
            {"type": "content_block_stop", "index": 1},
            {
                "type": "content_block_start",
                "index": 4,
                "content_block": {"type": "thinking", "thinking": ""},
            },
            {"type": "content_block_stop"},
        ]:
            await bridge.executor._translate(parsed_thinking_event(bridge, event))
    complete = parse_message(
        {
            "type": "assistant",
            "uuid": "native-full-list",
            "session_id": "native-session",
            "parent_tool_use_id": None,
            "message": {
                "id": "api-list",
                "role": "assistant",
                "model": "workspace-model",
                "content": [
                    {"type": "redacted_thinking", "data": "private-redacted-first"},
                    {
                        "type": "thinking",
                        "thinking": "First actual thought",
                        "signature": "private-signature",
                    },
                    {"type": "text", "text": "Public text"},
                    {"type": "unknown_native_block", "data": "private-unknown-block"},
                    {
                        "type": "thinking",
                        "thinking": "Second actual thought",
                        "signature": "private-signature",
                    },
                ],
            },
        }
    )
    await bridge.executor._translate(complete)
    await bridge.executor._translate(complete)
    rows = {
        event["message"]["id"]: event["message"]
        for event in bridge.events
        if event["type"] == "message" and event["message"]["kind"] == "thinking"
    }
    first = "api-list:thinking" if streamed_indices else "native-full-list:thinking"
    assert set(rows) == ({first, "api-list:thinking:4"} if streamed_indices else {first})
    if streamed_indices:
        assert rows[first]["content"] == "First actual thought"
        assert rows["api-list:thinking:4"]["content"] == "Second actual thought"
    else:
        assert rows[first]["content"] == "First actual thoughtSecond actual thought"
    assert all(
        row["status"] == "completed" and row["native_message_id"] == "native-full-list"
        for row in rows.values()
    )
    assert all(row["parent_tool_use_id"] is None for row in rows.values())
    public = json.dumps(bridge.events)
    for private in ("private-redacted-first", "private-signature", "private-unknown-block"):
        assert private not in public


@pytest.mark.parametrize("cancel", [False, True])
async def test_thinking_run_exit_closes_only_unfinished_blocks(bridge, cancel):
    """Cancellation or a real terminal failure leaves already completed thinking intact."""
    m = bridge.module
    frames = [
        {"type": "message_start", "message": {"id": "api-thought"}},
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "thinking", "thinking": ""},
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "thinking_delta", "thinking": "Finished thought"},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "content_block_start",
            "index": 2,
            "content_block": {"type": "thinking", "thinking": ""},
        },
        {
            "type": "content_block_delta",
            "index": 2,
            "delta": {"type": "thinking_delta", "thinking": "Unfinished thought"},
        },
    ]
    bridge.state.initial = [parsed_thinking_event(bridge, event) for event in frames]
    if not cancel:
        bridge.state.initial.append(result(m, error=True, text="Request timed out"))
    task = asyncio.create_task(bridge.executor.run("prompt", None))
    if cancel:
        await wait_for_client(bridge)
        async with asyncio.timeout(1):
            while len([event for event in bridge.events if event["type"] == "thinking_delta"]) < 2:
                await asyncio.sleep(0)
        await bridge.executor.interrupt()
        await task
    else:
        with pytest.raises(RuntimeError):
            await task
    rows = {
        event["message"]["id"]: event["message"]
        for event in bridge.events
        if event["type"] == "message"
    }
    assert rows["api-thought:thinking"]["status"] == "completed"
    assert rows["api-thought:thinking:2"]["status"] == ("interrupted" if cancel else "failed")
    assert rows["api-thought:thinking:2"]["content"] == "Unfinished thought"


async def test_user_replay_is_anchor_only_and_subagent_echo_is_ignored(bridge):
    """Replayed native users never create a second optimistic author row."""
    m = bridge.module
    bridge.state.initial = [
        m.sdk.UserMessage(content="synthetic notification", uuid="unrelated"),
        m.sdk.UserMessage(content="prompt", uuid="native-user"),
        m.sdk.UserMessage(content="prompt", uuid="duplicate"),
        m.sdk.UserMessage(
            content="private helper prompt", uuid="helper-user", parent_tool_use_id="agent-call"
        ),
        result(m),
    ]
    await bridge.executor.run("prompt", None)
    assert [e for e in bridge.events if e["type"] == "user_anchor"] == [
        {"type": "user_anchor", "native_message_id": "native-user"}
    ]
    assert not [e for e in bridge.events if e["type"] == "message"]


async def test_child_session_identity_cannot_replace_the_main_resume_session(bridge):
    """Cancellation during a helper must still resume the main conversation."""
    module = bridge.module
    await bridge.executor._translate(
        module.sdk.SystemMessage(subtype="init", data={"session_id": "main-session"})
    )
    event = stream(
        module, {"type": "message_start", "message": {"id": "child-api"}}, parent="parent-tool"
    )
    event.session_id = "child-session"
    await bridge.executor._translate(event)
    message = assistant(module, "Child findings", parent="parent-tool")
    message.session_id = "child-session"
    await bridge.executor._translate(message)
    await bridge.executor._translate(
        module.sdk.SystemMessage(
            subtype="task_progress", data={"task_id": "child", "session_id": "child-session"}
        )
    )
    assert bridge.executor._native_id == "main-session"
    assert [
        event["session_id"] for event in bridge.events if event["type"] == "native_session"
    ] == ["main-session"]


def test_exact_pin_options_keep_profile_without_new_model_budgets(bridge):
    """Only documented 0.1.80 options are needed for the runtime profile."""
    bridge.executor.profile.update(
        systemPromptAppend="Follow installed skills",
        contextWindowTokens=123456,
        resumeAt="last-kept-uuid",
    )
    options = bridge.executor._options("native-old")
    assert options.resume == "native-old" and options.fork_session
    assert options.extra_args == {
        "replay-user-messages": None,
        "resume-session-at": "last-kept-uuid",
    }
    assert options.system_prompt == {
        "type": "preset",
        "preset": "claude_code",
        "append": "Follow installed skills",
    }
    assert json.loads(options.settings) == {
        "autoMemoryEnabled": False,
        "autoCompactEnabled": True,
        "autoCompactWindow": 123456,
    }
    assert options.model == "workspace-model" and options.strict_mcp_config
    assert set(options.disallowed_tools) >= {"WebSearch", "WebFetch", "ToolSearch"}
    assert "AskUserQuestion" not in options.allowed_tools
    assert options.setting_sources == ["user"]
    assert not getattr(options, "max_turns", None)
    assert not getattr(options, "max_budget_usd", None)
    assert not getattr(options, "max_thinking_tokens", None)
    assert "PreToolUse" in options.hooks


@pytest.mark.parametrize(
    ("upstream_format", "thinking"),
    [(None, None), ("anthropic", None), ("openai_chat", {"type": "disabled"})],
)
def test_only_translated_providers_skip_claude_adaptive_thinking(bridge, upstream_format, thinking):
    """Preserve native thinking while avoiding unsupported translated wire parameters."""
    bridge.executor.profile["upstreamApiFormat"] = upstream_format
    options = bridge.executor._options(None)
    assert options.thinking == thinking
    assert not getattr(options, "max_thinking_tokens", None)


def test_resume_anchor_requires_native_session(bridge):
    """A partial resume request cannot silently start an unrelated session."""
    bridge.executor.profile["resumeAt"] = "anchor"
    with pytest.raises(ValueError, match="native session"):
        bridge.executor._options(None)


@pytest.mark.parametrize("tool", ["Write", "Edit", "NotebookEdit"])
async def test_file_guards_allow_owned_paths_and_deny_readonly_roots(bridge, tmp_path, tool):
    """Canonical reads and writes retain separate workspace boundaries."""
    evidence = tmp_path / "evidence"
    evidence.mkdir()
    bridge.executor.profile["readableRoots"] = [str(evidence)]
    key = "notebook_path" if tool == "NotebookEdit" else "file_path"
    assert not denied(await pre(bridge, tool, {key: "sections/new.typ"}))
    assert not denied(await pre(bridge, tool, {key: "proposal.typ"}, tool_id="second"))
    assert denied(await pre(bridge, tool, {key: "other.typ"}))
    assert denied(await pre(bridge, tool, {key: str(evidence / "reference.md")}))
    assert not denied(
        await pre(bridge, "Read", {"file_path": str(evidence / "reference.md")}, tool_id="read")
    )
    assert denied(await pre(bridge, "Read", {"file_path": "/etc/passwd"}))
    assert denied(await pre(bridge, tool, {key: "../outside.typ"}))


async def test_symlink_and_nonexistent_parent_escapes_are_denied(bridge, tmp_path):
    """Symlinks, dangling links and symlink-before-dotdot never grant access."""
    sections = bridge.root / "sections"
    sections.mkdir()
    private = tmp_path / "private"
    private.mkdir()
    (sections / "linked").symlink_to(private, target_is_directory=True)
    (sections / "dangling").symlink_to(sections / "missing", target_is_directory=True)
    for path in (
        "sections/linked/new/file.typ",
        "sections/dangling/file.typ",
        "sections/linked/../outside.typ",
    ):
        assert denied(await pre(bridge, "Write", {"file_path": path})), path
        assert denied(await pre(bridge, "Read", {"file_path": path})), path
    bridge.executor.profile["scratchRoot"] = str(tmp_path / "drafts")
    assert not denied(
        await pre(bridge, "Write", {"file_path": "../drafts/new/draft.typ"}, tool_id="scratch")
    )
    assert denied(await pre(bridge, "Write", {"file_path": "../drafts-other/draft.typ"}))


async def test_search_paths_and_patterns_cannot_escape(bridge):
    """Pathless search stays local and absolute/traversing globs are rejected."""
    assert not denied(await pre(bridge, "Glob", {"pattern": "**/*.typ"}))
    assert not denied(await pre(bridge, "Grep", {"pattern": "paper"}, tool_id="grep"))
    assert denied(await pre(bridge, "Glob", {"pattern": "../../*"}))
    assert denied(await pre(bridge, "Glob", {"pattern": "/etc/*"}))
    assert denied(await pre(bridge, "Grep", {"path": "/etc", "pattern": "password"}))


@pytest.mark.parametrize("agent_type", ["Explore", "Plan", "general-purpose", None])
async def test_native_helpers_inherit_parent_access_without_an_extra_empty_allowlist(
    bridge, agent_type
):
    """Built-in or not-yet-announced workers retain the parent's granted scope."""
    bridge.executor.agents["analysis"] = {"tools": ["Read"], "skills": []}
    bridge.executor.profile["mcpServers"] = {"stage": {"command": "python"}}
    context_tool = "mcp__stage__get_context"
    bridge.executor.allowed.append(context_tool)
    if agent_type:
        await bridge.executor._subagent(
            {"agent_id": "native-helper", "agent_type": agent_type}, None, {}
        )
    for index, (tool, value) in enumerate(
        [
            ("Read", {"file_path": "proposal.typ"}),
            ("Glob", {"pattern": "**/*.typ"}),
            ("Grep", {"pattern": "proposal"}),
            (context_tool, {}),
        ]
    ):
        assert not denied(
            await pre(bridge, tool, value, tool_id=f"helper-{index}", agent_id="native-helper")
        ), tool
    assert denied(await pre(bridge, "Read", {"file_path": "/etc/passwd"}, agent_id="native-helper"))
    bridge.executor.disallowed.append("Bash")
    assert denied(await pre(bridge, "Bash", {"command": "pwd"}, agent_id="native-helper"))
    assert denied(await pre(bridge, "mcp__unknown__publish", {}, agent_id="native-helper"))


async def test_general_helper_can_write_only_the_same_workspace_and_scratch_as_parent(
    bridge, tmp_path
):
    """A normal helper may prepare an adapter without receiving system-wide write access."""
    bridge.executor.profile["scratchRoot"] = str(tmp_path / "drafts")
    await bridge.executor._subagent(
        {"agent_id": "native-helper", "agent_type": "general-purpose"}, None, {}
    )
    assert not denied(
        await pre(bridge, "Write", {"file_path": "sections/chapter.md"}, agent_id="native-helper")
    )
    assert not denied(
        await pre(
            bridge,
            "Write",
            {"file_path": str(tmp_path / "drafts/layout.typ")},
            tool_id="scratch",
            agent_id="native-helper",
        )
    )
    assert denied(
        await pre(
            bridge,
            "Write",
            {"file_path": str(tmp_path / "other-project/layout.typ")},
            tool_id="outside",
            agent_id="native-helper",
        )
    )


async def test_allowed_project_absolute_globs_and_relative_scratch_search_work(bridge, tmp_path):
    """Native Glob arguments remain unchanged when their actual search root is owned."""
    project = bridge.root.parent
    scratch = project / ".research" / "drafts"
    scratch.mkdir(parents=True)
    bridge.executor.profile["readableRoots"] = [str(project)]
    for index, value in enumerate(
        [
            {"pattern": str(scratch / "**/*")},
            {"pattern": str(project / ".research/**/layout*.typ")},
            {"path": str(project), "pattern": "**/layout.typ"},
            {"pattern": "../.research/drafts/**/*.typ"},
        ]
    ):
        original = dict(value)
        assert not denied(await pre(bridge, "Glob", value, tool_id=f"owned-glob-{index}")), value
        assert value == original
    outside = tmp_path.parent / f"outside-{tmp_path.name}"
    outside.mkdir()
    (scratch / "escaped").symlink_to(outside, target_is_directory=True)
    for value in [
        {"pattern": "/etc/*"},
        {"pattern": str(scratch / "escaped/**/*.typ")},
        {"pattern": "**/../../*"},
    ]:
        assert denied(await pre(bridge, "Glob", value, tool_id="rejected-glob")), value


async def test_retired_review_writer_is_denied_even_in_saved_profiles(bridge):
    """A resumed manuscript session cannot restore agent access to original reviews."""
    retired = "mcp__llm4ad_stage__record_reviewer_feedback"
    reader = "mcp__llm4ad_stage__get_region_context"
    publish = "mcp__llm4ad_stage__publish_research_revision"
    bridge.profile["toolsSettings"]["allowedTools"].extend([retired, reader, publish])
    bridge.profile["mcpServers"] = {
        "llm4ad_stage": {
            "command": "python",
            "env": {"LLM4AD_REVIEW_RECORD_URL": "obsolete", "LLM4AD_REGION_URL": "current"},
        }
    }
    bridge.profile["agents"] = {
        "analysis": {"description": "Research", "prompt": "Read", "tools": [retired, reader]}
    }
    bridge.executor = bridge.module.ClaudeExecutor(
        bridge.profile, bridge.emit, bridge.executor.interaction
    )
    options = bridge.executor._options("resumed-native-session")
    assert retired not in options.allowed_tools
    assert {reader, publish} <= set(options.allowed_tools)
    assert options.agents["analysis"].tools == [reader]
    assert options.mcp_servers["llm4ad_stage"]["env"] == {"LLM4AD_REGION_URL": "current"}
    for agent_id in (None, "helper"):
        assert denied(await pre(bridge, retired, {}, agent_id=agent_id))
        decision = await options.can_use_tool(retired, {}, SimpleNamespace(agent_id=agent_id))
        assert isinstance(decision, bridge.module.sdk.PermissionResultDeny)
    assert not bridge.interactions and not bridge.events
    assert bridge.profile["agents"]["analysis"]["tools"] == [retired, reader]


async def test_helpers_and_mcp_require_explicit_approval_even_in_hooks(bridge):
    """Auto-allowed tools cannot bypass helper or MCP security boundaries."""
    bridge.executor.profile["mcpServers"] = {"stage": {"command": "python"}}
    bridge.executor.allowed += ["mcp__stage__read_context", "mcp__stage__publish"]
    bridge.executor.agents["analysis"] = {"tools": ["Read", "mcp__stage__read_context"]}
    await bridge.executor._subagent({"agent_id": "helper-id", "agent_type": "analysis"}, None, {})
    assert not denied(
        await pre(bridge, "Read", {"file_path": "proposal.typ"}, agent_id="helper-id")
    )
    for tool in ("Write", "Bash", "Agent", "mcp__stage__publish"):
        assert denied(
            await pre(bridge, tool, {"file_path": "proposal.typ"}, agent_id="helper-id")
        ), tool
    assert not denied(
        await pre(bridge, "mcp__stage__read_context", {}, tool_id="mcp-read", agent_id="helper-id")
    )
    assert denied(await pre(bridge, "mcp__stage__unapproved", {}))
    bridge.executor.allowed.append("mcp__unconfigured__read")
    assert denied(await pre(bridge, "mcp__unconfigured__read", {}))
    for tool in ("WebFetch", "WebSearch", "ToolSearch"):
        assert denied(await pre(bridge, tool, {}))


async def test_question_reaches_interaction_and_none_denies_without_hanging(bridge):
    """Questions never inherit the profile's automatic allow setting."""
    value = {"questions": [{"question": "Choose", "options": [{"label": "A"}]}]}
    output = await pre(bridge, "AskUserQuestion", value)
    assert denied(output)
    assert bridge.interactions == [("AskUserQuestion", value, "call-1")]


@pytest.mark.parametrize("tool", ["AskUserQuestion", "ExitPlanMode"])
@pytest.mark.parametrize("approved", [True, False])
async def test_public_approved_field_is_honored_including_question_rejection(
    bridge, tool, approved
):
    """The HTTP permission schema must not silently invert a reject action."""

    async def answer(*_args):
        return {"approved": approved, "answers": {}}

    bridge.executor.interaction = answer
    response = await bridge.executor._interact(tool, {}, "public-permission")
    assert isinstance(response, bridge.module.sdk.PermissionResultAllow) is approved
    assert bridge.events == [
        {"type": "tool_start", "tool_use_id": "public-permission", "tool_name": tool, "input": {}}
    ]


async def test_question_answer_and_permission_input_are_forwarded(bridge):
    """Question answers use updatedInput; permission edits are checked again."""

    async def answer(tool, value, tool_id):
        return (
            {"answers": {"Choose": "A"}}
            if tool == "AskUserQuestion"
            else {"allow": True, "updatedInput": {"file_path": "/etc/passwd"}}
        )

    bridge.executor.interaction = answer
    output = await pre(bridge, "AskUserQuestion", {"questions": []})
    assert output["hookSpecificOutput"]["updatedInput"]["answers"] == {"Choose": "A"}
    bridge.executor.allowed.remove("Write")
    decision = await bridge.executor._permission(
        "Write", {"file_path": "proposal.typ"}, SimpleNamespace(tool_use_id="write", agent_id=None)
    )
    assert isinstance(decision, bridge.module.sdk.PermissionResultDeny)


async def test_interruption_releases_pending_interaction(bridge):
    """A pending UI future is cancelled instead of holding SDK shutdown open."""
    waiting, released = asyncio.Event(), asyncio.Event()

    async def pending(*args):
        waiting.set()
        try:
            await asyncio.Future()
        finally:
            released.set()

    bridge.executor.interaction = pending
    task = asyncio.create_task(pre(bridge, "AskUserQuestion", {"questions": []}))
    await waiting.wait()
    await bridge.executor.interrupt()
    assert denied(await asyncio.wait_for(task, 1))
    assert released.is_set()


async def test_background_agents_outlive_primary_result(bridge):
    """receive_response is drained again while a background task is running."""
    m = bridge.module
    bridge.state.initial = [
        m.sdk.SystemMessage(
            subtype="task_started", data={"task_id": "agent-1", "description": "Check evidence"}
        ),
        result(m),
    ]
    task = asyncio.create_task(bridge.executor.run("prompt", None))
    client = await wait_for_client(bridge)
    async with asyncio.timeout(2):
        while client.reads < 2:
            await asyncio.sleep(0)
    assert not task.done() and not client.closed
    client.queue.put_nowait(
        m.sdk.SystemMessage(
            subtype="task_notification",
            data={"task_id": "agent-1", "status": "completed", "summary": "Done"},
        )
    )
    client.queue.put_nowait(assistant(m, "Evidence verified"))
    client.queue.put_nowait(result(m))
    await asyncio.wait_for(task, 1)
    assert client.closed and client.reads == 2
    assert [e["status"] for e in bridge.events if e["type"] == "agent_status"] == [
        "running",
        "completed",
    ]


async def test_async_tool_launch_is_correlated_and_does_not_leave_a_phantom_task(bridge):
    """An async tool result replaces launch bookkeeping with its actual agent ID."""
    m = bridge.module
    launch = assistant(m, "")
    launch.content = [
        m.sdk.ToolUseBlock(id="launch", name="Agent", input={"run_in_background": True})
    ]
    bridge.state.initial = [
        launch,
        m.sdk.UserMessage(
            content=[m.sdk.ToolResultBlock(tool_use_id="launch", content="Running")],
            tool_use_result={"status": "async_launched", "agentId": "worker"},
        ),
        result(m),
        m.sdk.SystemMessage(
            subtype="task_notification", data={"task_id": "worker", "status": "completed"}
        ),
        result(m),
    ]
    await asyncio.wait_for(bridge.executor.run("prompt", None), 1)
    assert bridge.state.instances[0].reads == 2
    assert not bridge.executor._background_launches and not bridge.executor._tasks
    assert len([e for e in bridge.events if e["type"] == "tool_start"]) == 1
    assert len([e for e in bridge.events if e["type"] == "tool_end"]) == 1


def parsed_tool_result(module, tool_id, content, metadata, *, failed=False):
    """Use the real SDK parser for wire tool results with unvalidated metadata."""
    from claude_agent_sdk._internal.message_parser import parse_message

    message = parse_message(
        {
            "type": "user",
            "uuid": str(uuid4()),
            "session_id": "native-session",
            "tool_use_result": metadata,
            "message": {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": tool_id,
                        "content": content,
                        "is_error": failed,
                    }
                ],
            },
        }
    )
    assert isinstance(message, module.sdk.UserMessage)
    assert message.tool_use_result == metadata
    return message


@pytest.fixture
def native_read_payload(bridge):
    """Read an actual source file into the native Read hook's structured payload."""
    path = bridge.root / MODULE_PATH.name
    path.write_bytes(MODULE_PATH.read_bytes())
    text = path.read_text(encoding="utf-8")
    return {
        "type": "text",
        "file": {
            "filePath": str(path),
            "content": text,
            "numLines": len(text.splitlines()),
            "startLine": 1,
            "totalLines": len(text.splitlines()),
        },
    }


@pytest.mark.parametrize("source", ["hook", "native"])
async def test_structured_read_result_preserves_actual_file_and_metadata(
    bridge, native_read_payload, source
):
    """A type=text file dictionary remains lossless through both supported SDK paths."""
    value = {"file_path": native_read_payload["file"]["filePath"]}
    await pre(bridge, "Read", value)
    if source == "hook":
        await bridge.executor._post_tool(
            {
                "hook_event_name": "PostToolUse",
                "tool_name": "Read",
                "tool_input": value,
                "tool_use_id": "call-1",
                "tool_response": native_read_payload,
            },
            "call-1",
            {},
        )
    else:
        await bridge.executor._translate(
            parsed_tool_result(bridge.module, "call-1", [native_read_payload], native_read_payload)
        )
    completed = next(event for event in bridge.events if event["type"] == "tool_end")
    assert json.loads(completed["content"]) == native_read_payload
    assert completed["input"] == value
    assert completed["status"] == "completed"
    assert bridge.executor._callback_error is None


@pytest.mark.parametrize("text", [None, 42, False, [], {"nested": "Preserve structured data"}])
async def test_text_discriminator_with_nonstring_text_keeps_the_structured_result(bridge, text):
    """Unknown dictionaries cannot become empty text or Python string representations."""
    value = {"type": "text", "text": text, "native_metadata": {"available": True}}
    await bridge.executor._translate(parsed_tool_result(bridge.module, "unknown", [value], None))
    completed = next(event for event in bridge.events if event["type"] == "tool_end")
    assert json.loads(completed["content"]) == value


@pytest.mark.parametrize("text", ["", "Actual native text\nWith a second line: λ"])
@pytest.mark.parametrize("source", ["hook", "native"])
async def test_genuine_text_tool_results_keep_their_readable_text(bridge, text, source):
    """A real string text field keeps existing text-block and empty-text semantics."""
    value = {"type": "text", "text": text}
    if source == "hook":
        await bridge.executor._post_tool(
            {"hook_event_name": "PostToolUse", "tool_use_id": "text", "tool_response": value},
            "text",
            {},
        )
    else:
        await bridge.executor._translate(parsed_tool_result(bridge.module, "text", [value], None))
    completed = next(event for event in bridge.events if event["type"] == "tool_end")
    assert completed["content"] == text


@pytest.mark.parametrize(
    "content,expected", [(None, ""), ([], ""), ("Native string", "Native string")]
)
async def test_null_empty_list_and_string_tool_results_remain_compatible(bridge, content, expected):
    """Valid empty results stay empty, while direct strings remain untouched."""
    await bridge.executor._translate(parsed_tool_result(bridge.module, "empty", content, None))
    completed = next(event for event in bridge.events if event["type"] == "tool_end")
    assert completed["content"] == expected


async def test_mixed_tool_result_list_preserves_text_and_unknown_structured_items(bridge):
    """List normalization retains readable text, unknown data and existing separators."""
    structured = {"type": "text", "file": {"content": "Available nested content"}}
    content = [
        {"type": "text", "text": "First native line"},
        structured,
        None,
        [{"type": "text", "text": "Last native line"}],
    ]
    await bridge.executor._translate(parsed_tool_result(bridge.module, "mixed", content, None))
    completed = next(event for event in bridge.events if event["type"] == "tool_end")
    first, nested, empty, last = completed["content"].split("\n")
    assert (first, empty, last) == ("First native line", "", "Last native line")
    assert json.loads(nested) == structured


@pytest.mark.parametrize("native_first", [False, True])
@pytest.mark.parametrize("failed", [False, True])
async def test_native_full_result_enriches_hook_output_without_reopening_the_call(
    bridge, native_read_payload, native_first, failed
):
    """Hook/full replay preserves one terminal call, native output, raw payloads and UUID."""
    module = bridge.module
    text = native_read_payload["file"]["content"]
    value = {"file_path": native_read_payload["file"]["filePath"]}
    native_content = [{"type": "text", "text": text}]
    native = parsed_tool_result(
        module, "call-1", native_content, native_read_payload, failed=not failed
    )
    hook = {
        "hook_event_name": "PostToolUseFailure" if failed else "PostToolUse",
        "tool_name": "Read",
        "tool_input": value,
        "tool_use_id": "call-1",
        "tool_response": native_read_payload,
    }
    bridge.executor.agents["analysis"] = {"tools": ["Read"]}
    await bridge.executor._subagent(
        {"agent_id": "native-agent", "agent_type": "analysis"}, None, {}
    )
    assert not denied(await pre(bridge, "Read", value, agent_id="native-agent"))
    # The first terminal status is authoritative, including contradictory replay.
    if native_first:
        native.content[0].is_error = failed
        await bridge.executor._translate(native)
        hook["hook_event_name"] = "PostToolUse" if failed else "PostToolUseFailure"
    await bridge.executor._post_tool(hook, "call-1", {})
    if not native_first:
        await bridge.executor._translate(native)
    updates = [
        event["message"]
        for event in bridge.events
        if event["type"] == "message"
        and event["message"]["id"] == "call-1"
        and event["message"]["kind"] == "tool"
    ]
    assert updates, "A native result must enrich the existing call rather than be discarded"
    final = updates[-1]
    assert final["status"] == ("failed" if failed else "completed")
    assert final["content"] == text
    assert final["native_message_id"] == native.uuid
    assert final["raw_content"]["hook"] == native_read_payload
    assert final["raw_content"]["native"] == native_content
    assert final["raw_content"]["tool_use_result"] == native_read_payload
    assert final["input"] == value and final["agent_id"] == "native-agent"
    assert len([event for event in bridge.events if event["type"] == "tool_end"]) == 1
    # A late verified parent may enrich attribution without dropping the full result.
    call = module.sdk.AssistantMessage(
        content=[module.sdk.ToolUseBlock(id="call-1", name="Read", input=value)],
        model="workspace-model",
        parent_tool_use_id="verified-parent",
    )
    await bridge.executor._translate(call)
    enriched = [event for event in bridge.events if event["type"] == "tool_start"][-1]
    assert enriched["parent_tool_use_id"] == "verified-parent"
    assert enriched["status"] == final["status"]
    before = list(bridge.events)
    await bridge.executor._translate(native)
    await bridge.executor._post_tool(hook, "call-1", {})
    await bridge.executor._translate(call)
    assert bridge.events == before


@pytest.mark.parametrize("content", [None, [], [{"type": "text", "text": ""}]])
async def test_empty_native_result_never_erases_available_read_output(
    bridge, native_read_payload, content
):
    """Native identity and raw emptiness can enrich a call without deleting its file data."""
    await bridge.executor._post_tool(
        {
            "hook_event_name": "PostToolUse",
            "tool_use_id": "read",
            "tool_response": native_read_payload,
        },
        "read",
        {},
    )
    native = parsed_tool_result(bridge.module, "read", content, native_read_payload)
    await bridge.executor._translate(native)
    final = [event["message"] for event in bridge.events if event["type"] == "message"][-1]
    assert json.loads(final["content"]) == native_read_payload
    assert final["native_message_id"] == native.uuid
    assert final["raw_content"]["native"] == content


async def test_native_result_racing_hook_emission_keeps_the_enriched_terminal_row(
    bridge, native_read_payload
):
    """A hook's delayed event emission cannot overwrite a newer native result upsert."""
    hook_entered, release_hook = asyncio.Event(), asyncio.Event()

    async def emit(event):
        bridge.events.append(event)
        if event["type"] == "tool_end":
            hook_entered.set()
            await release_hook.wait()

    bridge.executor._emit_callback = emit
    native_content = [{"type": "text", "text": native_read_payload["file"]["content"]}]
    native = parsed_tool_result(bridge.module, "read", native_content, native_read_payload)
    task = asyncio.create_task(
        bridge.executor._post_tool(
            {
                "hook_event_name": "PostToolUse",
                "tool_use_id": "read",
                "tool_response": native_read_payload,
            },
            "read",
            {},
        )
    )
    try:
        await asyncio.wait_for(hook_entered.wait(), 1)
        await bridge.executor._translate(native)
    finally:
        release_hook.set()
        await asyncio.wait_for(task, 1)
    final = [event["message"] for event in bridge.events if event["type"] == "message"][-1]
    assert final["content"] == native_read_payload["file"]["content"]
    assert final["native_message_id"] == native.uuid
    assert final["raw_content"]["hook"] == native_read_payload
    assert final["raw_content"]["native"] == native_content
    assert len([event for event in bridge.events if event["type"] == "tool_end"]) == 1


@pytest.mark.parametrize("content", [None, [], [{"type": "text", "text": ""}]])
async def test_native_read_metadata_remains_available_without_hook_or_text(
    bridge, native_read_payload, content
):
    """The real parser's retained native result fills an otherwise empty tool output."""
    native = parsed_tool_result(bridge.module, "read", content, native_read_payload)
    await bridge.executor._translate(native)
    completed = next(event for event in bridge.events if event["type"] == "tool_end")
    assert json.loads(completed["content"]) == native_read_payload
    final = [event["message"] for event in bridge.events if event["type"] == "message"][-1]
    assert final["raw_content"]["tool_use_result"] == native_read_payload
    assert final["raw_content"]["native"] == content
    assert final["native_message_id"] == native.uuid


async def test_hook_and_native_result_keep_one_durable_call_with_the_original_ordinal(
    bridge, native_read_payload, tmp_path
):
    """Registered hooks and parsed results retain complete output in snapshot and replay."""
    from agent_bridge_store import BridgeStore

    store = BridgeStore(tmp_path / "state.sqlite3")
    store.ensure_session("chat")
    store.accept("chat", "turn", "Read the actual source")
    value = {"file_path": native_read_payload["file"]["filePath"]}
    native = parsed_tool_result(
        bridge.module,
        "read",
        [{"type": "text", "text": native_read_payload["file"]["content"]}],
        native_read_payload,
    )
    ordinals = []

    async def emit(event):
        bridge.events.append(event)
        accepted = store.append("chat", "turn", event)
        if accepted and accepted.get("ordinal"):
            ordinals.append(accepted["ordinal"])

    async def query(client):
        pre_hook = client.options.hooks["PreToolUse"][0].hooks[0]
        post_hook = client.options.hooks["PostToolUse"][0].hooks[0]
        data = {"tool_name": "Read", "tool_input": value, "tool_use_id": "read"}
        assert not denied(await pre_hook({**data, "hook_event_name": "PreToolUse"}, "read", {}))
        assert (
            await post_hook(
                {**data, "hook_event_name": "PostToolUse", "tool_response": native_read_payload},
                "read",
                {},
            )
            == {}
        )
        client.queue.put_nowait(native)
        client.queue.put_nowait(result(bridge.module))

    bridge.executor._emit_callback = emit
    bridge.state.on_query = query
    await bridge.executor.run("Read the actual source", None)
    before_finish = store.snapshot("chat")
    tool_rows = [row for row in before_finish["messages"] if row.get("kind") == "tool"]
    assert len(tool_rows) == 1
    tool = tool_rows[0]
    assert tool["id"] == tool["tool_use_id"] == "read"
    assert tool["status"] == "completed" and tool["input"] == value
    assert tool["content"] == native_read_payload["file"]["content"]
    assert tool["raw_content"]["hook"] == native_read_payload
    assert tool["raw_content"]["native"] == native.content[0].content
    assert tool["raw_content"]["tool_use_result"] == native_read_payload
    assert tool["native_message_id"] == native.uuid
    assert len(set(ordinals)) == 1 and ordinals[0] == tool["ordinal"]
    replay = store.events("chat", 0)
    last = [event["message"] for event in replay if event["type"] == "message"][-1]
    assert last["id"] == "read" and last["ordinal"] == tool["ordinal"]
    assert last["raw_content"] == tool["raw_content"]
    store.finish("chat", "turn")
    after_finish = store.snapshot("chat")
    assert after_finish["active_turn"] is None
    assert [row for row in after_finish["messages"] if row.get("kind") == "tool"] == tool_rows
    assert len([event for event in bridge.events if event["type"] == "tool_end"]) == 1
    assert bridge.state.instances[0].closed


@pytest.mark.parametrize("metadata", ["Native MCP result string", ["Native result list"], 42, True])
async def test_nonmapping_tool_result_metadata_keeps_the_turn_running(bridge, metadata):
    """The real parser's non-dict metadata cannot discard tool output or abort the SDK."""
    m = bridge.module
    content = "Complete workflow context\n" + "Useful source context\n" * 1000
    tool_input = {"original_parameter": "Keep unchanged"}
    launch = assistant(m, "", api_id="context-api", native_id="context-native")
    launch.content = [
        m.sdk.ToolUseBlock(
            id="context", name="mcp__llm4ad_stage__get_workflow_context", input=tool_input
        )
    ]
    native_result = parsed_tool_result(m, "context", content, metadata)
    bridge.state.initial = [
        launch,
        native_result,
        assistant(m, "Continue the authorized first stage"),
        result(m),
    ]
    assert await bridge.executor.run("Original author prompt", None) == "native-session"
    started = next(event for event in bridge.events if event["type"] == "tool_start")
    completed = next(event for event in bridge.events if event["type"] == "tool_end")
    assert started["input"] == tool_input
    assert completed["content"] == content and completed["status"] == "completed"
    assert any(
        event["type"] == "message"
        and event["message"]["content"] == "Continue the authorized first stage"
        for event in bridge.events
    )
    assert not bridge.executor._tasks and not bridge.executor._background_launches
    assert bridge.state.instances[0].prompts == ["Original author prompt"]
    assert bridge.state.instances[0].closed


@pytest.mark.parametrize("provider_failure", [False, True])
async def test_string_mcp_results_and_local_read_failure_preserve_the_full_turn(
    bridge, provider_failure
):
    """Local tool errors remain visible, and a later real provider failure still propagates."""
    m = bridge.module
    calls = [
        (
            "workflow",
            "mcp__llm4ad_stage__get_workflow_context",
            {},
            "Workflow context",
            False,
            "Native workflow output",
        ),
        (
            "region",
            "mcp__llm4ad_stage__get_region_context",
            {},
            "Region context",
            False,
            "Native region output",
        ),
        (
            "read",
            "Read",
            {"file_path": ["Invalid native parameter"]},
            "InputValidationError: file_path must be a string",
            True,
            "Native Read error",
        ),
        ("glob", "Glob", {"pattern": "**/*.md"}, "draft.md", False, {"files": ["draft.md"]}),
    ]
    messages = []
    for identity, name, tool_input, content, failed, metadata in calls:
        launch = assistant(m, "", api_id=f"api-{identity}", native_id=f"native-{identity}")
        launch.content = [m.sdk.ToolUseBlock(id=identity, name=name, input=tool_input)]
        messages.extend([launch, parsed_tool_result(m, identity, content, metadata, failed=failed)])
    final = result(
        m, error=provider_failure, text="Real provider failure" if provider_failure else None
    )
    bridge.state.initial = [*messages, assistant(m, "Useful partial work is retained"), final]
    if provider_failure:
        with pytest.raises(m.AgentExecutionError, match="Real provider failure"):
            await bridge.executor.run("Original author prompt", None)
    else:
        await bridge.executor.run("Original author prompt", None)
    for identity, _, tool_input, content, failed, _ in calls:
        started = next(
            event
            for event in bridge.events
            if event["type"] == "tool_start" and event["tool_use_id"] == identity
        )
        completed = next(
            event
            for event in bridge.events
            if event["type"] == "tool_end" and event["tool_use_id"] == identity
        )
        assert started["input"] == tool_input
        assert completed["content"] == content
        assert completed["status"] == ("failed" if failed else "completed")
    assert any(
        event["type"] == "message"
        and event["message"]["content"] == "Useful partial work is retained"
        for event in bridge.events
    )
    assert final in bridge.state.instances[0].delivered
    assert bridge.state.instances[0].closed


@pytest.mark.parametrize("task_key", ["agentId", "task_id"])
async def test_parsed_dict_async_tool_result_still_drains_the_background_task(bridge, task_key):
    """Dict metadata keeps the existing async task correlation through final settlement."""
    m = bridge.module
    launch = assistant(m, "")
    launch.content = [
        m.sdk.ToolUseBlock(id="launch", name="Agent", input={"run_in_background": True})
    ]
    bridge.state.initial = [
        launch,
        parsed_tool_result(
            m, "launch", "Running", {"status": "async_launched", task_key: "worker"}
        ),
        result(m),
        m.sdk.SystemMessage(
            subtype="task_notification", data={"task_id": "worker", "status": "completed"}
        ),
        result(m),
    ]
    await asyncio.wait_for(bridge.executor.run("prompt", None), 1)
    assert bridge.state.instances[0].reads == 2
    assert not bridge.executor._tasks and not bridge.executor._background_launches
    assert bridge.state.instances[0].closed


async def test_interrupt_drains_result_keeps_partial_and_stops_background(bridge):
    """Intentional cancellation retains useful partial text without an API499."""
    m = bridge.module
    bridge.state.initial = [
        stream(m, {"type": "message_start", "message": {"id": "partial"}}),
        stream(
            m, {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Some text"}}
        ),
        m.sdk.SystemMessage(subtype="task_started", data={"task_id": "worker"}),
    ]
    task = asyncio.create_task(bridge.executor.run("prompt", None))
    client = await wait_for_client(bridge)
    async with asyncio.timeout(2):
        while "worker" not in bridge.executor._tasks:
            await asyncio.sleep(0)
    await bridge.executor.interrupt()
    await asyncio.wait_for(task, 1)
    await bridge.executor.close()
    assert client.interrupts == 1 and client.stopped == ["worker"] and client.closed
    partial = next(e["message"] for e in bridge.events if e["type"] == "message")
    assert partial == {
        "id": "partial",
        "role": "assistant",
        "content": "Some text",
        "kind": "text",
        "status": "interrupted",
        "parent_tool_use_id": None,
    }
    assert not any(e["type"] == "error" for e in bridge.events)


async def test_interrupt_during_startup_never_sends_prompt(bridge):
    """Cancellation during initialization withdraws the not-yet-sent prompt."""
    bridge.state.connect_gate = asyncio.Event()
    task = asyncio.create_task(bridge.executor.run("do not send", None))
    client = await wait_for_client(bridge)
    await bridge.executor.interrupt()
    bridge.state.connect_gate.set()
    await asyncio.wait_for(task, 1)
    assert client.prompts == [] and client.closed
    assert bridge.events == [
        {"type": "runtime_status", "runtime_status": {"phase": "initializing", "source": "runtime"}}
    ]


async def test_close_owns_disconnect_and_is_bounded_when_sdk_is_silent(bridge, monkeypatch):
    """A silent SDK cannot keep close blocked after an accepted interrupt."""
    monkeypatch.setattr(bridge.module, "_DRAIN_SECONDS", 0.03)

    async def no_response(client):
        return None

    bridge.state.on_interrupt = no_response
    task = asyncio.create_task(bridge.executor.run("prompt", None))
    client = await wait_for_client(bridge)
    await client.receiving.wait()
    await asyncio.wait_for(bridge.executor.close(), 1)
    await task
    await bridge.executor.close()
    assert client.closed


async def test_provider_failure_raises_and_disconnects(bridge):
    """Genuine provider errors reach the main runtime as exceptions."""
    bridge.state.initial = [result(bridge.module, error=True, text="Upstream unavailable")]
    with pytest.raises(RuntimeError, match="Upstream unavailable"):
        await bridge.executor.run("prompt", None)
    assert bridge.state.instances[0].closed
    assert not [e for e in bridge.events if e["type"] == "error"]


async def test_flagged_assistant_failure_waits_for_result_and_preserves_provider_detail(bridge):
    """A native API error is metadata, not normal prose or a reason to skip its result."""
    m = bridge.module
    failure = assistant(
        m, "API Error: socket ECONNRESET", api_id="failed-api", native_id="failed-native"
    )
    failure.error = "unknown"
    final = result(m, error=True, text="Provider request failed")
    final.api_error_status, final.errors = 502, ["socket ECONNRESET"]
    bridge.state.initial = [failure, final]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert final in bridge.state.instances[0].delivered
    detail = caught.value.detail
    assert detail["code"] == "connection_reset"
    assert detail["sdk_error"] == "unknown" and detail["http_status"] == 502
    assert "ECONNRESET" in detail["technical_detail"]
    assert "Provider request failed" in detail["technical_detail"]
    assert not any(
        e["type"] == "message" and e["message"]["id"] in {"failed-api", "failed-native"}
        for e in bridge.events
    )
    assert bridge.state.instances[0].closed


async def test_flagged_intermediate_error_can_recover_successfully(bridge):
    """SDK recovery is allowed to drain without turning an eventual success into failure."""
    m = bridge.module
    failure = assistant(m, "Temporary upstream failure", api_id="bad", native_id="bad-native")
    failure.error = "server_error"
    bridge.state.initial = [
        failure,
        assistant(m, "Recovered useful answer", api_id="good", native_id="good-native"),
        result(m),
    ]
    await bridge.executor.run("prompt", None)
    rows = [e["message"] for e in bridge.events if e["type"] == "message"]
    assert [row["content"] for row in rows] == ["Recovered useful answer"]
    assert bridge.state.instances[0].closed


@pytest.mark.parametrize(
    "category,code",
    [
        ("authentication_failed", "authentication_failed"),
        ("billing_error", "billing_error"),
        ("rate_limit", "rate_limit"),
        ("invalid_request", "invalid_request"),
        ("server_error", "request_failed"),
        ("future-native-error", "unknown"),
    ],
)
async def test_sdk_categories_survive_terminal_settlement(bridge, category, code):
    """Known native categories remain stable and unknown values retain safe provenance."""
    m = bridge.module
    failure = assistant(m, "Native diagnostic", api_id="bad", native_id="bad-native")
    failure.error = category
    bridge.state.initial = [failure, result(m, error=True)]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert caught.value.detail["sdk_error"] == category
    assert caught.value.detail["code"] == code


async def test_normal_text_quoting_api_error_is_preserved(bridge):
    """Quoted examples and explanations do not constitute native API failures."""
    text = "Example: `API Error: 499 ECONNRESET` is a diagnostic, not this reply's status."
    bridge.state.initial = [assistant(bridge.module, text), result(bridge.module)]
    await bridge.executor.run("prompt", None)
    assert next(e["message"]["content"] for e in bridge.events if e["type"] == "message") == text


async def test_partial_output_survives_a_distinct_sdk_error_stream(bridge):
    """Only flagged API message identities may be grouped with the terminal error."""
    m = bridge.module
    failure = assistant(m, "API Error: ECONNRESET", api_id="bad", native_id="bad-native")
    failure.error = "unknown"
    bridge.state.initial = [
        assistant(m, "Genuine partial output", api_id="good", native_id="good-native"),
        stream(m, {"type": "message_start", "message": {"id": "bad"}}),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "API Error: ECONNRESET"},
            },
        ),
        failure,
        result(m, error=True),
    ]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert "good" not in caught.value.message_ids
    assert "bad" in caught.value.message_ids
    assert any(
        e["type"] == "message" and e["message"]["content"] == "Genuine partial output"
        for e in bridge.events
    )
    assert not any(e["type"] == "message" and e["message"]["id"] == "bad" for e in bridge.events)


async def test_unconfirmed_http_499_stays_a_structured_failure(bridge):
    """Only explicit interruption suppresses a terminal error, never status text alone."""
    final = result(bridge.module, error=True, text="API Error: 499 request aborted upstream")
    final.api_error_status = 499
    bridge.state.initial = [final]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert caught.value.detail["http_status"] == 499
    assert caught.value.detail["source"] == "provider"


async def test_synthetic_error_without_api_id_keeps_unfinished_text_and_thinking(bridge):
    """Fallback partial lookup cannot turn unrelated unfinished work into an error row."""
    m = bridge.module
    failure = assistant(m, "API Error: socket ECONNRESET", api_id=None, native_id="synthetic-error")
    failure.error = "unknown"
    bridge.state.initial = [
        stream(m, {"type": "message_start", "message": {"id": "good"}}),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "Genuine unfinished analysis"},
            },
        ),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "Useful unfinished thinking"},
            },
        ),
        failure,
        result(m, error=True),
    ]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert "good" not in caught.value.message_ids
    assert "good:thinking" not in caught.value.message_ids
    rows = {e["message"]["id"]: e["message"] for e in bridge.events if e["type"] == "message"}
    assert rows["good"]["content"] == "Genuine unfinished analysis"
    assert rows["good:thinking"]["content"] == "Useful unfinished thinking"


async def test_correlated_error_prefix_without_api_id_is_grouped_without_thinking_loss(bridge):
    """Confirmed error text identifies its own streamed prefix, not unrelated reasoning."""
    m = bridge.module
    failure = assistant(m, "API Error: socket ECONNRESET", api_id=None, native_id="synthetic-error")
    failure.error = "unknown"
    bridge.state.initial = [
        stream(m, {"type": "message_start", "message": {"id": "bad"}}),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "API Error: socket"},
            },
        ),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "Useful pending thinking"},
            },
        ),
        failure,
        result(m, error=True),
    ]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert "bad" in caught.value.message_ids
    assert "bad:thinking" not in caught.value.message_ids
    assert any(
        e["type"] == "message" and e["message"]["content"] == "Useful pending thinking"
        for e in bridge.events
    )


async def test_child_api_error_is_visible_in_child_scope_without_poisoning_parent(bridge):
    """A child SDK failure followed by parent success is not a failed main turn."""
    m = bridge.module
    failure = assistant(
        m,
        "Child request rate limited",
        api_id="child-error",
        native_id="child-native",
        parent="agent-tool",
    )
    failure.error = "rate_limit"
    bridge.state.initial = [failure, assistant(m, "Parent completes successfully"), result(m)]
    await bridge.executor.run("prompt", None)
    child = next(
        e["message"]
        for e in bridge.events
        if e["type"] == "message" and e["message"].get("error_detail")
    )
    assert child["parent_tool_use_id"] == "agent-tool"
    assert child["error_detail"]["code"] == "rate_limit"
    assert any(
        e["type"] == "message" and e["message"]["content"] == "Parent completes successfully"
        for e in bridge.events
    )


@pytest.mark.parametrize(
    "failure,code,source",
    [
        ("process", "runtime_failed", "runtime"),
        ("missing", "runtime_unavailable", "runtime"),
        ("connection", "connection_failed", "transport"),
        ("json", "response_parse_failed", "runtime"),
        ("timeout", "timeout", "runtime"),
    ],
)
async def test_sdk_process_transport_and_parse_errors_retain_their_layer(
    bridge, failure, code, source
):
    """Local execution failures are not invented provider billing or auth failures."""
    m = bridge.module
    errors = {
        "process": lambda: m.sdk.ProcessError(
            "Process exited", exit_code=1, stderr="Useful stderr"
        ),
        "missing": lambda: m.sdk.CLINotFoundError("CLI missing"),
        "connection": lambda: m.sdk.CLIConnectionError("connect ECONNREFUSED"),
        "json": lambda: m.sdk.CLIJSONDecodeError("{broken", ValueError("Bad JSON")),
        "timeout": lambda: TimeoutError("request timed out"),
    }
    bridge.state.initial = [errors[failure]()]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert caught.value.detail["code"] == code
    assert caught.value.detail["source"] == source
    assert caught.value.detail["sdk_error"] is None
    if failure == "process":
        assert "Useful stderr" in caught.value.detail["technical_detail"]
    assert bridge.state.instances[0].closed


@pytest.mark.parametrize(
    "subtype", ["error_max_turns", "error_max_budget_usd", "error_during_execution"]
)
async def test_result_only_execution_error_is_not_attributed_to_the_provider(bridge, subtype):
    """SDK loop settlement without API failure evidence belongs to execution."""
    final = result(bridge.module, error=True, text="The SDK could not finish execution")
    final.subtype = subtype
    bridge.state.initial = [final]
    with pytest.raises(RuntimeError) as caught:
        await bridge.executor.run("prompt", None)
    assert caught.value.detail["source"] == "runtime"
    assert caught.value.detail["code"] == "runtime_failed"
    assert caught.value.detail["http_status"] is None


async def test_runtime_progress_starts_before_connect_and_waits_after_query(bridge):
    """A slow connection and a queued prompt expose distinct factual phases."""
    bridge.state.connect_gate = asyncio.Event()
    bridge.state.initial = [result(bridge.module)]
    task = asyncio.create_task(bridge.executor.run("Author prompt", None))
    await wait_for_client(bridge)
    statuses = [
        event["runtime_status"] for event in bridge.events if event["type"] == "runtime_status"
    ]
    assert statuses == [{"phase": "initializing", "source": "runtime"}]
    bridge.state.connect_gate.set()
    await asyncio.wait_for(task, 1)
    statuses = [
        event["runtime_status"] for event in bridge.events if event["type"] == "runtime_status"
    ]
    assert statuses[:2] == [
        {"phase": "initializing", "source": "runtime"},
        {"phase": "waiting_model", "source": "runtime"},
    ]


async def test_root_stream_progress_is_coalesced_and_child_output_cannot_overwrite_it(bridge):
    """Status follows real root thought/text while child streams stay separately scoped."""
    m = bridge.module
    bridge.state.initial = [
        stream(m, {"type": "message_start", "message": {"id": "root"}}),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "Actual thought"},
            },
        ),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": " continues"},
            },
        ),
        stream(m, {"type": "message_start", "message": {"id": "child"}}, parent="child-tool"),
        stream(
            m,
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Child text"}},
            parent="child-tool",
        ),
        stream(
            m,
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Root answer"}},
        ),
        result(m),
    ]
    await bridge.executor.run("prompt", None)
    phases = [
        event["runtime_status"]["phase"]
        for event in bridge.events
        if event["type"] == "runtime_status"
    ]
    assert phases == ["initializing", "waiting_model", "responding", "thinking", "responding"]
    assert any(
        event["type"] == "text_delta" and event.get("parent_tool_use_id") == "child-tool"
        for event in bridge.events
    )


async def test_root_tool_and_user_interaction_progress_stay_live_turn_scoped(bridge):
    """Actual tool execution and user input waits change status without synthetic thought."""

    async def query(client):
        await bridge.executor._tool_start("root-tool", "Read", {"file_path": "proposal.typ"})
        await bridge.executor._tool_start(
            "child-tool", "Write", {"file_path": "child.md"}, "child-agent"
        )
        await bridge.executor._tool_end("child-tool", "Child output")
        await bridge.executor._tool_end("root-tool", "Root output")
        await bridge.executor._interact("AskUserQuestion", {"questions": []}, "question")
        client.queue.put_nowait(result(bridge.module))

    bridge.state.on_query = query
    await bridge.executor.run("prompt", None)
    statuses = [
        event["runtime_status"] for event in bridge.events if event["type"] == "runtime_status"
    ]
    phases = [event["phase"] for event in statuses]
    assert "tool_running" in phases and "waiting_user" in phases
    assert (
        next(event for event in statuses if event["phase"] == "tool_running")["tool_name"] == "Read"
    )
    assert not any(event.get("tool_name") == "Write" for event in statuses)
    before = list(statuses)
    await bridge.executor._tool_start("late-tool", "Edit", {})
    after = [
        event["runtime_status"] for event in bridge.events if event["type"] == "runtime_status"
    ]
    assert after == before


async def test_cancelled_sdk_cannot_publish_late_progress(bridge):
    """After stopping, late native output never recreates an activity status."""
    task = asyncio.create_task(bridge.executor.run("prompt", None))
    client = await wait_for_client(bridge)
    await client.receiving.wait()
    await bridge.executor.interrupt()
    await asyncio.wait_for(task, 1)
    before = [event for event in bridge.events if event["type"] == "runtime_status"]
    assert before
    await bridge.executor._translate(
        stream(bridge.module, {"type": "message_start", "message": {"id": "late"}})
    )
    assert [event for event in bridge.events if event["type"] == "runtime_status"] == before


async def test_official_requesting_compaction_and_null_status_use_root_facts_only(bridge):
    """Official requesting and compaction states do not let idle/null erase output."""
    m = bridge.module

    def system(subtype, **data):
        return m.sdk.SystemMessage(
            subtype=subtype,
            data={"type": "system", "subtype": subtype, "session_id": "native-session", **data},
        )

    bridge.state.initial = [
        system("init"),
        system("status", status="requesting"),
        stream(m, {"type": "message_start", "message": {"id": "root"}}),
        system("status", status=None),
        system("status", status="compacting"),
        system("status"),
        system("status", status="compacting"),
        system("status", status=None),
        system("status", status="future-unknown", raw="private-provider-data"),
        system("status", status="compacting", session_id="child-native"),
        system("tool_progress", tool_name="Ignored raw pseudo-subtype"),
        result(m),
    ]
    await bridge.executor.run("prompt", None)
    statuses = [
        event["runtime_status"] for event in bridge.events if event["type"] == "runtime_status"
    ]
    assert [value["phase"] for value in statuses] == [
        "initializing",
        "waiting_model",
        "waiting_model",
        "responding",
        "compacting",
        "waiting_model",
    ]
    assert "private-provider-data" not in json.dumps(statuses)


async def test_official_api_retry_preserves_fractional_jitter_and_exact_retry_attempt(bridge):
    """The first retry is one; SDK persistent retry counters may exceed max_retries."""
    m = bridge.module

    def retry(**data):
        return m.sdk.SystemMessage(
            subtype="api_retry",
            data={
                "type": "system",
                "subtype": "api_retry",
                "session_id": "native-session",
                "attempt": 1,
                "max_retries": 6,
                "retry_delay_ms": 1.5,
                "error_status": 503,
                "error": "Authorization: Bearer private-sdk-diagnostic",
                **data,
            },
        )

    bridge.state.initial = [
        m.sdk.SystemMessage(subtype="init", data={"session_id": "native-session"}),
        retry(),
        retry(),
        retry(attempt=7, retry_delay_ms=1500.25, error_status=429),
        retry(session_id="child-native"),
        retry(parent_tool_use_id="child-tool"),
        retry(attempt=False, max_retries=-1, retry_delay_ms="1.5", error_status=None),
        result(m),
    ]
    await bridge.executor.run("prompt", None)
    retries = [
        event["runtime_status"]
        for event in bridge.events
        if event["type"] == "runtime_status" and event["runtime_status"]["phase"] == "retrying"
    ]
    assert retries == [
        {
            "phase": "retrying",
            "source": "sdk",
            "retry_attempt": 1,
            "max_retries": 6,
            "retry_delay_ms": 1.5,
            "http_status": 503,
        },
        {
            "phase": "retrying",
            "source": "sdk",
            "retry_attempt": 7,
            "max_retries": 6,
            "retry_delay_ms": 1500.25,
            "http_status": 429,
        },
        {"phase": "retrying", "source": "sdk"},
    ]
    assert bridge.executor._native_id == "native-session"
    assert "private-sdk-diagnostic" not in json.dumps(bridge.events)


async def test_typed_rate_limit_rejection_and_root_recovery_do_not_infer_quota_pauses(bridge):
    """Only a rejected root rate-limit event can set a rate-limited phase."""
    m = bridge.module
    if not hasattr(m.sdk, "RateLimitEvent"):
        pytest.skip("Typed rate-limit events require deployed SDK 0.1.80")

    def rate(state, *, session="native-session", overage=None):
        return m.sdk.RateLimitEvent(
            rate_limit_info=m.sdk.RateLimitInfo(status=state, overage_status=overage),
            uuid=str(uuid4()),
            session_id=session,
        )

    bridge.state.initial = [
        m.sdk.SystemMessage(subtype="init", data={"session_id": "native-session"}),
        rate("allowed_warning", overage="rejected"),
        rate("rejected"),
        rate("rejected"),
        rate("allowed", session="child-native"),
        m.sdk.SystemMessage(
            subtype="status", data={"session_id": "native-session", "status": None}
        ),
        rate("allowed"),
        result(m),
    ]
    await bridge.executor.run("prompt", None)
    phases = [
        event["runtime_status"]["phase"]
        for event in bridge.events
        if event["type"] == "runtime_status"
    ]
    assert phases == ["initializing", "waiting_model", "rate_limited", "waiting_model"]


async def test_interaction_callback_failure_reaches_main_runtime(bridge):
    """The SDK cannot swallow a failed bridge callback behind a tool denial."""

    async def broken_interaction(*args):
        raise LookupError("Interaction service unavailable")

    async def ask(client):
        await client.options.hooks["PreToolUse"][0].hooks[0](
            {
                "hook_event_name": "PreToolUse",
                "tool_name": "AskUserQuestion",
                "tool_input": {"questions": []},
                "tool_use_id": "question",
            },
            "question",
            {},
        )
        client.queue.put_nowait(result(bridge.module))

    bridge.executor.interaction = broken_interaction
    bridge.state.on_query = ask
    with pytest.raises(LookupError, match="Interaction service unavailable"):
        await bridge.executor.run("prompt", None)
    assert bridge.state.instances[0].closed


async def test_env_credentials_are_sdk_only_and_do_not_enter_events(bridge, monkeypatch):
    """Passing provider credentials never mutates the host environment or events."""
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "host-token")
    bridge.executor.env["ANTHROPIC_AUTH_TOKEN"] = "private-profile-token"
    bridge.state.initial = [assistant(bridge.module, "Reply"), result(bridge.module)]
    await bridge.executor.run("prompt", None)
    import os

    assert os.environ["ANTHROPIC_AUTH_TOKEN"] == "host-token"
    assert bridge.state.instances[0].options.env["ANTHROPIC_AUTH_TOKEN"] == "private-profile-token"
    assert "private-profile-token" not in json.dumps(bridge.events)


async def test_tool_hooks_normalize_results_artifacts_and_read_state_retry(bridge):
    """Successful writes announce artifacts; native read-state errors request Read."""
    await pre(bridge, "Write", {"file_path": "proposal.typ"})
    data = {
        "hook_event_name": "PostToolUse",
        "tool_name": "Write",
        "tool_input": {"file_path": "proposal.typ"},
        "tool_use_id": "call-1",
        "tool_response": "written",
    }
    await bridge.executor._post_tool(data, "call-1", {})
    await bridge.executor._post_tool(
        {
            **data,
            "hook_event_name": "PostToolUseFailure",
            "tool_use_id": "failed",
            "error": "File has not been read yet",
        },
        "failed",
        {},
    )
    assert next(e for e in bridge.events if e["type"] == "tool_end")["content"] == "written"
    assert next(e for e in bridge.events if e["type"] == "artifact_changed")["path"] == str(
        bridge.root / "proposal.typ"
    )
    output = await bridge.executor._post_tool(
        {**data, "hook_event_name": "PostToolUseFailure", "error": "File modified since last read"},
        "call-1",
        {},
    )
    assert "native Read" in output["hookSpecificOutput"]["additionalContext"]


def test_skills_symlink_install_preserves_main_and_helper_skills(bridge, tmp_path, monkeypatch):
    """The pin's supported skills API discovers only trusted installed skills."""
    source = tmp_path / "skills"
    for name in ("coordinator", "helper-method"):
        path = source / name
        path.mkdir(parents=True)
        (path / "SKILL.md").write_text(f"---\nname: {name}\ndescription: Test\n---\nRead evidence.")
    monkeypatch.setenv("LLM4AD_SKILLS_ROOT", str(source))
    bridge.executor.profile.update(
        skills=["coordinator", "helper-method"], mainSkills=["coordinator"]
    )
    bridge.executor.agents["analysis"] = {
        "description": "Check",
        "prompt": "Read only",
        "tools": ["Read"],
        "skills": ["helper-method"],
    }
    options = bridge.executor._options(None)
    assert options.skills == ["coordinator"]
    assert options.agents["analysis"].skills == ["helper-method"]
    link = Path(options.env["CLAUDE_CONFIG_DIR"]) / "skills/helper-method"
    assert link.is_symlink() and link.resolve() == source / "helper-method"
    assert bridge.executor._file_allowed("Read", {"file_path": str(link / "SKILL.md")})
    assert not bridge.executor._file_allowed("Write", {"file_path": str(link / "SKILL.md")})
    bridge.executor._options(None)


def test_invalid_skill_cannot_escape_source_or_replace_existing_config(
    bridge, tmp_path, monkeypatch
):
    """Invalid names and an existing conflicting config fail before SDK startup."""
    bridge.executor.profile["skills"] = ["../../private"]
    with pytest.raises(ValueError, match="Skill name"):
        bridge.executor._options(None)
    source = tmp_path / "skills"
    (source / "safe").mkdir(parents=True)
    (source / "safe/SKILL.md").write_text("Test")
    monkeypatch.setenv("LLM4AD_SKILLS_ROOT", str(source))
    bridge.executor.profile["skills"] = ["safe"]
    destination = bridge.executor.config_dir / "skills/safe"
    destination.mkdir(parents=True)
    (destination / "keep").write_text("existing")
    with pytest.raises(ValueError, match="conflicts"):
        bridge.executor._options(None)
    assert (destination / "keep").read_text() == "existing"


def test_legacy_managed_skill_copy_is_archived_before_canonical_link(bridge, tmp_path, monkeypatch):
    """Real older workspaces retain their copied skill while new runs use one source."""
    source = tmp_path / "skill-source"
    (source / "safe").mkdir(parents=True)
    (source / "safe/SKILL.md").write_text("Current platform skill")
    monkeypatch.setenv("LLM4AD_SKILLS_ROOT", str(source))
    legacy = bridge.root.parent / ".cloudcli"
    legacy.mkdir()
    (legacy / "auth.db").write_bytes(b"SQLite format 3\x00")
    config = legacy / ".claude"
    target = config / "skills/safe"
    target.mkdir(parents=True)
    (target / "SKILL.md").write_text("Original copied skill")
    (target / "notes.md").write_text("Preserved evidence")
    bridge.executor.config_dir = config
    bridge.executor.env["CLAUDE_CONFIG_DIR"] = str(config)
    bridge.executor.profile["skills"] = ["safe"]
    bridge.executor._options(None)
    assert target.is_symlink() and target.resolve() == source / "safe"
    archived = list((config / ".skill-migration-backup").iterdir())
    assert len(archived) == 1
    assert (archived[0] / "SKILL.md").read_text() == "Original copied skill"
    assert (archived[0] / "notes.md").read_text() == "Preserved evidence"
    bridge.executor._options(None)
    assert len(list((config / ".skill-migration-backup").iterdir())) == 1


@pytest.mark.parametrize("task_type", ["local_agent", "local_bash", None])
async def test_task_attribution_survives_progress_and_terminal_events(bridge, task_type):
    """Keep explicit native task classification and launcher identity without guessing."""
    from claude_agent_sdk._internal.message_parser import parse_message

    common = {"task_id": "native-task", "session_id": "native-session", "uuid": str(uuid4())}
    started = {
        "type": "system",
        "subtype": "task_started",
        "description": "Check evidence",
        "tool_use_id": "launch-call",
        **common,
    }
    if task_type is not None:
        started["task_type"] = task_type
    bridge.state.initial = [
        parse_message(started),
        parse_message(
            {
                "type": "system",
                "subtype": "task_progress",
                "description": "Reading evidence",
                "usage": {"total_tokens": 4, "tool_uses": 1, "duration_ms": 20},
                **common,
            }
        ),
        parse_message(
            {
                "type": "system",
                "subtype": "task_notification",
                "status": "completed",
                "output_file": "native-result.txt",
                "summary": "Evidence checked",
                **common,
            }
        ),
        result(bridge.module),
    ]
    await bridge.executor.run("Check", None)
    events = [event for event in bridge.events if event["type"] == "agent_status"]
    assert [event["status"] for event in events] == ["running", "running", "completed"]
    assert [event["description"] for event in events] == [
        "Check evidence",
        "Reading evidence",
        "Evidence checked",
    ]
    assert all(event["tool_use_id"] == "launch-call" for event in events)
    assert all(event.get("task_type") == task_type for event in events)
    if task_type is None:
        assert all("task_type" not in event for event in events)
    assert all("parent_tool_use_id" not in event for event in events)


@pytest.mark.parametrize("failed", [False, True])
async def test_hook_agent_identity_is_not_a_parent_call_and_late_native_parent_enriches(
    bridge, failed
):
    """A completed hook-first call can acquire verified ownership without rerunning it."""
    m = bridge.module
    bridge.executor.agents["analysis"] = {"tools": ["Read"]}
    await bridge.executor._subagent(
        {"agent_id": "opaque-agent", "agent_type": "analysis"}, None, {}
    )
    await pre(bridge, "Read", {"file_path": "proposal.typ"}, agent_id="opaque-agent")
    first = next(event for event in bridge.events if event["type"] == "tool_start")
    assert first["agent_id"] == "opaque-agent"
    assert "parent_tool_use_id" not in first
    await bridge.executor._tool_end("call-1", "Original result", failed=failed)
    native = m.sdk.AssistantMessage(
        content=[
            m.sdk.ToolUseBlock(
                id="call-1",
                name="Read",
                input={"file_path": "proposal.typ"},
            )
        ],
        model="workspace-model",
        parent_tool_use_id="verified-launch",
    )
    await bridge.executor._translate(native)
    enriched = [event for event in bridge.events if event["type"] == "tool_start"]
    assert len(enriched) == 2
    assert enriched[-1]["tool_use_id"] == "call-1"
    assert enriched[-1]["parent_tool_use_id"] == "verified-launch"
    assert enriched[-1]["agent_id"] == "opaque-agent"
    assert enriched[-1]["status"] == ("failed" if failed else "completed")
    assert len([event for event in bridge.events if event["type"] == "tool_end"]) == 1
    before = list(bridge.events)
    await bridge.executor._translate(native)
    assert bridge.events == before


async def test_task_link_and_type_are_not_inferred_or_shared_between_tasks(bridge):
    """A known agent task cannot classify or link a different unclassified background task."""
    m = bridge.module
    bridge.state.initial = [
        m.sdk.SystemMessage(
            subtype="task_started",
            data={
                "task_id": "known",
                "task_type": "local_agent",
                "tool_use_id": "agent-launch",
            },
        ),
        m.sdk.SystemMessage(
            subtype="task_started",
            data={
                "task_id": "unknown",
                "description": "Agent: plausible but unverified",
            },
        ),
        m.sdk.SystemMessage(
            subtype="task_notification",
            data={
                "task_id": "known",
                "status": "completed",
            },
        ),
        m.sdk.SystemMessage(
            subtype="task_notification",
            data={
                "task_id": "unknown",
                "status": "stopped",
            },
        ),
        result(m),
    ]
    await bridge.executor.run("Check", None)
    events = [event for event in bridge.events if event["type"] == "agent_status"]
    unknown = [event for event in events if event["task_id"] == "unknown"]
    assert len(unknown) == 2
    assert all("task_type" not in event and "tool_use_id" not in event for event in unknown)
    assert [event["status"] for event in unknown] == ["running", "stopped"]


@pytest.mark.parametrize("parent", [None, "verified-launch"])
async def test_native_tool_scope_distinguishes_confirmed_root_from_unknown_hook(bridge, parent):
    """Only the SDK parent field can promote an unknown hook scope to root or child."""
    m = bridge.module
    await pre(bridge, "Read", {"file_path": "proposal.typ"})
    first = next(event for event in bridge.events if event["type"] == "tool_start")
    assert "parent_tool_use_id" not in first
    await bridge.executor._translate(
        m.sdk.AssistantMessage(
            content=[m.sdk.ToolUseBlock(id="call-1", name="Read", input={})],
            model="workspace-model",
            parent_tool_use_id=parent,
        )
    )
    enriched = [event for event in bridge.events if event["type"] == "tool_start"][-1]
    assert "parent_tool_use_id" in enriched and enriched["parent_tool_use_id"] == parent
    assert enriched["input"] == {"file_path": "proposal.typ"}


@pytest.mark.parametrize("via", ["hook", "permission"])
async def test_interaction_callback_has_an_existing_attributed_tool_row(bridge, via):
    """Store callbacks can join an interaction to its tool without changing their signature."""

    async def answer(tool, value, tool_id):
        starts = [event for event in bridge.events if event["type"] == "tool_start"]
        assert len(starts) == 1 and starts[0]["tool_use_id"] == tool_id
        assert starts[0]["tool_name"] == tool
        assert starts[0]["input"] == value
        return {"answers": {"Question": "Answer"}}

    bridge.executor.interaction = answer
    value = {"questions": []}
    if via == "hook":
        await pre(bridge, "AskUserQuestion", value, tool_id="question")
    else:
        await bridge.executor._permission(
            "AskUserQuestion",
            value,
            SimpleNamespace(tool_use_id="question", agent_id=None),
        )
    assert len([event for event in bridge.events if event["type"] == "tool_start"]) == 1


@pytest.mark.parametrize("parent", [None, "verified-launch"])
async def test_partial_and_completed_output_carry_the_same_verified_native_scope(bridge, parent):
    """First text/thinking frames and their final rows share explicit root/child metadata."""
    m = bridge.module
    bridge.state.initial = [
        stream(m, {"type": "message_start", "message": {"id": "scoped"}}, parent=parent),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "Native reasoning"},
            },
            parent=parent,
        ),
        stream(
            m,
            {
                "type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "Native text"},
            },
            parent=parent,
        ),
        assistant(m, "Native text", api_id="scoped", native_id="scoped-uuid", parent=parent),
        result(m),
    ]
    await bridge.executor.run("Check", None)
    deltas = [event for event in bridge.events if event["type"] in {"text_delta", "thinking_delta"}]
    assert len(deltas) == 2
    assert all(
        "parent_tool_use_id" in event and event["parent_tool_use_id"] == parent for event in deltas
    )
    message = next(event["message"] for event in bridge.events if event["type"] == "message")
    assert "parent_tool_use_id" in message and message["parent_tool_use_id"] == parent
