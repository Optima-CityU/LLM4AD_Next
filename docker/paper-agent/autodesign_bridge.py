"""Expose workspace-scoped AutoDesign operations over the official MCP server."""

from __future__ import annotations

import math
import os
from collections import deque
from pathlib import Path
from typing import Any, Literal

import httpx
from mcp.server.fastmcp import FastMCP

mcp = FastMCP("llm4ad-autodesign")
_recent_reads: deque[tuple[str | None, str, str]] = deque(maxlen=12)


def _required_environment(name: str) -> str:
    """Read a required runtime setting without printing its value.

    Args:
        name: Environment variable supplied by the workspace runtime.

    Returns:
        Nonempty runtime setting.
    """
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required runtime configuration: {name}")
    return value


def _positive_timeout(value: str | int | float) -> float:
    """Parse a finite, positive timeout in seconds.

    Args:
        value: Transport or validation timeout.

    Returns:
        Valid timeout in seconds.
    """
    try:
        timeout = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Timeout must be a finite positive number of seconds") from exc
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Timeout must be a finite positive number of seconds")
    return timeout


def _safe_detail(value: Any, token: str) -> Any:
    """Remove credentials from backend error details.

    Args:
        value: Structured error detail returned by the backend.
        token: Workspace runtime token that must never enter tool output.

    Returns:
        Error detail with credential fields and reflected tokens redacted.
    """
    if isinstance(value, dict):
        secret_fields = {"api_key", "authorization", "password", "secret", "token", "x-llm4ad-runtime-token"}
        return {key: "[redacted]" if key.lower() in secret_fields else _safe_detail(item, token) for key, item in value.items()}
    if isinstance(value, list):
        return [_safe_detail(item, token) for item in value]
    if isinstance(value, str):
        return value.replace(token, "[redacted]")
    return value


async def _runtime_call(
    operation: str,
    task_id: str | None = None,
    arguments: dict[str, Any] | None = None,
    *,
    validation_timeout: float | None = None,
) -> dict[str, Any]:
    """Forward one operation without local filesystem access or mutation retries.

    Args:
        operation: Runtime operation name.
        task_id: Optional task in the workspace's authorized family.
        arguments: Operation-specific JSON arguments.
        validation_timeout: Worker timeout, allowing transport time for its result.

    Returns:
        Backend response object, including its authoritative paths and state.
    """
    url = _required_environment("LLM4AD_AUTODESIGN_URL")
    workspace_id = _required_environment("LLM4AD_AUTODESIGN_WORKSPACE_ID")
    token = _required_environment("LLM4AD_AUTODESIGN_TOKEN")
    timeout = _positive_timeout(os.environ.get("LLM4AD_AUTODESIGN_TIMEOUT_SECONDS", "120"))
    if operation == "run_analysis_script":
        timeout = max(timeout, _positive_timeout((arguments or {}).get("timeout_seconds", 60)) + 45)
    if validation_timeout is not None:
        dependency_timeout = _positive_timeout(os.environ.get("TASK_DEP_INSTALL_TIMEOUT", "600"))
        timeout = max(timeout, validation_timeout + dependency_timeout + 30)
    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
            response = await client.post(
                url,
                headers={"x-llm4ad-runtime-token": token},
                json={
                    "workspace_id": workspace_id,
                    "operation": operation,
                    "task_id": task_id,
                    "arguments": arguments if arguments is not None else {},
                },
            )
    except httpx.TimeoutException:
        raise RuntimeError(
            f"AutoDesign {operation} timed out after {timeout:g}s; inspect task context before retrying. "
            "For validation, adjust timeout_seconds or LLM4AD_AUTODESIGN_TIMEOUT_SECONDS as needed."
        ) from None
    except httpx.RequestError:
        raise RuntimeError(f"AutoDesign {operation} could not reach the runtime service") from None
    try:
        payload = response.json()
    except ValueError:
        raise RuntimeError(f"AutoDesign {operation} returned a non-JSON response (HTTP {response.status_code})") from None
    if not response.is_success:
        detail = payload.get("detail") if isinstance(payload, dict) else None
        safe_detail = _safe_detail(detail, token) if detail else "Runtime operation rejected"
        raise RuntimeError(f"AutoDesign {operation} failed (HTTP {response.status_code}): {safe_detail}")
    if not isinstance(payload, dict):
        raise RuntimeError(f"AutoDesign {operation} returned an invalid response object")
    return payload


