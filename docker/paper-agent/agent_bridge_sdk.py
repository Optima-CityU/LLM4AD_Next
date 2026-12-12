"""SDK-owned Claude execution for the workspace-local paper agent bridge.

The supported SDK is ``claude-agent-sdk>=0.1.80,<0.2``. Lifecycle calls stay
in the task that connected the SDK's AnyIO transport. The bridge owns history,
interactions, and turn settlement; this module only emits normalized events.
"""

from __future__ import annotations

import asyncio
import copy
import json
import math
import os
import re
import stat
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import claude_agent_sdk as sdk
from agent_bridge_errors import (
    AgentExecutionError,
    _profile_secrets,
    make_error_detail,
    redact_error_text,
)
from agent_bridge_input import ensure_plain_chat_text

_CONFIRM_DOCUMENT = "mcp__llm4ad_stage__confirm_final_document"
_RENDER_DOCUMENT = "mcp__llm4ad_stage__render_final_document"
_RETIRED_REVIEW_WRITER = "mcp__llm4ad_stage__record_reviewer_feedback"
_INTERACTIVE = {"AskUserQuestion", "ExitPlanMode", _CONFIRM_DOCUMENT}
_READ_TOOLS = {"Read", "Glob", "Grep"}
_WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
_WEB_TOOLS = {"WebSearch", "WebFetch", "ToolSearch"}
_LAYOUT_BUILTINS = _READ_TOOLS | {"Write", "Edit", "AskUserQuestion"}
_LAYOUT_READS = _READ_TOOLS | {
    "mcp__llm4ad_stage__get_workflow_context",
    "mcp__llm4ad_stage__get_region_context",
    "mcp__llm4ad_stage__get_proposal_finalization",
}
_LAYOUT_TOOLS = _LAYOUT_BUILTINS | _LAYOUT_READS | {_RENDER_DOCUMENT, _CONFIRM_DOCUMENT}
_SKILL_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,127}\Z")
_DRAIN_SECONDS = 5.0
_UNKNOWN_PARENT = object()
_READ_AGAIN = (
    "Native file-tool read state may have reset on resume or compaction. "
    "Before editing or overwriting an existing file, use the native Read tool "
    "on its current contents again. MCP content, summaries, and another "
    "agent's reads do not register a native Read. New files can use Write directly."
)


def _canonical(path: str | Path) -> Path | None:
    """Resolve existing ancestors without accepting dangling symlinks."""
    candidate = Path(path)
    try:
        return candidate.resolve(strict=True)
    except FileNotFoundError:
        if candidate.is_symlink() or candidate.parent == candidate:
            return None
        parent = _canonical(candidate.parent)
        return Path(os.path.normpath(parent / candidate.name)) if parent is not None else None
    except (OSError, RuntimeError, ValueError):
        return None


def _inside(root: Path, path: Path) -> bool:
    return path == root or root in path.parents


def _matches(rule: str, tool: str, value: dict) -> bool:
    if rule == tool:
        return True
    match = re.fullmatch(r"Bash\((.+):\*\)", rule)
    command = value.get("command")
    return bool(
        tool == "Bash"
        and match
        and isinstance(command, str)
        and command.strip().startswith(match[1])
    )