@mcp.tool()
async def get_task_context(task_id: str | None = None) -> dict[str, Any]:
    """Read live task configuration, status, family, and project verification state.

    Args:
        task_id: Task UUID, or the task associated with this workspace.

    Returns:
        Sanitized context; an independent session can have no task yet.
    """
    context = await _runtime_call("context", task_id)
    if isinstance(context.get("task"), dict):
        # The effective config is returned once. Query another version for its settings.
        context["task"].pop("input_args", None)
        for member in context.get("family", []):
            member.pop("input_args", None)
        for project in context.get("projects", []):
            project.pop("config", None)
    return context


@mcp.tool()
async def get_experiment_summary(task_id: str | None = None) -> dict[str, Any]:
    """Start measured analysis here. Return bounded trends, best result, failures and evidence."""
    return await _runtime_call("get_experiment_summary", task_id)


@mcp.tool()
async def query_experiment(
    section: Literal["candidates", "history", "islands", "failures", "logs", "checkpoints"],
    task_id: str | None = None,
    offset: int = 0,
    limit: int = 20,
    generation: int | None = None,
    candidate_id: str | None = None,
    metric: str | None = None,
) -> dict[str, Any]:
    """Filter a bounded data page. Use run_analysis_script for calculations across rows.

    Args:
        section: Measured data section.
        task_id: Task version in this conversation's family.
        offset: Zero-based offset from the previous next_offset.
        limit: One to 100 rows, subject to a response size budget.
        generation: Recorded generation for candidates, history, islands or checkpoints.
        candidate_id: Candidate section only.
        metric: Exact raw metric name in the candidates section.
    """
    args = {"section": section, "offset": offset, "limit": limit}
    for key, value in (("generation", generation), ("candidate_id", candidate_id), ("metric", metric)):
        if value is not None:
            args[key] = value
    return await _runtime_call("query_experiment", task_id, args)


@mcp.tool()
async def compare_experiments(comparison_task_id: str, task_id: str | None = None) -> dict[str, Any]:
    """Compare a related task against the selected task only for verified equivalent evaluation bases."""
    return await _runtime_call("compare_experiments", task_id, {"comparison_task_id": comparison_task_id})


def _population_figure(metric: str | None) -> str:
    """Prepare the installed scientific figure script for the isolated analysis runner.

    Args:
        metric: Exact raw metric key, or None for internal fitness.

    Returns:
        Standalone, inspectable Python source with the metric encoded as data.
    """
    if metric is not None and (
        not 0 < len(metric) <= 128 or not metric.isprintable() or metric.strip() != metric
    ):
        raise ValueError("Use the exact recorded metric name or omit metric for fitness")
    # Locate the trusted recipe in either the source checkout or the native image.
    root = Path(__file__).resolve().parents[1]
    skill = root / "skills/llm4ad-scientific-visualization"
    if root.name == "docker":
        skill = root.parent / "skills/autodesign/scientific-visualization"
    recipe = (skill / "scripts/population_distribution.py").read_text(encoding="utf-8")
    return recipe + f'\nif __name__ == "__main__":\n    plot(metric={ascii(metric)})\n'


@mcp.tool()
async def run_analysis_script(
    script: str | None = None,
    task_id: str | None = None,
    script_id: str | None = None,
    label: str | None = None,
    files: list[dict[str, str]] | None = None,
    comparison_task_id: str | None = None,
    comparison_files: list[dict[str, str]] | None = None,
    timeout_seconds: int = 60,
    refresh: bool = False,
    figure: Literal["population_distribution"] | None = None,
    metric: str | None = None,
) -> dict[str, Any]:
    """Run offline Python with read-only measurements. Import Experiment from llm4ad_analysis.

    Args:
        script: Inline Python. Use Experiment.current(), print small summaries, save files under /analysis/output.
        task_id: Version to analyze. Defaults to the selected task.
        script_id: Previous run id to reuse instead of inline code.
        label: Short descriptive script name.
        files: Additional UTF-8 files with area (run or input), path and optional revision. Latest indexed checkpoint is included.
        comparison_task_id: Related version to load as Experiment.comparison().
        comparison_files: Additional text files in the comparison version.
        timeout_seconds: Execution limit from 1 to 300 seconds.
        refresh: Skip reuse of a successful calculation on identical inputs.
        figure: Use population_distribution instead of script or script_id for a scientific PNG and CSVs.
        metric: For figure only. Exact raw metric key. Omit for internal fitness.

    Returns:
        Status, run id, bounded stdout and stderr, files and original evidence references.
    """
    if figure is not None:
        if script is not None or script_id is not None or comparison_task_id or comparison_files or files:
            raise ValueError("Use figure alone for the selected version, without scripts, extra files or comparisons")
        script = _population_figure(metric)
        label = label or "population_distribution.py"
    elif metric is not None:
        raise ValueError("Use metric with figure='population_distribution'")
    args = {
        "script": script, "script_id": script_id, "label": label, "files": files,
        "comparison_task_id": comparison_task_id, "comparison_files": comparison_files,
        "timeout_seconds": timeout_seconds, "refresh": refresh,
    }
    return await _runtime_call("run_analysis_script", task_id, {k: v for k, v in args.items() if v is not None})


@mcp.tool()
async def get_analysis_output(
    script_id: str | None = None, task_id: str | None = None, name: str | None = None,
    offset: int = 0, include_script: bool = False,
) -> dict[str, Any]:
    """List prior analyses or inspect a run by id. Request name for text, include_script for code."""
    args = {"script_id": script_id, "name": name, "offset": offset, "include_script": include_script}
    return await _runtime_call("get_analysis_output", task_id, {k: v for k, v in args.items() if v is not None})


@mcp.tool()
async def publish_design_artifact(
    kind: Literal["design_brief", "design_graph", "analysis_finding", "optimization_plan"],
    content: dict[str, Any] | list[dict[str, Any]],
    base_revision: str,
    task_id: str | None = None,
) -> dict[str, Any]:
    """Publish the brief, dependency graph, one evidence-backed finding or selected-version optimization options.

    Args:
        kind: AutoDesign studio artifact type.
        content: A brief or finding object, or the complete module or suggestion list. See the AutoDesign skill.
        base_revision: Latest studio_revision from get_task_context or the preceding publication.
        task_id: Exact bound task UUID, omitted only for independent drafts.

    Returns:
        Saved kind and next studio_revision. Refresh context on conflict.
    """
    return await _runtime_call(
        "record_artifact", task_id, {"kind": kind, "content": content, "base_revision": base_revision}
    )


@mcp.tool()
async def get_memory_context(task_id: str | None = None) -> dict[str, Any]:
    """Inspect memory availability, configured scopes and evolution settings.

    Args:
        task_id: Selected family member, or this conversation's associated task.

    Returns:
        Redacted memory configuration and the scopes available to this design.
    """
    return await _runtime_call("memory_context", task_id)


@mcp.tool()
async def list_memory_cards(
    scope: Literal["user", "project", "task"] = "user",
    task_id: str | None = None,
    page: int = 1,
    page_size: int = 20,
) -> dict[str, Any]:
    """Read existing cards from the same memory store used by the platform UI.

    Args:
        scope: User memory, this design's project, or selected task-family memory.
        task_id: Selected family member, or this conversation's associated task.
        page: One-based result page.
        page_size: Number of cards requested from the existing memory service.

    Returns:
        Full card contents, identities, status and pagination metadata.
    """
    return await _runtime_call("memory_list", task_id, {"scope": scope, "page": page, "page_size": page_size})