def _content(value: Any) -> str:
    """Render genuine text while preserving structured native tool payloads as JSON."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(_content(item) for item in value)
    if isinstance(value, dict):
        return (
            value["text"]
            if value.get("type") == "text" and isinstance(value.get("text"), str)
            else json.dumps(value, ensure_ascii=False)
        )
    return "" if value is None else str(value)


def _attribution(parent: Any = _UNKNOWN_PARENT, agent_id: Any = None) -> dict:
    """Keep verified SDK call ancestry separate from an opaque hook agent identity."""
    detail = {}
    if parent is None or isinstance(parent, str) and parent:
        detail["parent_tool_use_id"] = parent
    if isinstance(agent_id, str) and agent_id:
        detail["agent_id"] = agent_id
    return detail


@dataclass
class _ThinkingRow:
    """Track one native thinking index without exposing signatures or guessing durations."""

    identity: str
    index: int | None
    content: str = ""
    status: str = "running"
    full: dict[str, str] = field(default_factory=dict)


@dataclass
class _Partial:
    """Track streamed text until its full message or interruption arrives."""

    api_id: str
    parent: str | None
    deltas: list[tuple[str, str]] = field(default_factory=list)
    completed: dict[str, dict[str, str]] = field(default_factory=dict)
    thinking: dict[int | None, _ThinkingRow] = field(default_factory=dict)
    thinking_full: dict[str, _ThinkingRow] = field(default_factory=dict)


class ClaudeExecutor:
    """Execute one turn through the official bidirectional Python SDK.

    Args:
        profile: Backend-owned paper runtime configuration.
        emit: Async receiver of normalized, JSON-compatible events.
        interaction: Async approval/question callback. Return ``None`` to deny,
            or ``{"allow": bool, "updatedInput": dict}``. AskUserQuestion also
            accepts ``{"answers": {...}}``. Cancellation releases pending waits.

    ``resumeAt`` is an inclusive last-kept native message UUID, used with the
    native session supplied to ``run``. It forks via the official CLI flag;
    it does not roll back workspace files. Errors propagate to the bridge.
    """

    def __init__(
        self,
        profile: dict,
        emit: Callable[[dict], Awaitable[None]],
        interaction: Callable[[str, dict, str | None], Awaitable[dict | None]],
    ) -> None:
        """Initialize one executor without connecting or changing process env."""
        self.profile = copy.deepcopy(profile)
        self._emit_callback = emit
        self.interaction = interaction
        root = self.profile.get("workspaceRoot")
        if not isinstance(root, str) or not Path(root).is_absolute():
            raise ValueError("workspaceRoot must be an absolute path")
        self.root = Path(os.path.abspath(root))
        if _canonical(root) != self.root or not self.root.is_dir():
            raise ValueError("workspaceRoot must be an existing canonical directory")
        self.env = dict(self.profile.get("env") or {})
        self.config_dir = Path(
            self.env.get("CLAUDE_CONFIG_DIR")
            or os.environ.get("CLAUDE_CONFIG_DIR")
            or os.environ.get("LLM4AD_CLAUDE_CONFIG_DIR")
            or self.root.parent / ".agent-bridge" / ".claude"
        )
        self.env["CLAUDE_CONFIG_DIR"] = str(self.config_dir)
        if not self.config_dir.is_absolute():
            raise ValueError("CLAUDE_CONFIG_DIR must be an absolute path")
        settings = self.profile.get("toolsSettings") or {}
        # A resumed session can carry a profile issued before author-only review intake.
        self.allowed = [
            tool for tool in settings.get("allowedTools") or [] if tool != _RETIRED_REVIEW_WRITER
        ]
        stage = (self.profile.get("mcpServers") or {}).get("llm4ad_stage")
        if isinstance(stage, dict) and isinstance(stage.get("env"), dict):
            stage["env"].pop("LLM4AD_REVIEW_RECORD_URL", None)
        self.disallowed = list(
            dict.fromkeys([*(settings.get("disallowedTools") or []), *sorted(_WEB_TOOLS)])
        )
        self._layout_adapter: Path | None = None
        source_id = self.profile.get("layoutSourceVersionId")
        if source_id is not None:
            # workspaceRoot is the source directory immediately below the workspace mount.
            source = UUID(str(source_id))
            self._layout_adapter = (
                self.root.parent / f".research/drafts/typesetting/{source}/layout.typ"
            )
            self.disallowed.extend(sorted(set(self.allowed) - _LAYOUT_TOOLS - set(self.disallowed)))
            self.allowed = [tool for tool in self.allowed if tool in _LAYOUT_TOOLS]
        self.agents = self.profile.get("agents") or {}
        for helper in self.agents.values():
            if helper.get("tools"):
                helper["tools"] = [
                    tool for tool in helper["tools"] if tool != _RETIRED_REVIEW_WRITER
                ]
        self._agent_types: dict[str, str] = {}
        self._client: Any = None
        self._owner: asyncio.Task | None = None
        self._finished = asyncio.Event()
        self._finished.set()
        self._stop = asyncio.Event()
        self._timeout: asyncio.Timeout | None = None
        self._interrupted = False
        self._closed = False
        self._connected = False
        self._interrupt_sent = False
        self._native_id: str | None = None
        self._partials: dict[tuple[str | None, str], _Partial] = {}
        self._active_partial: dict[str | None, tuple[str | None, str]] = {}
        self._tools: dict[str, dict] = {}
        self._ended_tools: set[str] = set()
        self._tool_results: dict[str, dict] = {}
        self._tasks: dict[str, dict] = {}
        self._task_attribution: dict[str, dict] = {}
        self._background_launches: set[str] = set()
        self._decisions: dict[str, Any] = {}
        self._callback_error: Exception | None = None
        self._installed_skills: dict[Path, Path] = {}
        self._prompt: str | None = None
        self._user_anchored = False
        self._pending_failure: dict | None = None
        self._terminal_failure: dict | None = None
        self._error_message_ids: list[str] = []
        self._last_runtime_status: dict | None = None

    async def _runtime_status(self, phase: str, *, source: str = "sdk", **facts) -> None:
        """Emit distinct current facts only while this executor still owns a live turn."""
        if self._owner is None or self._interrupted or self._stop.is_set() or self._closed:
            return
        detail = {"phase": phase, "source": source}
        for fact_name, lower, upper in (
            ("retry_attempt", 1, 2**53 - 1),
            ("max_retries", 0, 2**53 - 1),
            ("http_status", 100, 599),
        ):
            value = facts.get(fact_name)
            if type(value) is int and value >= lower and (upper is None or value <= upper):
                detail[fact_name] = value
        delay = facts.get("retry_delay_ms")
        if type(delay) in {int, float} and delay >= 0:
            try:
                if math.isfinite(delay):
                    detail["retry_delay_ms"] = delay
            except OverflowError:
                pass
        if isinstance(facts.get("tool_name"), str) and facts["tool_name"]:
            detail["tool_name"] = redact_error_text(
                facts["tool_name"], _profile_secrets({**self.profile, "env": self.env})
            )
        if detail == self._last_runtime_status:
            return
        await self._emit({"type": "runtime_status", "runtime_status": detail})
        self._last_runtime_status = detail

    async def _system_progress(self, subtype: str, data: dict) -> None:
        """Project only known official root system states, never their raw envelope."""
        if (
            not isinstance(data, dict)
            or data.get("parent_tool_use_id") is not None
            or data.get("agent_id") is not None
        ):
            return
        session_id = data.get("session_id")
        if session_id is not None and session_id != self._native_id:
            return
        phase = (self._last_runtime_status or {}).get("phase")
        if subtype == "status":
            if "status" not in data:
                return
            if data.get("status") == "compacting":
                await self._runtime_status("compacting")
            elif (
                data.get("status") == "requesting"
                or data.get("status") is None
                and phase == "compacting"
            ):
                await self._runtime_status("waiting_model")
        elif subtype == "compact_boundary" and phase == "compacting":
            await self._runtime_status("waiting_model")
        elif (
            subtype == "api_retry" and isinstance(session_id, str) and session_id == self._native_id
        ):
            await self._runtime_status(
                "retrying",
                retry_attempt=data.get("attempt"),
                max_retries=data.get("max_retries"),
                retry_delay_ms=data.get("retry_delay_ms"),
                http_status=data.get("error_status"),
            )

    def _failure_detail(self, text: str, **kwargs) -> dict:
        return make_error_detail(
            text, secrets=_profile_secrets({**self.profile, "env": self.env}), **kwargs
        )

    async def _assistant_failure(self, message, partial, key, message_id, native_message_id):
        """Hold a confirmed API failure without publishing its body as normal text."""
        parent = message.parent_tool_use_id
        text = "\n".join(
            block.text for block in message.content if isinstance(block, sdk.TextBlock)
        )
        text = text or f"Claude assistant error: {message.error}"
        ids = [native_message_id] if native_message_id else []
        if partial:
            native_thinking = "".join(
                block.thinking for block in message.content if isinstance(block, sdk.ThinkingBlock)
            )
            for row in partial.thinking.values():
                if row.status != "running" or not row.content:
                    continue
                correlated = bool(native_thinking) and (
                    native_thinking.startswith(row.content)
                    or row.content.startswith(native_thinking)
                )
                if correlated and not row.full:
                    ids.append(row.identity)
                    row.status = "failed"
                else:
                    await self._thinking_message(partial, row, "partial")
            for delta_kind, kind, identity in (("text_delta", "text", message_id),):
                completed = partial.completed.get(delta_kind, {})
                pending = "".join(value for delta, value in partial.deltas if delta == delta_kind)
                native_body = (
                    "".join(
                        block.thinking
                        for block in message.content
                        if isinstance(block, sdk.ThinkingBlock)
                    )
                    if kind == "thinking"
                    else text
                )
                explicit_match = bool(getattr(message, "message_id", None) == partial.api_id)
                correlated = bool(
                    pending
                    and native_body
                    and (native_body.startswith(pending) or pending.startswith(native_body))
                ) or (explicit_match and kind == "text")
                preserved = "".join(completed.values()) + ("" if correlated else pending)
                if preserved:
                    await self._emit(
                        {
                            "type": "message",
                            "message": {
                                "id": identity,
                                "role": "assistant",
                                "kind": kind,
                                "content": preserved,
                                "status": "partial",
                                **_attribution(parent),
                            },
                        }
                    )
                elif correlated:
                    ids.append(identity)
            self._partials.pop(key, None)
            if self._active_partial.get(parent) == key:
                self._active_partial.pop(parent, None)
        else:
            ids.extend([message_id, f"{message_id}:thinking"])
            if getattr(message, "message_id", None):
                ids.append(message.message_id)
        ids = list(dict.fromkeys(ids))
        self._error_message_ids = list(dict.fromkeys([*self._error_message_ids, *ids]))
        await self._emit({"type": "sdk_error", "message_ids": ids})
        detail = self._failure_detail(text, sdk_error=message.error, source="provider")
        if parent:
            if not self._interrupted:
                await self._emit(
                    {
                        "type": "message",
                        "message": {
                            "id": f"{native_message_id or message_id}:error",
                            "role": "assistant",
                            "kind": "error",
                            "parent_tool_use_id": parent,
                            "content": detail["technical_detail"],
                            "error_detail": detail,
                            **(
                                {"native_message_id": native_message_id}
                                if native_message_id
                                else {}
                            ),
                        },
                    }
                )
            return
        if self._pending_failure:
            previous = self._pending_failure["technical_detail"]
            if previous != detail["technical_detail"]:
                detail["technical_detail"] = f"{previous}\n{detail['technical_detail']}"
        self._pending_failure = detail

    async def _emit(self, event: dict) -> None:
        try:
            await self._emit_callback(event)
        except Exception as exc:
            self._callback_error = exc
            raise

    def _skill_names(self) -> list[str]:
        names = [
            *(self.profile.get("skills") or []),
            *(self.profile.get("mainSkills") or []),
        ]
        for agent in self.agents.values():
            names.extend(agent.get("skills") or [])
        if any(not isinstance(name, str) or not _SKILL_NAME.fullmatch(name) for name in names):
            raise ValueError("Invalid configured Skill name")
        return list(dict.fromkeys(names))

    def _install_skills(self) -> None:
        names = self._skill_names()
        if not names:
            return
        source_root = Path(
            self.env.get("LLM4AD_SKILLS_ROOT")
            or os.environ.get("LLM4AD_SKILLS_ROOT")
            or "/app/skills"
        )
        canonical_root = _canonical(source_root)
        if canonical_root is None or canonical_root != source_root or not source_root.is_dir():
            raise ValueError("Skill source must be a canonical directory")
        for name in names:
            source = source_root / name
            if _canonical(source) != source or not (source / "SKILL.md").is_file():
                raise ValueError(f"Configured Skill is unavailable: {name}")
        destination = self.config_dir / "skills"
        if _canonical(destination) != destination:
            raise ValueError("Skill configuration directory must not be redirected")
        destination.mkdir(parents=True, exist_ok=True)
        for name in names:
            target = destination / name
            source = source_root / name
            self._installed_skills[target] = source
            if target.is_symlink() and target.resolve() == source:
                continue
            legacy_home = self.root.parent / ".cloudcli"
            legacy_database = legacy_home / "auth.db"
            if (
                self.config_dir == legacy_home / ".claude"
                and legacy_database.is_file()
                and _canonical(legacy_database) == legacy_database
                and target.is_dir()
                and not target.is_symlink()
                and (target / "SKILL.md").is_file()
            ):
                # Earlier platform runtimes installed copies. Preserve those
                # exact files privately before switching to the single source.
                archive = self.config_dir / ".skill-migration-backup"
                if _canonical(archive) != archive:
                    raise ValueError("Skill migration archive must not be redirected")
                archive.mkdir(parents=True, exist_ok=True)
                target.rename(archive / f"{name}-{uuid4().hex}")
            if target.exists() or target.is_symlink():
                raise ValueError(
                    f"Skill installation conflicts with existing configuration: {name}"
                )
            target.symlink_to(source, target_is_directory=True)

    def _read_allowed(self, raw: str) -> bool:
        """Allow an owned read root while checking symlinks before normalizing paths."""
        lexical = Path(os.path.abspath(raw))
        canonical = _canonical(raw)
        if canonical is None:
            return False
        roots = [self.root, *map(Path, self.profile.get("readableRoots") or [])]
        scratch = self.profile.get("scratchRoot")
        if isinstance(scratch, str) and Path(scratch).is_absolute():
            roots.append(Path(scratch))
        return any(_inside(root, lexical) and _inside(root, canonical) for root in roots) or any(
            _inside(link, lexical) and _inside(target, canonical)
            for link, target in self._installed_skills.items()
        )

    def _file_allowed(self, tool: str, value: dict) -> bool:
        if tool not in _READ_TOOLS | _WRITE_TOOLS:
            return True
        key = (
            "path"
            if tool in {"Glob", "Grep"}
            else "notebook_path" if tool == "NotebookEdit" else "file_path"
        )
        supplied = value.get(key, str(self.root) if tool in {"Glob", "Grep"} else None)
        if not isinstance(supplied, str) or not supplied or "\x00" in supplied:
            return False
        raw = supplied if os.path.isabs(supplied) else f"{self.root}/{supplied}"
        lexical = Path(os.path.abspath(raw))
        canonical = _canonical(raw)
        if canonical is None:
            return False
        scratch = self.profile.get("scratchRoot")
        if tool in _READ_TOOLS:
            if not self._read_allowed(raw):
                return False
            if tool == "Glob":
                pattern = value.get("pattern", "")
                if not isinstance(pattern, str) or "\x00" in pattern:
                    return False
                parts = Path(pattern).parts
                wildcard = next(
                    (
                        index
                        for index, part in enumerate(parts)
                        if any(char in part for char in "*?[{")
                    ),
                    len(parts),
                )
                if ".." in parts[wildcard:]:
                    return False
                prefix = Path(*parts[:wildcard]) if wildcard < len(parts) else Path(pattern).parent
                search_root = str(prefix) if prefix.is_absolute() else f"{raw}/{prefix}"
                return self._read_allowed(search_root)
            return True
        if self._layout_adapter is not None:
            if tool not in {"Write", "Edit"} or canonical != self._layout_adapter:
                return False
            if supplied not in (str(canonical), os.path.relpath(canonical, self.root)):
                return False
            # Canonical paths do not expose hard links to the manuscript. Both
            # new and existing adapters still require the normal scratch grant.
            try:
                metadata = canonical.lstat()
            except FileNotFoundError:
                pass
            except OSError:
                return False
            else:
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
                    return False
        if (
            scratch
            and Path(scratch).is_absolute()
            and _inside(Path(scratch), lexical)
            and _inside(Path(scratch), canonical)
        ):
            return True
        if not _inside(self.root, lexical) or not _inside(self.root, canonical):
            return False
        for allowed in self.profile.get("writablePaths") or []:
            if not isinstance(allowed, str) or not allowed:
                continue
            boundary = Path(os.path.abspath(self.root / allowed))
            if not _inside(self.root, boundary):
                continue
            if (
                allowed.endswith("/")
                and _inside(boundary, lexical)
                and _inside(boundary, canonical)
            ):
                return True
            if lexical == canonical == boundary:
                return True
        return False

    def _policy_error(self, tool: str, value: dict, context: dict) -> str | None:
        if any(_matches(rule, tool, value) for rule in self.disallowed):
            return "Tool disallowed by the active research profile"
        if self._layout_adapter is not None:
            if tool not in self.allowed or tool not in _LAYOUT_TOOLS:
                return "Only document layout tools are available for this turn"
            helper = (
                context.get("agent_id") is not None or context.get("parent_tool_use_id") is not None
            )
            if helper and tool not in _LAYOUT_READS:
                return "Helpers may only read during document layout"
            if tool in {_RENDER_DOCUMENT, _CONFIRM_DOCUMENT}:
                if value.get("source_version_id") != self._layout_adapter.parent.name:
                    return "Use the saved source version selected for this layout turn"
                path = value.get("adapter_path")
                if path is not None and path != str(self._layout_adapter):
                    return "Use the adapter path selected for this layout turn"
        if not self._file_allowed(tool, value):
            return "Tool path is outside the active research stage boundary"
        if tool.startswith("mcp__"):
            servers = self.profile.get("mcpServers") or {}
            if tool not in self.allowed or not any(
                tool.startswith(f"mcp__{name}__") for name in servers
            ):
                return "MCP tool is not approved by the active research profile"
        agent_id = context.get("agent_id")
        agent_type = context.get("agent_type") or self._agent_types.get(agent_id)
        definition = self.agents.get(agent_type)
        if agent_id and definition is not None:
            rules = definition.get("tools")
            if (
                rules is not None
                and tool != "Skill"
                and not any(_matches(rule, tool, value) for rule in rules)
            ):
                return "Tool is not approved for this helper agent"
            if any(_matches(rule, tool, value) for rule in definition.get("disallowedTools") or []):
                return "Tool disallowed for this helper agent"
        if tool == "Skill":
            names = (
                definition.get(
                    "skills", self.profile.get("mainSkills", self.profile.get("skills", []))
                )
                if agent_id and definition is not None
                else self.profile.get("mainSkills", self.profile.get("skills", []))
            )
            if value.get("skill") not in (names or []):
                return "Skill is not approved for this agent"
        return None

    async def _interact(
        self, tool: str, value: dict, tool_id: str | None, *, agent_id: str | None = None
    ) -> Any:
        """Publish the tool's raw hook provenance before awaiting its native decision."""
        if self._stop.is_set():
            return sdk.PermissionResultDeny(message="Request cancelled")
        if tool_id and tool_id in self._decisions:
            return self._decisions[tool_id]
        await self._tool_start(tool_id, tool, value, agent_id=agent_id)
        if not agent_id:
            await self._runtime_status("waiting_user", source="runtime", tool_name=tool)
        question = asyncio.ensure_future(self.interaction(tool, copy.deepcopy(value), tool_id))
        stopped = asyncio.create_task(self._stop.wait())
        try:
            done, _ = await asyncio.wait({question, stopped}, return_when=asyncio.FIRST_COMPLETED)
            decision = question.result() if question in done and not self._stop.is_set() else None
        finally:
            for task in (question, stopped):
                if not task.done():
                    task.cancel()
            await asyncio.gather(question, stopped, return_exceptions=True)
        approval = (
            decision.get("approved", decision.get("allow")) if isinstance(decision, dict) else None
        )
        approved = approval is True
        if (
            tool == "AskUserQuestion"
            and isinstance(decision, dict)
            and isinstance(decision.get("answers"), dict)
        ):
            approved = approval is not False
        if approved:
            updated = decision.get("updatedInput", decision.get("updated_input", value))
            if tool == "AskUserQuestion" and "answers" in decision:
                updated = {**value, "answers": decision["answers"]}
            result = (
                sdk.PermissionResultAllow(updated_input=updated)
                if isinstance(updated, dict)
                else sdk.PermissionResultDeny(message="Invalid permission response")
            )
        else:
            result = sdk.PermissionResultDeny(message="Tool interaction was denied or cancelled")
        if tool_id:
            self._decisions[tool_id] = result
        if not agent_id:
            await self._runtime_status(
                "tool_running" if approved else "waiting_model",
                tool_name=tool if approved else None,
            )
        return result

    async def _permission(self, tool: str, value: dict, context: Any) -> Any:
        try:
            metadata = {
                key: getattr(context, key, None)
                for key in ("agent_id", "tool_use_id", "parent_tool_use_id")
            }
            reason = self._policy_error(tool, value, metadata)
            if reason or self._stop.is_set():
                return sdk.PermissionResultDeny(message=reason or "Request cancelled")
            if tool not in _INTERACTIVE and any(
                _matches(rule, tool, value) for rule in self.allowed
            ):
                return sdk.PermissionResultAllow(updated_input=value)
            result = await self._interact(
                tool, value, metadata["tool_use_id"], agent_id=metadata["agent_id"]
            )
            if isinstance(result, sdk.PermissionResultAllow):
                reason = self._policy_error(tool, result.updated_input or value, metadata)
                if reason:
                    return sdk.PermissionResultDeny(message=reason)
            return result
        except Exception as exc:
            self._callback_error = exc
            return sdk.PermissionResultDeny(message="Tool interaction failed", interrupt=True)

    async def _pre_tool(self, data: dict, tool_use_id: str | None, context: dict) -> dict:
        try:
            tool, value = data["tool_name"], data["tool_input"]
            tool_id = data.get("tool_use_id") or tool_use_id
            reason = self._policy_error(tool, value, data)
            if self._stop.is_set():
                reason = "Request cancelled"
            result = None
            if not reason:
                await self._tool_start(
                    tool_id,
                    tool,
                    value,
                    data.get("parent_tool_use_id", _UNKNOWN_PARENT),
                    agent_id=data.get("agent_id"),
                )
            if not reason and tool in _INTERACTIVE:
                result = await self._interact(tool, value, tool_id, agent_id=data.get("agent_id"))
                if isinstance(result, sdk.PermissionResultDeny):
                    reason = result.message
                elif self._layout_adapter is not None:
                    reason = self._policy_error(tool, result.updated_input or value, data)
            if reason:
                return {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": reason,
                    }
                }
            if result is not None:
                return {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "allow",
                        "updatedInput": result.updated_input,
                    }
                }
            return {}
        except Exception as exc:
            self._callback_error = exc
            return {"continue_": False, "stopReason": "Runtime tool callback failed"}

    async def _post_tool(self, data: dict, tool_use_id: str | None, context: dict) -> dict:
        try:
            tool_id = data.get("tool_use_id") or tool_use_id
            failed = data.get("hook_event_name") == "PostToolUseFailure"
            await self._tool_end(tool_id, data.get("tool_response", data.get("error", "")), failed)
            if not failed and data.get("tool_name") in _WRITE_TOOLS:
                value = data.get("tool_input") or {}
                if self._file_allowed(data["tool_name"], value):
                    path = value.get("file_path") or value.get("notebook_path")
                    await self._emit(
                        {
                            "type": "artifact_changed",
                            "path": str(_canonical(self.root / path)),
                            "tool_use_id": tool_id,
                        }
                    )
            if failed and data.get("tool_name") in _WRITE_TOOLS:
                error = str(data.get("error", "")).lower()
                if any(
                    text in error
                    for text in (
                        "not been read",
                        "read the file",
                        "modified since",
                        "file has changed",
                    )
                ):
                    return {
                        "hookSpecificOutput": {
                            "hookEventName": "PostToolUseFailure",
                            "additionalContext": _READ_AGAIN,
                        }
                    }
            return {}
        except Exception as exc:
            self._callback_error = exc
            return {"continue_": False, "stopReason": "Runtime tool callback failed"}

    async def _subagent(self, data: dict, tool_use_id: str | None, context: dict) -> dict:
        agent_id = data.get("agent_id")
        if agent_id:
            self._agent_types[agent_id] = data.get("agent_type", "")
        return {}

    def _presentation_context(self) -> str:
        """Read presentation instructions from this executor's accepted profile copy."""
        context = self.profile.get("presentationContext")
        return context if isinstance(context, str) and context.strip() else ""

    async def _user_prompt_submit(self, data: dict, tool_use_id: str | None, context: dict) -> dict:
        """Reassert presentation as native context without modifying the author's prompt."""
        presentation = self._presentation_context()
        if not presentation:
            return {}
        return {
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": presentation,
            }
        }

    async def _session_start(self, data: dict, tool_use_id: str | None, context: dict) -> dict:
        presentation = self._presentation_context()
        return {
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": _READ_AGAIN + ("\n\n" + presentation if presentation else ""),
            }
        }

    def _options(self, native_session_id: str | None) -> Any:
        layout = self._layout_adapter is not None
        servers = self.profile.get("mcpServers") or {}
        prompt = self.profile.get("systemPromptAppend", "")
        if layout:
            # Conditional writes and rendering must pass can_use_tool even if
            # the shared session normally pre-approves them.
            auto_allowed = [tool for tool in self.allowed if tool in _LAYOUT_READS]
            servers = {name: server for name, server in servers.items() if name == "llm4ad_stage"}
            prompt += (
                "\nThis turn is limited to final document layout. Read get_proposal_finalization. "
                f"The only writable file is {self._layout_adapter}. "
                "Skip ordinary publication, workflow reporting and delegation. "
                "Use render_final_document for previews and request author approval through "
                "confirm_final_document for confirmation."
            )
        else:
            self._install_skills()
            auto_allowed = [tool for tool in self.allowed if tool not in _INTERACTIVE]
        resume_at = self.profile.get("resumeAt")
        if resume_at and not native_session_id:
            raise ValueError("resumeAt requires a native session ID")
        settings = {"autoMemoryEnabled": False, "autoCompactEnabled": True}
        if self.profile.get("contextWindowTokens"):
            settings.update(
                autoCompactEnabled=True,
                autoCompactWindow=self.profile["contextWindowTokens"],
            )
        return sdk.ClaudeAgentOptions(
            cwd=str(self.root),
            env=self.env,
            model=self.profile.get("model"),
            # Let translated providers use their own reasoning behavior instead
            # of requesting the Claude-only adaptive thinking wire extension.
            thinking=(
                {"type": "disabled"}
                if self.profile.get("upstreamApiFormat") == "openai_chat"
                else None
            ),
            system_prompt={
                "type": "preset",
                "preset": "claude_code",
                "append": prompt,
            },
            tools=(
                sorted(_LAYOUT_BUILTINS.intersection(self.allowed))
                if layout
                else {"type": "preset", "preset": "claude_code"}
            ),
            allowed_tools=auto_allowed,
            disallowed_tools=self.disallowed,
            permission_mode="default",
            can_use_tool=self._permission,
            mcp_servers=servers,
            strict_mcp_config=True,
            setting_sources=[] if layout else ["user"],
            skills=[] if layout else self.profile.get("mainSkills", self.profile.get("skills", [])),
            agents=(
                {}
                if layout
                else {
                    name: sdk.AgentDefinition(**definition)
                    for name, definition in self.agents.items()
                }
            ),
            settings=json.dumps(settings),
            resume=native_session_id,
            fork_session=bool(resume_at),
            extra_args={
                "replay-user-messages": None,
                **({"resume-session-at": resume_at} if resume_at else {}),
            },
            include_partial_messages=True,
            hooks={
                "PreToolUse": [sdk.HookMatcher(hooks=[self._pre_tool])],
                "PostToolUse": [sdk.HookMatcher(hooks=[self._post_tool])],
                "PostToolUseFailure": [sdk.HookMatcher(hooks=[self._post_tool])],
                "SubagentStart": [sdk.HookMatcher(hooks=[self._subagent])],
                "SessionStart": [sdk.HookMatcher(hooks=[self._session_start])],
                "UserPromptSubmit": [sdk.HookMatcher(hooks=[self._user_prompt_submit])],
            },
        )

    async def _native_session(self, native_id: str | None) -> None:
        if native_id and native_id != self._native_id:
            self._native_id = native_id
            await self._emit({"type": "native_session", "session_id": native_id})

    async def _tool_start(
        self,
        tool_id: str | None,
        name: str,
        value: dict,
        parent: Any = _UNKNOWN_PARENT,
        *,
        agent_id: str | None = None,
    ) -> None:
        """Announce a call once, enriching only verified metadata on later observations."""
        if not tool_id:
            return
        attribution = _attribution(parent, agent_id)
        previous = self._tools.get(tool_id)
        if previous is not None:
            enriched = {**previous, **attribution}
            if enriched != previous:
                self._tools[tool_id] = enriched
                await self._emit(enriched)
            return
        event = {
            "type": "tool_start",
            "tool_use_id": tool_id,
            "tool_name": name,
            "input": value,
            **attribution,
        }
        self._tools[tool_id] = event
        await self._emit(event)
        if not event.get("parent_tool_use_id") and not event.get("agent_id"):
            await self._runtime_status("tool_running", tool_name=name)
        if name in {"Agent", "Task", "Bash"} and value.get("run_in_background") is True:
            self._background_launches.add(tool_id)

    async def _tool_end(
        self,
        tool_id: str | None,
        content: Any,
        failed: bool = False,
        *,
        native_message_id: str | None = None,
        native_result: Any = _UNKNOWN_PARENT,
    ) -> None:
        """Settle once, then enrich the same row with lossless hook/native observations."""
        if not tool_id:
            return
        previous = self._tool_results.get(tool_id, {})
        raw = copy.deepcopy(previous.get("raw_content", {}))
        native = native_result is not _UNKNOWN_PARENT
        raw["native" if native else "hook"] = copy.deepcopy(content)
        if native:
            raw["tool_use_result"] = copy.deepcopy(native_result)
        rendered = _content(content) or previous.get("content", "")
        if not rendered and native:
            rendered = _content(native_result)
        update = {
            "status": previous.get("status", "failed" if failed else "completed"),
            "content": (previous["content"] if not native and "native" in raw else rendered),
            "raw_content": raw,
        }
        if previous.get("native_message_id") or native_message_id:
            update["native_message_id"] = native_message_id or previous["native_message_id"]
        if update == previous:
            return
        self._tool_results[tool_id] = update
        original = self._tools.get(tool_id, {})
        if not previous:
            self._ended_tools.add(tool_id)
            if original:
                self._tools[tool_id] = {**original, "status": update["status"]}
            await self._emit(
                {
                    **original,
                    "type": "tool_end",
                    "tool_use_id": tool_id,
                    "status": update["status"],
                    "content": update["content"],
                }
            )
        if self._tool_results[tool_id] is update:
            await self._emit(
                {
                    "type": "message",
                    "message": {
                        **{key: value for key, value in original.items() if key != "type"},
                        "id": tool_id,
                        "role": "assistant",
                        "kind": "tool",
                        "tool_use_id": tool_id,
                        **update,
                    },
                }
            )
        if previous:
            return
        if update["status"] == "failed":
            self._background_launches.discard(tool_id)
        if original and not original.get("parent_tool_use_id") and not original.get("agent_id"):
            pending = [
                body
                for identity, body in self._tools.items()
                if identity not in self._ended_tools
                and not body.get("parent_tool_use_id")
                and not body.get("agent_id")
            ]
            if pending:
                await self._runtime_status("tool_running", tool_name=pending[-1].get("tool_name"))
            else:
                await self._runtime_status("waiting_model")

    def _thinking_row(self, partial: _Partial, index: Any) -> _ThinkingRow:
        """Allocate extra rows only for distinct native content indices."""
        index = index if type(index) is int and index >= 0 else None
        if index in partial.thinking:
            return partial.thinking[index]
        if index is None and partial.thinking:
            return next(reversed(partial.thinking.values()))
        if index is not None and set(partial.thinking) == {None}:
            row = partial.thinking.pop(None)
            row.index = index
            partial.thinking[index] = row
            return row
        identity = f"{partial.api_id}:thinking"
        if partial.thinking:
            identity = f"{identity}:{index}"
        row = _ThinkingRow(identity, index)
        partial.thinking[index] = row
        return row

    async def _settle_root_thinking(self, partial: _Partial) -> None:
        """End only the current root thinking phase after its last known block completes."""
        if (
            partial.parent is not None
            or (self._last_runtime_status or {}).get("phase") != "thinking"
        ):
            return
        if any(
            row.status == "running"
            for current in self._partials.values()
            if current.parent is None
            for row in current.thinking.values()
        ):
            return
        await self._runtime_status("waiting_model")

    async def _thinking_message(
        self, partial: _Partial, row: _ThinkingRow, status: str, native_id: str | None = None
    ) -> None:
        """Publish a row lifecycle update using the existing message upsert contract."""
        row.status = status
        if not row.content:
            if status == "completed":
                await self._settle_root_thinking(partial)
            return
        body = {
            "id": row.identity,
            "role": "assistant",
            "kind": "thinking",
            "content": row.content,
            "status": status,
            **_attribution(partial.parent),
        }
        if native_id:
            body["native_message_id"] = native_id
        await self._emit({"type": "message", "message": body})
        if status == "completed":
            await self._settle_root_thinking(partial)

    async def _complete_thinking(
        self, message: Any, partial: _Partial | None, identity: str
    ) -> None:
        """Map complete native blocks back to their streamed rows without aggregating indices."""
        if partial is None:
            key = (message.parent_tool_use_id, getattr(message, "message_id", None) or identity)
            partial = self._partials.setdefault(key, _Partial(identity, message.parent_tool_use_id))
        blocks = [
            (index, block)
            for index, block in enumerate(message.content)
            if isinstance(block, sdk.ThinkingBlock)
        ]
        native_id = getattr(message, "uuid", None)
        used = set()
        for position, block in blocks:
            token = f"{native_id or identity}:{position}"
            row = partial.thinking_full.get(token)
            if row is None:
                candidates = [row for row in partial.thinking.values() if row.identity not in used]
                matching = [
                    row
                    for row in candidates
                    if row.content
                    and (row.content == block.thinking or block.thinking.startswith(row.content))
                ]
                if matching:
                    row = next((row for row in matching if not row.full), matching[0])
                else:
                    available = [row for row in candidates if not row.full]
                    if available:
                        row = available[0]
                    elif candidates:
                        row = candidates[0]
                    else:
                        row = self._thinking_row(partial, None)
                partial.thinking_full[token] = row
            if row.identity in used and token not in row.full:
                # Parsed lists omit unknown native blocks. Preserve an
                # unindexed remainder without inventing a stream index.
                row.index = None
            used.add(row.identity)
            row.full[token] = block.thinking
            row.content = "".join(row.full.values()) if row.index is None else block.thinking
            await self._thinking_message(partial, row, "completed", native_id)

    async def _flush_unfinished(self, *, failed: bool = False) -> None:
        for partial in list(self._partials.values()):
            for row in partial.thinking.values():
                if row.status == "running":
                    await self._thinking_message(
                        partial,
                        row,
                        "interrupted" if self._interrupted else "failed" if failed else "partial",
                    )
            for kind in ("text_delta",):
                text = "".join(text for delta_kind, text in partial.deltas if delta_kind == kind)
                if text:
                    text = "".join(partial.completed.get(kind, {}).values()) + text
                    body = {
                        "id": (
                            f"{partial.api_id}:thinking"
                            if kind == "thinking_delta"
                            else partial.api_id
                        ),
                        "role": "assistant",
                        "content": text,
                        "kind": "thinking" if kind == "thinking_delta" else "text",
                        "status": "interrupted" if self._interrupted else "partial",
                    }
                    body.update(_attribution(partial.parent))
                    await self._emit({"type": "message", "message": body})
        self._partials.clear()
        self._active_partial.clear()

    async def _translate(self, message: Any) -> bool:
        rate_limit_type = getattr(sdk, "RateLimitEvent", None)
        if rate_limit_type is not None and isinstance(message, rate_limit_type):
            if message.session_id == self._native_id:
                state = message.rate_limit_info.status
                if state == "rejected":
                    await self._runtime_status("rate_limited")
                elif (
                    state in {"allowed", "allowed_warning"}
                    and (self._last_runtime_status or {}).get("phase") == "rate_limited"
                ):
                    await self._runtime_status("waiting_model")
            return False
        if isinstance(message, sdk.StreamEvent):
            event, parent = message.event, message.parent_tool_use_id
            if not parent:
                await self._native_session(message.session_id)
            if event.get("type") == "message_start":
                if not parent:
                    await self._runtime_status("responding")
                api_id = event.get("message", {}).get("id") or str(uuid4())
                key = (parent, api_id)
                self._partials[key] = _Partial(api_id, parent)
                self._active_partial[parent] = key
            elif event.get("type") == "content_block_start":
                block = event.get("content_block") or {}
                if block.get("type") == "thinking":
                    key = self._active_partial.get(parent)
                    if key is not None:
                        self._thinking_row(self._partials[key], event.get("index"))
                if not parent and block.get("type") in {"thinking", "text"}:
                    await self._runtime_status(
                        "thinking" if block["type"] == "thinking" else "responding"
                    )
            elif event.get("type") == "content_block_delta":
                delta = event.get("delta") or {}
                kind = delta.get("type")
                if kind in {"text_delta", "thinking_delta"}:
                    key = self._active_partial.get(parent)
                    if key is None:
                        key = (parent, str(uuid4()))
                        self._partials[key] = _Partial(key[1], parent)
                        self._active_partial[parent] = key
                    text = delta.get("text", delta.get("thinking", ""))
                    if text and not parent:
                        await self._runtime_status(
                            "thinking" if kind == "thinking_delta" else "responding"
                        )
                    if kind == "thinking_delta":
                        row = self._thinking_row(self._partials[key], event.get("index"))
                        if row.status != "running":
                            if row.index is None:
                                row.status = "running"
                            else:
                                return False
                        row.content += text
                        identity = row.identity
                    else:
                        self._partials[key].deltas.append((kind, text))
                        identity = key[1]
                    await self._emit(
                        {
                            "type": kind,
                            "message_id": identity,
                            "text": text,
                            **({"status": "running"} if kind == "thinking_delta" else {}),
                            **_attribution(parent),
                        }
                    )
            elif event.get("type") == "content_block_stop":
                key = self._active_partial.get(parent)
                index = event.get("index")
                partial = self._partials.get(key)
                if partial is not None and type(index) is int and index >= 0:
                    row = partial.thinking.get(index)
                    if row is not None and row.status == "running":
                        await self._thinking_message(partial, row, "completed")
            return False
        if isinstance(message, sdk.AssistantMessage):
            parent = message.parent_tool_use_id
            if not parent:
                await self._native_session(getattr(message, "session_id", None))
            api_id = getattr(message, "message_id", None)
            key = (parent, api_id) if api_id else self._active_partial.get(parent)
            partial = self._partials.get(key)
            native_message_id = getattr(message, "uuid", None)
            message_id = partial.api_id if partial else native_message_id or api_id or str(uuid4())
            if getattr(message, "error", None):
                await self._assistant_failure(message, partial, key, message_id, native_message_id)
                return False
            text, thinking = [], []
            for block in message.content:
                if isinstance(block, sdk.TextBlock):
                    text.append(block.text)
                elif isinstance(block, sdk.ThinkingBlock):
                    thinking.append(block.thinking)
                elif isinstance(block, sdk.ToolUseBlock):
                    await self._tool_start(block.id, block.name, block.input, parent)
            for content, kind, identity in (
                ("".join(thinking), "thinking", f"{message_id}:thinking"),
                ("".join(text), "text", message_id),
            ):
                if content:
                    if kind == "thinking":
                        await self._complete_thinking(message, partial, message_id)
                        continue
                    root_tools = any(
                        identity not in self._ended_tools
                        and not body.get("parent_tool_use_id")
                        and not body.get("agent_id")
                        for identity, body in self._tools.items()
                    )
                    if not parent and not root_tools:
                        await self._runtime_status("responding")
                    if partial:
                        delta_kind = "thinking_delta" if kind == "thinking" else "text_delta"
                        pieces = partial.completed.setdefault(delta_kind, {})
                        pieces[native_message_id or identity] = content
                        content = "".join(pieces.values())
                        partial.deltas = [
                            (k, text) for k, text in partial.deltas if k != delta_kind
                        ]
                    body = {
                        "id": identity,
                        "role": "assistant",
                        "content": content,
                        "kind": kind,
                    }
                    if native_message_id:
                        body["native_message_id"] = native_message_id
                    body.update(_attribution(parent))
                    await self._emit({"type": "message", "message": body})
            return False
        if isinstance(message, sdk.UserMessage):
            if (
                message.content == self._prompt
                and not message.parent_tool_use_id
                and message.uuid
                and not self._user_anchored
            ):
                self._user_anchored = True
                await self._emit({"type": "user_anchor", "native_message_id": message.uuid})
            for block in message.content if isinstance(message.content, list) else []:
                if isinstance(block, sdk.ToolResultBlock):
                    await self._tool_end(
                        block.tool_use_id,
                        block.content,
                        bool(block.is_error),
                        native_message_id=message.uuid,
                        native_result=message.tool_use_result,
                    )
                    self._background_launches.discard(block.tool_use_id)
            result = message.tool_use_result if isinstance(message.tool_use_result, dict) else {}
            task_id = result.get("agentId") or result.get("task_id")
            if result.get("status") == "async_launched" and task_id:
                self._tasks.setdefault(task_id, {})
            return False
        if isinstance(message, sdk.SystemMessage):
            data = message.data
            if (
                message.subtype == "init"
                and not data.get("parent_tool_use_id")
                and not data.get("agent_id")
            ):
                await self._native_session(data.get("session_id"))
            await self._system_progress(message.subtype, data)
            task_id = data.get("task_id")
            if message.subtype in {
                "task_started",
                "task_progress",
                "task_notification",
            }:
                attribution = {}
                if isinstance(task_id, str) and task_id:
                    attribution = dict(self._task_attribution.get(task_id, {}))
                    for field_name in ("task_type", "tool_use_id"):
                        value = data.get(field_name)
                        if isinstance(value, str) and value:
                            attribution[field_name] = value
                    attribution.update(
                        _attribution(
                            data.get("parent_tool_use_id", _UNKNOWN_PARENT),
                            data.get("agent_id"),
                        )
                    )
                    self._task_attribution[task_id] = attribution
                status = (
                    data.get("status", "running")
                    if message.subtype == "task_notification"
                    else "running"
                )
                if task_id:
                    if status in {"completed", "failed", "stopped"}:
                        self._tasks.pop(task_id, None)
                    else:
                        self._tasks[task_id] = data
                tool_id = data.get("tool_use_id")
                if tool_id:
                    self._background_launches.discard(tool_id)
                await self._emit(
                    {
                        "type": "agent_status",
                        "task_id": task_id,
                        "status": status,
                        "description": data.get("description", data.get("summary", "")),
                        **attribution,
                    }
                )
            return False
        if isinstance(message, sdk.ResultMessage):
            await self._native_session(message.session_id)
            if message.usage is not None or message.total_cost_usd is not None:
                await self._emit(
                    {
                        "type": "usage",
                        "usage": message.usage or {},
                        "total_cost_usd": message.total_cost_usd,
                        "model_usage": getattr(message, "model_usage", None),
                    }
                )
            if message.is_error or message.subtype != "success":
                pieces = [
                    (self._pending_failure or {}).get("technical_detail"),
                    message.result,
                    *(getattr(message, "errors", None) or []),
                ]
                text = "\n".join(dict.fromkeys(piece for piece in pieces if piece))
                status = getattr(message, "api_error_status", None)
                api_status = (
                    isinstance(status, int)
                    and not isinstance(status, bool)
                    and 100 <= status <= 599
                )
                provider_failure = (
                    self._pending_failure is not None
                    or api_status
                    or (message.subtype == "success" and message.is_error)
                )
                self._terminal_failure = self._failure_detail(
                    text or f"Claude execution failed: {message.subtype}",
                    sdk_error=(self._pending_failure or {}).get("sdk_error"),
                    http_status=status,
                    source="provider" if provider_failure else "runtime",
                )
            else:
                self._terminal_failure = self._pending_failure = None
            return True
        return False

    async def run(self, prompt: str, native_session_id: str | None = None) -> str | None:
        """Run a prompt, drain foreground/background responses, and return the native ID.

        Args:
            prompt: Author's text, passed unchanged to the SDK.
            native_session_id: Native Claude session to resume, or ``None``.

        Returns:
            Captured native session ID, including a new ID after a fork.

        Raises:
            NativeCommandNotAllowedError: Author input would invoke a native command.
            RuntimeError: SDK execution or a callback fails, or this executor
                is closed/already running. Intentional interrupt returns normally.
        """
        if self._closed or self._owner is not None:
            raise RuntimeError("Executor is closed or already running")
        ensure_plain_chat_text(prompt)
        self._owner = asyncio.current_task()
        self._finished.clear()
        self._native_id = native_session_id
        self._prompt = prompt
        self._user_anchored = False
        try:
            if self._stop.is_set():
                return self._native_id
            await self._runtime_status("initializing", source="runtime")
            self._client = sdk.ClaudeSDKClient(options=self._options(native_session_id))
            async with asyncio.timeout(None) as deadline:
                self._timeout = deadline
                failed = False
                try:
                    await self._client.connect()
                    self._connected = True
                    if self._stop.is_set():
                        return self._native_id
                    await self._client.query(prompt)
                    await self._runtime_status("waiting_model", source="runtime")
                    while True:
                        result_seen = False
                        async for message in self._client.receive_response():
                            result_seen = await self._translate(message) or result_seen
                            if self._callback_error is not None:
                                raise self._callback_error
                        if self._terminal_failure is not None and not self._interrupted:
                            raise AgentExecutionError(
                                self._terminal_failure,
                                message_ids=self._error_message_ids,
                            )
                        if not result_seen and not self._interrupted:
                            raise RuntimeError("Claude SDK response ended without a result")
                        if not (self._tasks or self._background_launches):
                            break
                except BaseException:
                    failed = True
                    raise
                finally:
                    await self._flush_unfinished(failed=failed)
                    await self._client.disconnect()
                    self._connected = False
        except Exception as exc:
            if self._callback_error is not None:
                raise self._callback_error from None
            if not self._interrupted:
                if isinstance(exc, AgentExecutionError):
                    raise
                text = str(exc)
                stderr = getattr(exc, "stderr", None)
                if stderr and stderr not in text:
                    text = f"{text}\n{stderr}"
                if self._pending_failure:
                    detail = self._failure_detail(
                        (
                            f"{self._pending_failure['technical_detail']}\n{text}"
                            if text
                            else self._pending_failure["technical_detail"]
                        ),
                        sdk_error=self._pending_failure.get("sdk_error"),
                        source="provider",
                    )
                else:
                    source = (
                        "transport"
                        if isinstance(exc, sdk.CLIConnectionError)
                        and not isinstance(exc, sdk.CLINotFoundError)
                        else "runtime"
                    )
                    detail = self._failure_detail(text or type(exc).__name__, source=source)
                    if isinstance(exc, sdk.CLINotFoundError):
                        detail.update(code="runtime_unavailable", retryable=True)
                    elif isinstance(exc, TimeoutError):
                        detail.update(code="timeout", retryable=True)
                    elif type(exc).__name__ in {
                        "MessageParseError",
                        "CLIJSONDecodeError",
                    }:
                        detail.update(code="response_parse_failed", retryable=True)
                raise AgentExecutionError(detail, message_ids=self._error_message_ids) from exc
        finally:
            self._timeout = None
            self._client = None
            self._owner = None
            self._finished.set()
        return self._native_id

    async def interrupt(self) -> None:
        """Intentionally stop work and allow a bounded official response drain."""
        self._interrupted = True
        self._stop.set()
        if self._timeout is not None and not self._timeout.expired():
            self._timeout.reschedule(asyncio.get_running_loop().time() + _DRAIN_SECONDS)
        if self._client is None or not self._connected or self._interrupt_sent:
            return
        self._interrupt_sent = True
        try:
            async with asyncio.timeout(_DRAIN_SECONDS):
                for task_id in list(self._tasks):
                    await self._client.stop_task(task_id)
                await self._client.interrupt()
        except Exception:
            # The bridge has already accepted cancellation. A closing SDK
            # transport or its API499 must not turn that into a provider error.
            pass

    async def close(self) -> None:
        """Release an active run through its owning task; repeated calls are safe."""
        self._closed = True
        if self._owner is not None and self._owner is not asyncio.current_task():
            await self.interrupt()
            await self._finished.wait()