@mcp.tool()
async def save_memory_card(
    content: str,
    title: str = "",
    memory_type: Literal["good_algorithm", "error_reflection", "domain_knowledge", "general_insight"] = "general_insight",
    scope: Literal["user", "project", "task"] = "user",
    task_id: str | None = None,
    memory_id: str | None = None,
    tags: list[str] | None = None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Save a user-requested experience card through the platform memory service.

    Args:
        content: Verified experience or knowledge, with its supporting evidence.
        title: Short descriptive title.
        memory_type: Existing platform category for the card.
        scope: User, associated project or selected task-family memory.
        task_id: Selected family member, or this conversation's associated task.
        memory_id: Existing card ID to update; omit to create a card.
        tags: Optional labels for the experience.
        metadata: Evidence such as source task ID, file paths and metric fields.

    Returns:
        The saved card and its actual persistent identity.
    """
    return await _runtime_call("memory_save", task_id, {"scope": scope, "card": {
        "id": memory_id, "type": memory_type, "title": title, "content": content,
        "tags": tags or [], "metadata": {"llm4ad_evidence": metadata} if metadata else {},
    }})


@mcp.tool()
async def update_project_name(name: str) -> dict[str, Any]:
    """Name the current design from the goal established in the conversation.

    Args:
        name: Concise project name in the user's preferred language.

    Returns:
        Saved design title, also used when preparing its task.
    """
    return await _runtime_call("rename", arguments={"name": name})


@mcp.tool()
async def list_task_files(
    area: Literal["input", "run", "draft", "references", "analysis"] = "run",
    task_id: str | None = None,
    directory: str = "",
    offset: int = 0,
    limit: int = 100,
) -> dict[str, Any]:
    """List scoped task files, references, or read-only design records.

    Args:
        area: File area interpreted by the backend, never a host directory.
        task_id: Task UUID, or the task associated with this workspace.
        directory: Relative directory within the selected area.
        offset: Start of the requested page.
        limit: Maximum entries to return, between one and 100.

    Returns:
        Scoped paths and file metadata supplied by the backend.
    """
    if offset < 0 or not 1 <= limit <= 100:
        raise ValueError("Use a non-negative offset and a limit from 1 to 100")
    result = await _runtime_call("list_files", task_id, {"area": area, "directory": directory})
    rows = result.get("files", [])
    if offset or len(rows) > limit:
        end = offset + limit
        result.update(files=rows[offset:end], total=len(rows), next_offset=end if end < len(rows) else None)
    return result


@mcp.tool()
async def read_task_file(
    path: str,
    area: Literal["input", "run", "draft", "references", "analysis"] = "run",
    task_id: str | None = None,
    start_line: int | None = None,
    end_line: int | None = None,
) -> dict[str, Any]:
    """Read source text or a range. Use analysis tools for large checkpoint JSON.

    Args:
        path: Relative file path returned by the scoped file listing.
        area: Input, run, draft, references, or read-only analysis file area.
        task_id: Task UUID, or the task associated with this workspace.
        start_line: Optional first line, using the backend's one-based numbering.
        end_line: Optional last line, inclusive.

    Returns:
        Text and line metadata, or an explicit content_omitted flag for bulky checkpoints.
    """
    arguments: dict[str, Any] = {"path": path, "area": area}
    if start_line is not None:
        arguments["start_line"] = start_line
    if end_line is not None:
        arguments["end_line"] = end_line
    result = await _runtime_call("read_file", task_id, arguments)
    key = (task_id, area, path)
    _recent_reads.append(key)
    repeated = _recent_reads.count(key) >= 3
    if (
        area == "run"
        and "checkpoints" in path.split("/")
        and path.endswith(".json")
        and len(result.get("content") or "") > (8000 if repeated else 20000)
    ):
        result.pop("content")
        result["content_omitted"] = True
        result["analysis_hint"] = (
            "Large checkpoint text omitted. Use get_experiment_summary, query_experiment, or "
            "run_analysis_script with the exact path in files. For direct evidence request a small line range."
        )
    elif area in {"input", "run"} and repeated:
        result["analysis_hint"] = (
            "This source has been read repeatedly. Use get_experiment_summary or run_analysis_script "
            "for bulk processing. Include the exact path in files for custom parsing."
        )
    return result


@mcp.tool()
async def create_child_task(
    parent_task_id: str,
    config_patch: dict[str, Any] | None = None,
    seed: Literal["input", "best"] = "input",
    name: str | None = None,
) -> dict[str, Any]:
    """Create a child with canonical inputs copied by the server.

    Args:
        parent_task_id: Explicit source task UUID.
        config_patch: Nested AppConfig fields to merge into the child.
        seed: Copy original inputs, or replace candidate inputs with exported best code.
        name: Optional child task name.

    Returns:
        Created child context; missing best code is an error, never a silent fallback.
    """
    return await _runtime_call("create_child", parent_task_id, {"config_patch": config_patch, "seed": seed, "name": name})


@mcp.tool()
async def patch_child_parameters(task_id: str, config_patch: dict[str, Any]) -> dict[str, Any]:
    """Compatibility alias for editing an explicit unstarted task.

    Args:
        task_id: Target child UUID.
        config_patch: Nested AppConfig patch, including planner, coder, or evaluator fields.

    Returns:
        Server-validated child state; credentials and task eligibility stay server-owned.
    """
    return await _runtime_call("patch_child", task_id, {"config_patch": config_patch})


@mcp.tool()
async def patch_task_parameters(task_id: str, config_patch: dict[str, Any]) -> dict[str, Any]:
    """Apply stored parameters to an explicit unstarted root or child.

    Args:
        task_id: Unstarted task selected by the user or created for the change.
        config_patch: Nested AppConfig fields to change.

    Returns:
        Actual before/after changes without starting or publishing the task.
    """
    return await _runtime_call("patch_child", task_id, {"config_patch": config_patch})


@mcp.tool()
async def sync_task_draft(
    task_id: str,
    resolution: Literal["keep_draft", "use_task"] | None = None,
) -> dict[str, Any]:
    """Merge manual task changes into a draft and resolve actual conflicts.

    Args:
        task_id: Exact task whose draft is being edited.
        resolution: For conflicting fields/files, keep Agent draft changes or use
            stored task values; omit to preserve both and report conflicts.

    Returns:
        Scoped draft path and conflicts still requiring resolution. This does
        not publish the draft or replace the task's canonical inputs.
    """
    return await _runtime_call("sync_draft", task_id, {"resolution": resolution})


@mcp.tool()
async def validate_project(project_path: str, timeout_seconds: int = 120) -> dict[str, Any]:
    """Verify the authored project directory in an isolated task runner.

    Args:
        project_path: Current project under the workspace's draft directory.
        timeout_seconds: Positive worker timeout for actual baseline and evaluator tests.

    Returns:
        Actual check results and the verified project revision.
    """
    timeout = _positive_timeout(timeout_seconds)
    return await _runtime_call(
        "validate",
        arguments={"project_path": project_path, "timeout_seconds": timeout_seconds},
        validation_timeout=timeout,
    )


@mcp.tool()
async def prepare_task(
    project_id: str | None = None,
    task_id: str | None = None,
    name: str | None = None,
    enable_memory: bool | None = None,
) -> dict[str, Any]:
    """Prepare an unstarted task directly from the verified project files.

    Args:
        project_id: Optional destination project UUID.
        task_id: Unstarted child UUID; omission creates a root or a new child for an existing task.
        name: Optional task name.
        enable_memory: Optional task memory choice; omission preserves server defaults.

    Returns:
        Task and session for the existing configuration steps; execution has not started.
    """
    return await _runtime_call("publish", task_id, {"project_id": project_id, "name": name, "enable_memory": enable_memory})


@mcp.tool()
async def start_task(task_id: str) -> dict[str, Any]:
    """Start the selected task when the user requests execution.

    Args:
        task_id: Explicit task UUID from current context or a created child.

    Returns:
        Server execution state; inspect it before claiming the task is running.
    """
    return await _runtime_call("start", task_id)


@mcp.tool()
async def stop_task(task_id: str) -> dict[str, Any]:
    """Request that the server stop the selected running task.

    Args:
        task_id: Explicit task UUID from current context or a created child.

    Returns:
        Stop result; request acceptance alone does not prove execution has ended.
    """
    return await _runtime_call("stop", task_id)


if __name__ == "__main__":
    mcp.run(transport="stdio")
